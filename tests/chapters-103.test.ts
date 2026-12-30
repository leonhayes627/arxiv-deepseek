import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { prepareSegments } from '../src/lib/latex/segments'
import { documentOrder } from '../src/lib/latex/document'

const main = ['\\documentclass{article}', '\\begin{document}', 'This is the first paragraph.',
  '', '\\input{chapter}', '', 'This is the last paragraph.', '\\end{document}'].join('\n')
const chapter = 'This chapter contains an important result.'
const now = '2026-09-01T05:14:23.000Z'

test('章节原稿缺失时保留整篇校对译本，拦截收费和重编，仍可导出', async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-chapter-check-'))
  t.after(() => fs.rm(dir, { recursive: true, maxRetries: 3, force: true }))
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'no-tex')
  process.env.DEEPSEEK_API_KEY = 'offline-chapters-test'
  const paths = await import('../src/lib/paths')
  assert.equal(paths.CACHE_ROOT, dir)
  const calls = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected request') })
  const { paperAction, retryPlan, recompileCachedPaper, getSegments } = await import('../src/lib/pipeline')
  const { GET } = await import('../src/app/api/papers/[id]/text/route')
  const sources = new Map([['main.tex', main], ['chapter.tex', chapter]])
  let num = 0
  async function save(missing?: string | Buffer) {
    const id = '2602.' + String(83001 + num++)
    const rows = documentOrder('main.tex', sources, [...prepareSegments(sources, [], { id }, 'main.tex').values()].flat())
    assert.deepEqual(rows.map(r => r.file), ['main.tex', 'chapter.tex', 'main.tex'])
    for (const [i, row] of rows.entries()) {
      const text = ['第一段译文。', '已校对的重要结果。'][i]
      if (text) Object.assign(row, { status: 'done', reviewed: true, zhText: text, zhPayload: text, zhLatex: text, attempts: 1 })
      else Object.assign(row, { status: 'fallback', zhText: row.enText, zhLatex: row.origLatex, error: '未译' })
    }
    const state = { id, stage: 'degraded', meta: { id }, segmentDone: 3, segmentTotal: 3, fallbackCount: 1,
      warnings: [], updatedAt: now, createdAt: now, compileRounds: 0 }
    await fs.mkdir(paths.srcDir(id), { recursive: true })
    await fs.writeFile(path.join(paths.srcDir(id), 'main.tex'), main)
    if (missing !== undefined) await fs.writeFile(path.join(paths.srcDir(id), 'chapter.tex'), missing)
    await fs.writeFile(paths.segmentsPath(id), JSON.stringify(rows))
    await fs.writeFile(paths.statePath(id), JSON.stringify(state))
    return { id, state, rows }
  }

  await t.test('有效章节缺失或被截空时，动作不能让旧译文消失', async () => {
    for (const empty of [undefined, '', '\ufeff \r\n', '% archived\n % no longer here',
      Buffer.from([0xfe, 0xff]), Buffer.from([0xff, 0xfe])]) {
      const { id, state, rows } = await save(empty)
      for (const action of ['recompile', 'resume', 'reset'] as const) {
        await assert.rejects(paperAction(id, action, now), /章节源码/)
        assert.equal(await fs.readFile(paths.statePath(id), 'utf8'), JSON.stringify(state))
        assert.equal(await fs.readFile(paths.segmentsPath(id), 'utf8'), JSON.stringify(rows))
      }
      await assert.rejects(retryPlan(id, now), /章节源码/)
      assert.equal(calls.mock.callCount(), 0)
      await fs.writeFile(path.join(paths.srcDir(id), 'chapter.tex'), chapter)
      const result = await recompileCachedPaper(id)
      assert.equal(result?.stage, 'degraded')
      assert.equal((await getSegments(id))[1].zhText, '已校对的重要结果。')
    }
  })

  await t.test('缓存缺章节时双语与中文导出均提示并保留已校对内容', async () => {
    const { id } = await save()
    for (const search of ['', '?mode=zh']) {
      const file = await GET(new Request('http://127.0.0.1:3000/text' + search), { params: Promise.resolve({ id }) })
      assert.equal(file.status, 200)
      const output = await file.text()
      assert.match(output, /部分.*章节源码/)
      assert.match(output, /第一段译文。[\s\S]*已校对的重要结果。[\s\S]*This is the last paragraph\./)
      assert.equal(output.split('已校对的重要结果。').length, 2)
    }
  })
})
