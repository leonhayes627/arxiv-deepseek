import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import undici from 'undici'
import type { PaperState, Segment } from '../src/lib/types'

test('离线重编前检查正文译文，只有标题时保留可续译的断点', async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-partial-recompile-'))
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'no-tex')
  process.env.DEEPSEEK_API_KEY = ''
  t.after(async () => {
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-partial-recompile-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const offline = async () => { throw new Error('禁止联网') }
  const downloads = t.mock.method(undici, 'fetch', offline)
  const calls = t.mock.method(globalThis, 'fetch', offline)
  const p = await import('../src/lib/paths')
  assert.equal(p.CACHE_ROOT, dir)
  const { prepareSegments } = await import('../src/lib/latex/segments')
  const { activeJobCount, getState, getSegments, recompileCachedPaper, paperAction } = await import('../src/lib/pipeline')
  const stamp = '2026-01-01T00:00:00.000Z'
  const source = [
    '\\documentclass{article}', '\\title{A study of learning}', '\\begin{document}',
    '\\begin{abstract}', 'We introduce the research problem.', '\\end{abstract}',
    '', 'We report the measurements in the first experiment.', '',
    'We describe the conclusions of the second experiment.', '\\end{document}',
  ].join('\n')
  function translated(row: Segment, text: string) {
    Object.assign(row, { status: 'done', attempts: 1, zhPayload: text, zhText: text, zhLatex: text })
  }
  async function seed(id: string, stage: 'paused' | 'failed', translatedBody?: 'abstract' | 'para') {
    const meta = { id, title: 'A study of learning', titleZh: '学习研究', abstract: 'We introduce the research problem.' }
    const rows = prepareSegments(new Map([['main.tex', source]]), [], meta, 'main.tex').get('main.tex')!
    assert.deepEqual(rows.map(row => row.kind), ['title', 'abstract', 'para', 'para'])
    translated(rows[0], meta.titleZh)
    if (translatedBody) translated(rows.find(row => row.kind === translatedBody)!, '我们报告实验结果。')
    if (stage === 'failed') {
      for (const row of rows) if (row.status === 'pending') {
        Object.assign(row, { status: 'fallback', zhText: row.enText, zhLatex: row.origLatex, attempts: 2 })
      }
    }
    const state: PaperState = {
      id, meta, stage, segmentTotal: rows.length, segmentDone: rows.filter(row => row.status !== 'pending').length,
      warnings: [], compileRounds: 0, createdAt: stamp, updatedAt: stamp,
      translation: { provider: 'deepseek', model: 'deepseek-flash', concurrency: 1 },
      usage: { requests: 1, promptTokens: 12, completionTokens: 6 },
      fallbackCount: rows.filter(row => row.status === 'fallback').length,
    }
    await fs.mkdir(p.srcDir(id), { recursive: true })
    await fs.writeFile(path.join(p.srcDir(id), 'main.tex'), source)
    await fs.writeFile(p.segmentsPath(id), JSON.stringify(rows))
    await fs.writeFile(p.statePath(id), JSON.stringify(state))
  }
  for (const [id, stage] of [['2601.71041', 'paused'], ['2601.71042', 'failed']] as const) {
    await seed(id, stage)
    const before = await fs.readdir(p.paperDir(id))
    const state = await fs.readFile(p.statePath(id))
    const rows = await fs.readFile(p.segmentsPath(id))
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(paperAction(id, 'recompile', stamp), /正文.*继续翻译/)
      assert.equal(activeJobCount(), 0)
      assert.deepEqual(await fs.readFile(p.statePath(id)), state)
      assert.deepEqual(await fs.readFile(p.segmentsPath(id)), rows)
      assert.deepEqual(await fs.readdir(p.paperDir(id)), before)
      assert.equal((await getState(id))?.stage, stage)
    }
  }
  for (const [id, kind] of [['2601.71043', 'abstract'], ['2601.71044', 'para']] as const) {
    await seed(id, 'paused', kind)
    const state = await recompileCachedPaper(id)
    assert.equal(state?.stage, 'degraded')
    assert.equal(state.fallbackCount, 2)
    assert.equal(state.previousAvailable, true)
    assert.equal((await getSegments(id)).filter(row => row.zhPayload).length, 2)
    assert.equal((await paperAction(id, 'restore', state.updatedAt)).stage, 'paused')
  }
  await t.test('唯一补译段仅在 PDF 中回退，恢复旧断点后仍能撤回到补译版本', async () => {
    const { repairTranslations } = await import('../src/lib/latex/repair')
    const id = '2601.71045'
    await seed(id, 'paused', 'para')
    const original = await getSegments(id)
    const rebuilt = await recompileCachedPaper(id)
    assert.equal(rebuilt?.stage, 'degraded')
    const rows = await getSegments(id)
    const last = rows.at(-1)!
    translated(last, '我们描述第二次实验的结论。')
    delete last.error
    // Only the last translated row prevents the simulated PDF build.
    await repairTranslations(rows, async () => ({
      ok: last.zhLatex === last.origLatex, rounds: 1, log: '', errors: [],
    }))
    assert.equal(last.status, 'fallback')
    assert.equal(last.zhLatex, last.origLatex)
    assert.equal(last.zhPayload, '我们描述第二次实验的结论。')
    const usage = { requests: 2, promptTokens: 22, completionTokens: 14 }
    const pdf = '%PDF-1.4\nfixture\n%%EOF'
    await fs.writeFile(p.pdfPath(id), pdf)
    await fs.writeFile(p.segmentsPath(id), JSON.stringify(rows))
    await fs.writeFile(p.statePath(id), JSON.stringify({
      ...rebuilt, stage: 'done', compileOnly: false, pdfPath: 'paper.pdf',
      usage, fallbackCount: 1, pdfFallbackCount: 1, warnings: [],
    }))
    const prior = await paperAction(id, 'restore', rebuilt.updatedAt)
    assert.equal(prior.stage, 'paused')
    assert.deepEqual(await getSegments(id), original)
    assert.equal(prior.previousAvailable, true)
    const recovered = await paperAction(id, 'restore', prior.updatedAt)
    assert.equal(recovered.stage, 'done')
    assert.deepEqual(recovered.usage, usage)
    assert.equal(recovered.pdfFallbackCount, 1)
    assert.deepEqual(await getSegments(id), rows)
    assert.equal(await fs.readFile(p.pdfPath(id), 'utf8'), pdf)
    assert.equal(recovered.previousAvailable, false)
  })
  assert.equal(downloads.mock.callCount(), 0)
  assert.equal(calls.mock.callCount(), 0)
})
