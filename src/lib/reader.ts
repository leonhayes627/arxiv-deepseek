import { decodeTex } from './latex/source'
import { collectMacroSpecs, scanLatex } from './latex/scan'
import fs from 'node:fs/promises'
import path from 'node:path'
import { findMainTex, shouldTranslateFile } from './arxiv'
import { listFiles } from './fsx'
import { documentOrder, inputExists, mathNotation, paperNames, texExtension } from './latex/document'
import { readReferences } from './latex/references'
import { readableMath, toReadable } from './latex/restore'
import { codeLabel } from './latex/identifiers'
import { buildDir, srcDir } from './paths'
import { conservativeReview } from './translation-review'
import type { Segment } from './types'

interface ReaderRow extends Segment {
  equationLabels?: string[]
  equationTags?: string[]
}

export function equationNumbers(row: Pick<ReaderRow, 'equationLabels' | 'equationTags'>, numberOf: (key: string) => string | undefined) {
  const labels = row.equationLabels ?? []
  const tags = row.equationTags ?? []
  const numbers = labels.map(numberOf)
  if (tags.length && tags.length >= labels.length) return tags.join('  ')
  if (!numbers.length || !numbers.every(Boolean)) return undefined
  return Array.from(new Set(numbers)).map(n => '(' + n + ')').join('  ')
}

export function mathReferences(tex: string, numberOf: (key: string) => string | undefined) {
  return tex.replace(/(?<!\\)\\(eqref|ref)\*?\s*\{([^{}\n]+)\}/g, (raw, command, key) => {
    const number = numberOf(key.trim())
    if (!number) return raw
    return '\\text{' + (command === 'eqref' ? '(' + number + ')' : number) + '}'
  })
}

/** Preserve standalone displays in the reader. A display already inside a
 * paragraph token belongs to that paragraph and must not appear twice. */
export function readerDisplays(sources: Map<string, string>, segments: Segment[], main?: string): ReaderRow[] {
  const macros = collectMacroSpecs(sources.values())
  const hasEdges = [...macros.values()].some(spec => spec.mode === 'math-edge')
  const displays: ReaderRow[] = []
  const ranges = new Map<string, Segment[]>()
  for (const s of segments) {
    if (!s.tokens.some(t => t.kind === 'math')) continue
    if (!ranges.has(s.file)) ranges.set(s.file, [])
    ranges.get(s.file)!.push(s)
  }
  for (const [file, source] of sources) {
    if (!hasEdges && !/\\begin\s*\{|\\[\[(]|\$/.test(source)) continue
    const entries = (ranges.get(file) ?? []).sort((a, b) => a.start - b.start)
    let index = 0
    function add(start: number, end: number, env: string, body: string, depth = 0) {
      while (index < entries.length && entries[index].end <= start) index++
      const span = entries[index]
      if (span && span.start <= start && span.end >= end) return
      const name = env.replace(/\*$/, '')
      if (name === 'subequations' || name === 'dgroup') {
        if (depth < 3) scanLatex(body, false, (_, __, type, expression) => add(start, end, type, expression, depth + 1), macros)
        return
      }
      if (name === 'math') {
        // A formula-only paragraph or algorithm step has no translatable
        // prose. Recover the equation without listing every isolated symbol.
        if (!/[=<>]|\\(?:leftarrow|gets|mapsto|geq|leq|neq|equiv|frac|sum|int|begin)\b/.test(body)) return
      } else if (!/^(?:equation|displaymath|dmath|align|alignat|flalign|gather|multline|eqnarray)$/.test(name)) return
      // A final comment must not consume the generated closing delimiter.
      const equationTags: string[] = [], equationLabels: string[] = []
      let math = body.replace(/\\[\s\S]|%[^\r\n]*/g, raw => raw[0] === '%' ? '' : raw)
        .replace(/\\(label|tag)(\*?)\s*\{([^{}]*)\}|\\(?:nonumber|notag)\b/g, (_, cmd, star, value) => {
          if (cmd === 'label') equationLabels.push(value.trim())
          else if (cmd === 'tag' && /^[-A-Za-z0-9.:+*() ]{1,30}$/.test(value)) {
            equationTags.push(star ? value.trim() : '(' + value.trim() + ')')
          }
          return ''
        }).trim()
      if (!math) return
      if (/^(?:align|alignat|flalign|eqnarray|gather|multline)$/.test(name)) {
        const inner = name === 'alignat' ? 'alignedat' : /^(?:gather|multline)$/.test(name) ? 'gathered' : 'aligned'
        math = '\\begin{' + inner + '}' + math + '\\end{' + inner + '}'
      }
      // trim() can remove the space from a terminal control space, leaving
      // the final backslash to escape the closing delimiter instead.
      const raw = '\\[' + math + (/(?:^|[^\\])(?:\\\\)*\\$/.test(math) ? ' ' : '') + '\\]'
      displays.push({ id: -1 - displays.length, file, start, end, line: 0, kind: 'para', equationLabels, equationTags,
        payload: '⟦0⟧', tokens: [{ raw, kind: 'math', display: raw }], attempts: 0, status: 'done' })
    }
    scanLatex(source, false, add, macros, 0, inputExists(sources, main ?? file, file))
  }
  return displays
}

export async function readerSegments(id: string, segments: Segment[]) {
  let rows: ReaderRow[] = segments
  let expandMath = (tex: string) => tex
  let names = new Map<string, string>()
  const fontCommands = new Set<string>()
  const inlineMath = new Set<string>()
  let aux = ''
  let parentheticalCite = false
  const leadingRefs = new Map<number, string>()
  if (rows.length) {
    const root = srcDir(id)
    try {
      const main = await findMainTex(root)
      const project = await listFiles(root)
      const files = project.filter(shouldTranslateFile)
      const sources = new Map(await Promise.all(files.map(async (p) =>
        [p, decodeTex(await fs.readFile(path.join(root, p)))] as const)))
      // 老版扫描器曾把 tabular 与列格式之间有空白的列定义当成正文。
      // 以原始偏移验证，不按表格文字猜测，避免误删真实的单元格。
      // 独立公式仅加入阅读器，不参与翻译和回填。
      const displays = readerDisplays(sources, segments, main.rel)
      for (const [name, spec] of collectMacroSpecs(sources.values())) {
        if (spec.mode === 'format') fontCommands.add(name)
        if (spec.mode === 'inline-math') inlineMath.add(name)
      }
      const styleNames = new Set([...(sources.get(main.rel) ?? '').replace(/%[^\n]*/g, '')
        .matchAll(/\\(?:usepackage|documentclass)(?:\[[^\]]*\])?\s*\{([^}]+)\}/g)]
        .flatMap(m => m[1].split(',').map(v => v.trim().replace(/^\.\//, ''))))
      const styles = project.filter(f => /\.(sty|cls)$/i.test(f) &&
        (styleNames.has(f.replace(/\.(sty|cls)$/i, '')) || styleNames.has(path.posix.parse(f).name)))
      const declarations = await Promise.all(styles.map(f => fs.readFile(path.join(root, f)).then(decodeTex).catch(() => '')))
      expandMath = mathNotation([...declarations, ...sources.values()])
      rows = documentOrder(main.rel, sources, [...segments, ...displays]).filter(s => {
        if (s.kind !== 'cell' || s.zhPayload) return true
        const before = sources.get(s.file)?.slice(Math.max(0, s.start - 120), s.start)
        return !before || !/\\begin\s*\{(?:tabular|longtable)\}\s*(?:\[[^\]]*\]\s*)?\{\s*$/.test(before)
      })
      names = paperNames(sources.values())
      for (const row of rows) {
        const prefix = sources.get(row.file)?.slice(Math.max(0, row.start - 160), row.start)
        const ref = prefix?.match(/(?:^|\n)(\\(?:cref|Cref|autoref|eqref)\{[^{}]+\})[ \t~]*$/)?.[1]
        if (ref) leadingRefs.set(row.id, ref)
      }
      const build = buildDir(id)
      const artifacts = await listFiles(build)
      const auxFiles = artifacts.filter((f) => f.endsWith('.aux'))
      parentheticalCite = [...declarations, sources.get(main.rel) ?? ''].some(text =>
        /\\let\s*\\cite\s*=?\s*\\citep\b|\\renewcommand\s*\{\\cite\}\s*\[1\]\s*\{\s*\\citep\{#1\}\s*\}/.test(text.replace(/%[^\n]*/g, '')))
      // The main aux takes precedence over any supplemental aux with duplicate keys.
      const mainAux = main.rel.replace(texExtension, '.aux')
      aux = (await Promise.all([...auxFiles.filter((p) => p !== mainAux), mainAux].map((p) =>
        fs.readFile(path.join(build, p), 'utf8').catch(() => '')))).join('\n')
    } catch {
      // Partial and older caches may have only segments.json.
    }
  }
  const reference = readReferences(aux, parentheticalCite)
  const referenceZh = readReferences(aux, parentheticalCite, 'zh')
  return rows.filter(s => !s.runningTitle).map((s) => {
    const raw = leadingRefs.get(s.id)
    const ref = raw ? { raw, kind: 'ref' as const, display: '' } : undefined
    const tokens = s.tokens.map(t => {
      if (t.kind === 'math') return { ...t, raw: mathReferences(expandMath(readableMath(t)), reference.numberOf) }
      // Previous scans protected inline math wrappers as opaque commands.
      if (t.kind === 'cmd' && inlineMath.size) {
        const item = /^\\([a-zA-Z@]+)\s*\{([\s\S]*)\}$/.exec(t.raw)
        if (item && inlineMath.has(item[1])) return { ...t, kind: 'math' as const,
          raw: mathReferences(expandMath('\\(' + item[2] + '\\)'), reference.numberOf) }
      }
      if (t.kind === 'cmd' && !t.display && fontCommands.size) {
        const label = /^\\([A-Za-z@]+)\{([^{}\\$%\r\n]{1,500})\}$/.exec(t.raw)
        if (label && fontCommands.has(label[1])) return { ...t, display: label[2] }
      }
      return t
    })
    const en = (ref ? (reference(ref) ?? '') + ' ' : '') + toReadable(s.payload, tokens, 'en', reference, names)
    const translated = !!s.zhPayload && (s.status === 'done' || s.status === 'fallback')
    let zh: string | null = en
    if (translated) zh = (ref ? (referenceZh(ref) ?? '') + ' ' : '') + toReadable(s.zhPayload!, tokens, 'zh', referenceZh, names)
    else if (s.status === 'pending') zh = null
    else if (s.status === 'done' && s.zhText && s.zhText !== s.enText) zh = s.zhText
    const equation = s.id < 0 ? equationNumbers(s, reference.numberOf) : undefined
    const review = translated ? conservativeReview(s) : undefined
    const verbatim = s.status === 'done' && !s.zhPayload && codeLabel(s.origLatex ?? '') || undefined
    return { id: s.id, kind: s.kind, en, zh, equation, review, status: s.status, reviewed: s.reviewed, verbatim,
      reason: s.error, pdfFallback: translated && s.status === 'fallback' }
  })
}
