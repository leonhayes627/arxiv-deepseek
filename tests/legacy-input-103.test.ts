import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Segment } from '../src/lib/types'
import { SCAN_REVISION } from '../src/lib/types'
import { prepareSegments } from '../src/lib/latex/segments'
import { documentOrder } from '../src/lib/latex/document'
import { matchLocalScan } from '../src/lib/latex/cache-match'

const main = 'main.tex', child = 'sec/methods.tex'
const id = '2607.40001'
const previous = ['这是经人工校对的第一段。', '这是经人工校对的最后一段。']
const entry = (call: string) => new Map([
  [main, ['\\documentclass{article}', '\\begin{document}', 'This is the first paragraph.', '', call,
    '', 'This is the final paragraph.', '\\end{document}'].join('\n')],
  [child, 'The middle chapter contains a short method description.'],
  ['draft.tex', 'This draft must never be translated.'],
])
function scan(sources: Map<string, string>, cached: Segment[] = []) {
  const rows = prepareSegments(sources, cached, { id }, main)
  return documentOrder(main, sources, [...rows.values()].flat())
}
function legacy(sources: Map<string, string>) {
  const old = scan(sources).filter(row => row.file === main)
  assert.equal(old.length, 2)
  old.forEach((r, i) => Object.assign(r, { status: 'done', zhPayload: previous[i], zhText: previous[i],
    zhLatex: previous[i], reviewed: true, attempts: 1 }))
  return old
}

test('仅在离线迁移旧扫描时接纳此前路径解析漏掉的章节，旧校对须精确匹配', () => {
  const inputs = ['\\input{sec/% directory\n methods}', '\\import{se% prefix\nc/}{methods}',
    '\\includeonly{sec/% joined\nmethods}\n\\include{sec/methods}']
  if (process.platform === 'win32') inputs.push('\\input{SEC/METHODS}')
  for (const call of inputs) {
    const source = entry(call), old = legacy(source), current = scan(source, old)
    assert.deepEqual(current.map(r => r.file), [main, child, main])
    assert.equal(matchLocalScan(old, current, source), undefined)
    assert.deepEqual(matchLocalScan(old, current, source, false, main), { added: 1, removed: 0 }, call)
    assert.deepEqual(current.map(r => r.zhPayload), [previous[0], undefined, previous[1]])
    const changed = structuredClone(current)
    changed[2].zhPayload = '无关译文'
    assert.equal(matchLocalScan(old, changed, source, false, main), undefined)
  }
  for (const call of ['\\input{sec/methods}', '\\input{sec/methods}\n\\input{draft}']) {
    const source = entry(call), old = legacy(source)
    assert.equal(matchLocalScan(old, scan(source, old), source, false, main), undefined)
  }
})

test('旧版中遗漏的新文件先做免费预检和重编，旧段落校对与备份均保留', async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-input-recovery-'))
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'no-tex')
  process.env.DEEPSEEK_API_KEY = 'offline-cannot-charge'
  const paths = await import('../src/lib/paths')
  assert.equal(paths.CACHE_ROOT, dir)
  const calls = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Offline test') })
  const { retryPlan, recompileCachedPaper, paperAction, getSegments } = await import('../src/lib/pipeline')
  t.after(async () => {
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-input-recovery-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const sources = entry('\\input{sec/% continued path\n methods}')
  for (const [file, text] of sources) {
    const p = path.join(paths.srcDir(id), file)
    await fs.mkdir(path.dirname(p), { recursive: true })
    await fs.writeFile(p, text)
  }
  const old = legacy(sources), stamp = '2026-07-17T03:00:00Z'
  const state = { id, meta: { id }, stage: 'degraded', updatedAt: stamp, createdAt: stamp, warnings: [],
    segmentTotal: 2, segmentDone: 2, fallbackCount: 0, compileRounds: 0, scanRevision: 2 }
  await fs.writeFile(paths.statePath(id), JSON.stringify(state))
  await fs.writeFile(paths.segmentsPath(id), JSON.stringify(old))
  assert.deepEqual(await retryPlan(id, stamp), { updatedAt: stamp, refresh: true, preserved: 0, localized: 0, added: 1, remaining: 1 })
  await assert.rejects(paperAction(id, 'resume', stamp), /没有待补译/)
  assert.deepEqual(await getSegments(id), old)
  const next = await recompileCachedPaper(id)
  assert.ok(next)
  assert.equal(next.scanRevision, SCAN_REVISION)
  assert.equal(next.segmentTotal, 3)
  assert.equal(next.fallbackCount, 1)
  assert.deepEqual((await getSegments(id)).map(r => r.zhPayload), [previous[0], undefined, previous[1]])
  assert.deepEqual(JSON.parse(await fs.readFile(paths.backupSegmentsPath(id), 'utf8')), old)
  assert.equal(calls.mock.callCount(), 0)
})
