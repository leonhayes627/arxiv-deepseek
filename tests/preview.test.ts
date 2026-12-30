import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { authorNames, needsReview, paperStatus } from '../src/lib/labels'
import { parseRecordId } from '../src/lib/paper-id'
import { literalLabel } from '../src/lib/latex/segments'
import { markLayoutSample } from '../src/lib/latex/sample'
import type { PaperState, Segment } from '../src/lib/types'

const id = '2511.01234v2'
const previewId = 'preview-' + id
const initial: PaperState = {
  id, meta: { id: '2511.01234', title: 'A small study', titleZh: '一项小型研究', version: '2' },
  stage: 'done', segmentDone: 1, segmentTotal: 1, compileRounds: 0, warnings: [],
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
}
const address = 'http://127.0.0.1:3000'
const route = (id: string) => ({ params: Promise.resolve({ id }) })

test('论文状态和作者显示不掩盖校验退回，普通说明仍须翻译', () => {
  assert.equal(needsReview(initial), false)
  const partial = { ...initial, fallbackCount: 24 }
  assert.equal(paperStatus(partial), '待补译 24 段')
  assert.equal(needsReview(partial), true)
  assert.equal(paperStatus({ ...initial, preview: true }), '试排完成')
  assert.equal(authorNames(['center A. Example$^ * $', 'B. Example$^{12}$']), 'A. Example、B. Example')
  assert.ok(literalLabel('heading', 'RoboDojo'))
  assert.ok(!literalLabel('heading', 'Results on RoboDojo'))
  assert.ok(literalLabel('cell', '\\texttt{camera(x)}, \\texttt{arm(p)}'))
  assert.ok(!literalLabel('cell', 'Calls \\texttt{camera(x)} when moving'))
  assert.ok(!literalLabel('para', '\\texttt{camera(x)}'))
})

test('样张和论文使用互斥的缓存编号，标签插入真实正文前', () => {
  assert.deepEqual(parseRecordId(previewId), { id: '2511.01234', version: '2', preview: true, preservePages: false })
  assert.deepEqual(parseRecordId('preview-pdf-' + id), { id: '2511.01234', version: '2', preview: true, preservePages: true })
  assert.equal(parseRecordId('preview-preview-' + id), null)
  assert.equal(parseRecordId('preview-https://arxiv.org/abs/' + id), null)
  assert.equal(parseRecordId('preview-../' + id), null)
  assert.ok(parseRecordId('preview-hep-th/9901001')?.preview)
  const marked = markLayoutSample('% \\begin{document}\n\\documentclass{article}\n\\begin{document}\n')
  assert.ok(marked.indexOf('LAYOUT SAMPLE') > marked.indexOf('documentclass'))
  assert.ok(marked.includes('\\sbox{\\ArxivZhLayoutStamp}'))
  assert.ok(marked.includes('\\put(\\dimexpr14pt-\\hoffset\\relax,\\dimexpr14pt-\\paperheight+\\voffset\\relax){\\usebox{\\ArxivZhLayoutStamp}}'))
  assert.ok(marked.includes('\\rmfamily\\fontsize{6}{7}\\selectfont 排版样张'))
  assert.ok(!marked.includes('\\sffamily'))
  assert.ok(marked.includes('\\ifdim\\paperheight>100pt\\relax'))
  assert.ok(marked.includes('\\else\\put(\\dimexpr14pt-\\hoffset\\relax,\\dimexpr-18pt+\\voffset\\relax){\\usebox{\\ArxivZhLayoutStamp}}\\fi'))
  assert.ok(marked.indexOf('LAYOUT SAMPLE') < marked.indexOf('shipout/foreground'))
  assert.ok(marked.indexOf('LAYOUT SAMPLE') < marked.lastIndexOf('\\begin'))
  assert.throws(() => markLayoutSample('% \\begin{document}'), /起点/)
})

test('多种投稿模板共用一份源码时，样张标记在分支外注册', () => {
  for (const cmd of ['ifthenelse', 'IfFileExists', 'IfBooleanTF']) {
    const branch = '\\' + cmd + '{flag}{\\begin{document} A}{\\begin{document} B}'
    const marked = markLayoutSample('\\documentclass{article}\n' + branch)
    assert.ok(marked.endsWith(branch))
    assert.equal(marked.split('LAYOUT SAMPLE').length, 2)
  }
})

test('免费试排不读模型配置、不混用译文、禁止把样张导出成双语译文', { timeout: 35_000 }, async t => {
  const tmp = path.resolve(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(tmp, 'arxiv-preview-'))
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'no-compiler')
  process.env.DEEPSEEK_API_KEY = 'sk-test-never-requested'
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('禁止网络请求') })
  t.after(async () => {
    if (path.dirname(dir) === tmp && path.basename(dir).startsWith('arxiv-preview-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const { CACHE_ROOT, srcDir, segmentsPath, statePath, buildDir, pdfPath } = await import('../src/lib/paths')
  assert.equal(CACHE_ROOT, dir)
  const { activeJobCount, enqueue, getState, paperAction } = await import('../src/lib/pipeline')
  const { GET: text } = await import('../src/app/api/papers/[id]/text/route')
  const { GET: desktop } = await import('../src/app/api/desktop/route')
  const { GET: segments } = await import('../src/app/api/papers/[id]/segments/route')
  const { POST: add } = await import('../src/app/api/papers/route')
  const main = ['\\documentclass{article}', '\\begin{document}', 'We compare these methods.', '', 'Data are collected here.', '\\end{document}'].join('\n')
  const row: Segment = { id: 0, kind: 'para', file: 'main.tex', start: main.indexOf('We compare'),
    end: main.indexOf('\n\n'), line: 3, payload: 'We compare these methods.', zhPayload: '我们比较这些方法。',
    status: 'done', attempts: 1, tokens: [] }
  await fs.mkdir(srcDir(id), { recursive: true })
  await fs.writeFile(path.join(srcDir(id), 'main.tex'), main)
  await fs.writeFile(statePath(id), JSON.stringify(initial))
  await fs.writeFile(segmentsPath(id), JSON.stringify([row]))
  await fs.writeFile(pdfPath(id), 'unchanged')
  const post = (preview: unknown) => add(new Request(address + '/api/papers', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: id, preview }),
  }))
  assert.equal((await post('false')).status, 400)
  process.env.ARXIV_DESKTOP_SESSION = 'only-in-this-process'
  const health = (session: string) => desktop(new Request(address + '/api/desktop', { headers: { 'X-Arxiv-Session': session } }))
  assert.equal((await health('incorrect')).status, 404)
  assert.equal((await health('only-in-this-process')).headers.get('cache-control'), 'no-store')
  // An interrupted import can leave a figure .tex file without a main.
  // The full source of the corresponding existing paper should be reused.
  await fs.mkdir(srcDir(previewId), { recursive: true })
  const fragment = 'Standalone figure legend without a document class.'
  await fs.writeFile(path.join(srcDir(previewId), 'figures.tex'), fragment)
  const response = await post(true)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).id, previewId)
  assert.equal((await enqueue(id, true)).id, previewId)
  assert.equal((await enqueue(id)).id, id)
  const wait = async () => {
    for (let n = 0; n < 800 && activeJobCount(); n++) await delay(15)
    assert.equal(activeJobCount(), 0)
  }
  await wait()
  const trial = await getState(previewId)
  assert.equal(trial?.preview, true)
  assert.equal(trial?.stage, 'degraded')
  assert.equal(trial?.translation, undefined)
  assert.equal(trial?.usage, undefined)
  assert.deepEqual(await (await health('only-in-this-process')).json(), { pid: process.pid, jobs: 0 })
  const assembled = await fs.readFile(path.join(buildDir(previewId), 'main.tex'), 'utf8')
  assert.match(assembled, /LAYOUT SAMPLE/)
  assert.ok(!assembled.includes(row.zhPayload!))
  assert.equal(await fs.readFile(path.join(srcDir(previewId), 'main.tex'), 'utf8'), main)
  const previewRoot = path.dirname(srcDir(previewId))
  const leftover = (await fs.readdir(previewRoot)).find(name => name.startsWith('src-incomplete-'))
  assert.ok(leftover)
  assert.equal(await fs.readFile(path.join(previewRoot, leftover, 'source', 'figures.tex'), 'utf8'), fragment)
  const request = new Request(address + '/text')
  assert.deepEqual(await (await segments(request, route(previewId))).json(), { segments: [] })
  assert.equal((await text(request, route(previewId))).status, 404)
  const output = await text(request, route(id))
  assert.match(output.headers.get('content-disposition')!, /attachment.*bilingual\.txt/)
  const bilingual = await output.text()
  assert.match(bilingual, /We compare these methods\.\r\n我们比较这些方法。/)
  const chinese = await (await text(new Request(address + '/text?mode=zh'), route(id))).text()
  assert.ok(chinese.includes(row.zhPayload!) && !chinese.includes(row.payload))
  const cross = new Request(address + '/text', { headers: { origin: 'https://example.org' } })
  assert.equal((await text(cross, route(id))).status, 403)
  await paperAction(previewId, 'resume')
  await wait()
  const pdfId = 'pdf-' + id
  await fs.mkdir(srcDir(pdfId), { recursive: true })
  await fs.writeFile(path.join(srcDir(pdfId), 'main.tex'), '% arxiv-reader-pdf-v1\n' + main)
  await fs.writeFile(path.join(srcDir(pdfId), 'original.pdf'), '%PDF-1.4\ntest only\n%%EOF')
  await fs.writeFile(path.join(srcDir(pdfId), 'pdf-source.json'), JSON.stringify({ pages: 3, textPages: 2 }))
  const alternate = await enqueue(id, true, true)
  assert.equal(alternate.id, 'preview-' + pdfId)
  await wait()
  assert.deepEqual((await getState(alternate.id))?.pdfSource, { pages: 3, textPages: 2 })
  assert.equal((await getState(previewId))?.pdfSource, undefined)
  assert.equal((await getState(alternate.id))?.usage, undefined)
  assert.equal(calls, 0)
  assert.equal(await fs.readFile(pdfPath(id), 'utf8'), 'unchanged')
  assert.equal(await fs.readFile(statePath(id), 'utf8'), JSON.stringify(initial))
  assert.equal(await fs.readFile(segmentsPath(id), 'utf8'), JSON.stringify([row]))
})
