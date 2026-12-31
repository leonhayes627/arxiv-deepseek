/**
 * Stress the production scanner, compiler and PDF audit without a model.
 * Each run has a fresh cache. The source directory is the only input
 * copied from an existing project, and only with --cached.
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { parseArxivId, paperId, recordId } from '../src/lib/paper-id'
import { ensureDir, listFiles, rmrf, writeJson } from '../src/lib/fsx'
import { documentOrder } from '../src/lib/latex/document'
import { decodeTex } from '../src/lib/latex/source'
import { prepareSegments } from '../src/lib/latex/segments'
import { fillLayoutSample } from '../src/lib/latex/sample'
import { splitMath } from '../src/lib/latex/math-delimiters'
import { renderFormula } from '../src/lib/latex/render-math'
import type { PaperState } from '../src/lib/types'

async function main() {
  const args = process.argv.slice(2)
  const cached = args.includes('--cached')
  const keep = args.includes('--keep')
  const mathOnly = args.includes('--math-only')
  const preflight = args.includes('--preflight-only')
  if (mathOnly && preflight) throw new Error('请单独选择公式检查或排版预检。')
  const original = args.includes('--preserve-pages')
  const requests = args.filter(x => !['--cached', '--keep', '--math-only', '--preflight-only', '--preserve-pages'].includes(x))
  if (!requests.length || args.includes('--help')) {
    console.log('npm run check:papers -- [--cached] [--keep] [--math-only | --preflight-only] [--preserve-pages] 1506.02640 2006.11239')
    console.log('--preflight-only 使用与正式翻译前相同的中文试编译，不调用 DeepSeek，不保留临时 PDF。')
    console.log('--preserve-pages 使用原页对照模式，搭配 --cached 时只读已保存的原页对照源码。')
    console.log('--cached 仅读取本地缓存源码，--keep 在 papers 目录保存两种长度的中文排版样张及检查报告。')
    console.log('--math-only 只检查阅读器公式，不编译 PDF。与 --keep 一起使用时只保存公式检查报告。')
    if (!args.includes('--help')) process.exitCode = 1
    return
  }
  const ids = new Set(requests.map(value => {
    const parsed = parseArxivId(value)
    if (!parsed) throw new Error('无法识别的参数或 arXiv 编号 ' + value)
    return paperId(parsed.id, parsed.version)
  }))
  const sourceRoot = path.resolve(process.env.ARXIV_CACHE_ROOT || '.cache')
  const tmp = path.resolve(os.tmpdir())
  const work = await fs.mkdtemp(path.join(tmp, 'arxiv-layout-'))
  process.env.ARXIV_CACHE_ROOT = work
  let blocked = 0
  globalThis.fetch = async () => { blocked++; throw new Error('排版测试禁止调用翻译接口') }
  try {
    const { CACHE_ROOT, paperDir, paperKey, pdfPath, segmentsPath, srcDir, statePath } = await import('../src/lib/paths')
    if (CACHE_ROOT !== work) throw new Error('未启用独立测试目录，停止运行')
    const { copyCachedSource, downloadSource, findCachedMain, findMainTex, shouldTranslateFile } = await import('../src/lib/arxiv')
    const { recompileCachedPaper } = await import('../src/lib/pipeline')
    const { readerSegments } = await import('../src/lib/reader')
    const { checkBeforeTranslation } = await import('../src/lib/latex/preflight')
    const save = keep ? await ensureDir('papers').then(() => fs.mkdtemp(path.resolve('papers', 'layout-check-'))) : ''
    console.log(mathOnly ? '正在使用阅读器检查公式，不调用翻译 API。' : '正在进行免费中文占位排版测试，无需 API 密钥。样张仅用于检查版面。')
    if (save) console.log('输出目录', save)
    let checked = 0, pages = 0, formulas = 0
    for (const id of ids) {
      try {
        const meta = parseArxivId(id)!
        const src = srcDir(id)
        await ensureDir(paperDir(id))
        if (cached) {
          const cachedSource = (preview: boolean) => path.join(sourceRoot, paperKey(recordId(id, preview, original)), 'src')
          let from = cachedSource(false)
          if (!await findCachedMain(from)) from = cachedSource(true)
          if (!await findCachedMain(from)) throw new Error('未找到同一版本和排版方式的缓存源码或试排记录')
          if (!await copyCachedSource(from, src, mathOnly || preflight)) throw new Error('需要原版 PDF。请使用 --preserve-pages 下载对应版本的原页。')
        } else {
          await downloadSource(meta.id, meta.version, src, original)
        }
        const main = await findMainTex(src)
        const sources = new Map<string, string>()
        const files = await listFiles(src)
        for (const file of files.filter(shouldTranslateFile)) {
          sources.set(file, decodeTex(await fs.readFile(path.join(src, file))))
        }
        if (original && !sources.get(main.rel)?.startsWith('% arxiv-reader-pdf-v1')) {
          throw new Error('原页对照缓存缺少完整 PDF 数据。')
        }
        if (preflight) {
          const byFile = prepareSegments(sources, [], { ...meta }, main.rel)
          const all = documentOrder(main.rel, sources, [...byFile.values()].flat())
          if (!all.length) throw new Error('未从原稿提取到正文，无法预检。')
          const originalPages = !!sources.get(main.rel)?.startsWith('% arxiv-reader-pdf-v1')
          const notes: string[] = []
          const start = Date.now()
          await checkBeforeTranslation({ srcDir: src, main, sources, files, byFile, all, originalPages,
            signal: new AbortController().signal }, notes)
          const ms = Date.now() - start
          if (save) await writeJson(path.join(save, id.replace('/', '-') + '-预检.json'), { id, ms, notes })
          console.log(id, main.docClass, '预检通过', all.length, '段', ms, 'ms')
          checked++
          continue
        }
        const scanned = () => documentOrder(main.rel, sources, [...prepareSegments(sources, [], { ...meta }, main.rel).values()].flat())
        if (mathOnly) {
          const segments = scanned()
          if (!segments.length) throw new Error('未从原稿提取到正文，无法检查公式。')
          const rows = await readerSegments(id, segments)
          const issues: { row: number; message: string }[] = []
          let expressions = 0, displays = 0
          for (const row of rows) {
            const math = splitMath(row.en).filter(piece => piece.type === 'math')
            if (row.id < 0 && !math.length) issues.push({ row: row.id, message: '未能识别独立公式的边界。' })
            for (const piece of math) {
              expressions++
              if (piece.display) displays++
              try { renderFormula(piece.value, piece.display) }
              catch (e) {
                const reason = e instanceof Error ? e.message.split(' at position')[0] : '公式无法渲染'
                issues.push({ row: row.id, message: reason.slice(0, 120) })
              }
            }
          }
          const report = { id, expressions, displays, issueCount: issues.length, issues: issues.slice(0, 30) }
          if (save) await writeJson(path.join(save, id.replace('/', '-') + '-阅读器公式.json'), report)
          console.log(id, '数学表达式', expressions, '处，行间公式', displays, '处，需复核', issues.length, '处')
          if (issues.length) { console.error(issues.slice(0, 3)); process.exitCode = 1 }
          else checked++
          formulas += expressions
          continue
        }
        for (const profile of ['normal', 'long'] as const) {
          const rows = scanned()
          if (!rows.length) throw new Error('未从原稿提取到正文，请尝试 --preserve-pages。')
          fillLayoutSample(rows, profile)
          const now = new Date().toISOString()
          const state: PaperState = {
            id, meta: { ...meta }, stage: 'paused', segmentTotal: rows.length, segmentDone: rows.length,
            compileRounds: 0, warnings: [], createdAt: now, updatedAt: now,
          }
          await writeJson(segmentsPath(id), rows)
          await writeJson(statePath(id), state)
          console.log(id, main.docClass, profile, rows.length + ' 段')
          const result = await recompileCachedPaper(id)
          if (!result) throw new Error('无法读取任务状态')
          const { layout, fallbackCount, pdfFallbackCount, warnings, notes, compileRounds, error, stage } = result
          const ok = stage === 'done' && layout?.status === 'pass' && layout.pages > 0 &&
            layout.rendered === layout.pages && layout.textPages === layout.pages && !fallbackCount && !pdfFallbackCount &&
            !blocked && !result.usage?.requests
          if (save) {
            const prefix = path.join(save, id.replace('/', '-') + '-排版样张-' + profile)
            await writeJson(prefix + '.json', {
              id, profile, sample: true, stage, layout, fallbackCount, pdfFallbackCount, compileRounds, warnings, notes, error,
            })
            if (stage === 'done') await fs.copyFile(pdfPath(id), prefix + '.pdf')
          }
          console.log(ok ? '通过' : '请复核', layout?.pages ?? 0, '页，图表区域', layout?.boxes ?? 0,
            '处，缺译', fallbackCount ?? 0, '段，PDF 回退', pdfFallbackCount ?? 0, '段')
          for (const msg of warnings) console.warn(msg)
          if (!ok) {
            process.exitCode = 1
            console.error(error?.message ?? layout?.incomplete ?? layout?.issues ?? stage)
          } else {
            checked++
            pages += layout.pages
          }
        }
      } catch (e) {
        console.error(id, e instanceof Error ? e.message : e)
        process.exitCode = 1
      } finally {
        // A long batch keeps at most one working paper on disk. Saved
        // specimens live outside this temporary cache.
        const directory = paperDir(id)
        if (path.dirname(directory) === work && path.basename(directory) === paperKey(id)) await rmrf(directory)
      }
    }
    if (preflight) console.log('通过预检', checked + '/' + ids.size, '篇，已拦截的模型请求', blocked)
    else if (mathOnly) console.log('通过检查', checked + '/' + ids.size, '篇，共', formulas, '处数学表达式。已拦截的模型请求', blocked)
    else console.log('通过检查', checked + '/' + ids.size * 2, '份样张，共', pages, '页。已拦截的模型请求', blocked)
    if (blocked) process.exitCode = 1
  } finally {
    if (path.dirname(work) === tmp && path.basename(work).startsWith('arxiv-layout-')) await rmrf(work)
  }
}

void main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1 })
