import fs from 'node:fs/promises'
import path from 'node:path'
import { copyDir } from '../fsx'
import type { Segment } from '../types'
import { decodeTex } from './source'
import { markLayoutSample } from './sample'
import { assembleWithMap } from './assemble'
import { collectMacroSpecs } from './scan'
import { explicitDisplays } from './math-alias'
import { balanceReaderPages } from './reader-layout'
import { compilePaper, missingDependency, blockedRepair } from './compile'
import { graphicResolver, pdfBoxResolver } from './graphics'
import { prepareEps } from './eps'
import {
  canOmitNiceMatrix, canOmitSecondaryLatin, niceMatrixVersionError, omitNiceMatrixDeclaration, omitSecondaryLatin,
  needsNumericCitations, numericCitations,
} from './optional-package'
import { usesAmsMath } from './layout-source'
import { injectChinese, localizeStyle, mixedSubfigures, sanitizePreamble, withChineseHighlight } from './preamble'
import { repairTranslations } from './repair'
import { joinSplitMain } from './split-main'
import { validateDocument } from './validate'

export interface LayoutInput {
  srcDir: string
  main: { rel: string; docClass: string }
  files: string[]
  sources: Map<string, string>
  byFile: Map<string, Segment[]>
  all: Segment[]
  originalPages: boolean
  signal: AbortSignal
}

/** One source transformation for the free check, manual sample and final PDF.
 * The caller owns an empty workspace. Do not write back into the source tree. */
export async function prepareLayout(input: LayoutInput, buildDir: string, notes: string[], preview = false) {
  const { srcDir, main, files, sources, byFile, all, originalPages, signal } = input
  signal.throwIfAborted()
  // Keep engine binaries, format dumps and configuration out of the
  // paper's working directory, including nested source packages.
  await copyDir(srcDir, buildDir, name => !/\.(?:exe|dll|com|scr|vbs|cmd|ps1|bat|fmt|pif|cpl|so|dylib)$/i.test(name) &&
    !/^texmf\.cnf$/i.test(name))
  for (const file of files.filter(f => /\.(sty|cls)$/i.test(f))) {
    const target = path.join(buildDir, file)
    const original = decodeTex(await fs.readFile(target))
    const localized = localizeStyle(original)
    if (localized !== original) await fs.writeFile(target, localized, 'utf8')
  }

  const root = joinSplitMain(main.rel, sources.get(main.rel) ?? '', name => sources.get(name))
  const amsInMain = usesAmsMath(root)
  const mixedPanels = mixedSubfigures(root)
  const graphics = await prepareEps(buildDir, files, signal)
  if (graphics.converted) {
    notes.push('已在本地将 ' + graphics.converted + ' 幅 PostScript 插图转换为矢量 PDF。')
  }
  const resolveGraphics = graphicResolver(graphics.files, main.rel, root)
  const correctBoxes = pdfBoxResolver(buildDir, graphics.files, main.rel, signal)
  const buildMacros = collectMacroSpecs(sources.values())
  const highlight = buildMacros.get('hl')?.mode === 'highlight' && all.some(row =>
    row.status === 'done' && row.tokens.some(t => t.raw === '\\hl{') && row.zhLatex && /\p{Script=Han}/u.test(row.zhLatex))
  let unsupported: string | undefined
  let numeric = false
  const adjustments = new Set<(source: string) => string>()
  const assemble = (rel: string) => {
    const source = sources.get(rel)
    if (source !== undefined) return assembleWithMap(source, byFile.get(rel) ?? [], highlight).text
  }
  const writeBuild = async () => {
    let recovered = 0, resized = 0
    // 遍历所有 tex 文件（不只是有段落的）：纯 preamble 的子文件也含
    // \usepackage 和 \pdfminorversion，不清洗就会编译失败
    for (const rel of sources.keys()) {
      signal.throwIfAborted()
      const entry = assemble(rel)!
      const assembled = rel === main.rel ? joinSplitMain(rel, entry, assemble) : entry
      const fixed = resolveGraphics(explicitDisplays(assembled, buildMacros))
      const { text, count } = await correctBoxes(fixed.text)
      recovered += fixed.count
      resized += count
      let finalText = text
      if (rel === main.rel) {
        const inj = injectChinese(text)
        finalText = preview ? markLayoutSample(inj.tex) : inj.tex
        if (highlight) finalText = withChineseHighlight(finalText)
        if (originalPages) finalText = balanceReaderPages(finalText)
        if (numeric) finalText = numericCitations(finalText)
        if (!inj.injected) unsupported = '未能加载中文排版支持'
        for (const n of inj.notes) {
          if (!notes.includes(n)) notes.push(n)
        }
      } else {
        // 子文件里也常有 \usepackage 和 \pdfminorversion，必须一并清洗
        const sand = sanitizePreamble(text, amsInMain, mixedPanels || mixedSubfigures(text))
        finalText = sand.tex
        for (const n of sand.notes) {
          if (!notes.includes(n)) notes.push(n)
        }
      }
      for (const adjust of adjustments) finalText = adjust(finalText)
      await fs.writeFile(path.join(buildDir, rel), finalText, 'utf8')
    }
    if (resized) {
      const message = '已按 PDF 原图尺寸修正 ' + resized + ' 处过大的图片边框，保留裁切设置。'
      if (!notes.includes(message)) notes.push(message)
    }
    if (recovered) {
      const message = '已根据源码包修正 ' + recovered + ' 处图片路径的大小写或 EPS 转 PDF 后的文件名。'
      if (!notes.includes(message)) notes.push(message)
    }
  }

  await writeBuild()

  async function inspect() {
    // 编译前先做全文结构体检，只记录不自动回滚 —— 编译器的判断更权威，
    // 这里的作用是编译真失败时能给出更有指向性的线索。
    for (const [rel] of byFile) {
      try {
        const text = await fs.readFile(path.join(buildDir, rel), 'utf8')
        const issues = validateDocument(text)
        if (issues.length) {
          const first = issues[0]
          notes.push(
            `${rel} 结构体检：${issues.length} 处疑似问题（首个在第 ${first.line} 行：${first.message}）`,
          )
        }
      } catch {
        /* 读不到就跳过 */
      }
    }
  }

  async function compile({ preflight = false, onRepair }: { preflight?: boolean; onRepair?: () => Promise<void> } = {}) {
    const compileNow = (probeOnly = false) =>
      compilePaper({ cwd: buildDir, mainFile: main.rel, sourceFiles: files, probeOnly, preflight, signal })
    let result = await compileNow()
    // One missing optional dependency can hide the next one. Only patch
    // a dependency named by the compiler, at most once per transformation.
    while (!result.ok) {
      if (!numeric && needsNumericCitations(result.log)) {
        signal.throwIfAborted()
        numeric = true
        await writeBuild()
        notes.push('文献表不提供作者年份信息，已按 natbib 提示在编译副本中采用数字引用。')
        result = await compileNow()
        continue
      }
      const latin = missingDependency(result.errors) === 'babel-latin'
      if (!latin && !niceMatrixVersionError(result.log)) break
      const omit = latin ? omitSecondaryLatin : omitNiceMatrixDeclaration
      if (adjustments.has(omit)) break
      signal.throwIfAborted()
      const styles = new Map<string, string>()
      for (const file of files.filter(f => /\.(?:sty|cls|def|clo|cfg|bbl|tikz|pgf|inc)$/i.test(f))) {
        styles.set(file, await fs.readFile(path.join(buildDir, file), 'utf8'))
      }
      const canOmit = latin ? canOmitSecondaryLatin : canOmitNiceMatrix
      if (!canOmit([...sources.values(), ...styles.values()])) break
      adjustments.add(omit)
      for (const [file, original] of styles) {
        const patched = omit(original)
        if (patched !== original) await fs.writeFile(path.join(buildDir, file), patched, 'utf8')
      }
      await writeBuild()
      notes.push(latin
        ? '本机缺少拉丁语支持，已在编译副本中跳过未使用的 babel 拉丁语选项，保留英语。'
        : '本机 LaTeX 与 nicematrix 版本不兼容，已在编译副本中跳过未使用的宏包。')
      result = await compileNow()
    }
    // Only content errors can benefit from segment-level repair. A missing
    // dependency, an unavailable format or a failed driver must never cost a
    // translated paragraph, and does not justify another model call.
    if (onRepair && !preflight && !result.ok && !blockedRepair(result) && !niceMatrixVersionError(result.log)) {
      let firstPass = result.rounds === 1
      result = await repairTranslations(all, async probeOnly => {
        signal.throwIfAborted()
        await onRepair()
        await writeBuild()
        const attempt = await compileNow(probeOnly && firstPass)
        if (!attempt.ok && attempt.rounds !== 1) firstPass = false
        return attempt
      })
      if (!result.ok) await writeBuild()
    }
    return result
  }

  return { unsupported, inspect, compile }
}
