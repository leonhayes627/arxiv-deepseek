import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { PaperState, Stage } from '../src/lib/types'

const fakeKey = 'sk-offline-fixture-only'
const model = 'deepseek-flash'
const settings = { provider: 'deepseek', model, concurrency: 1, apiKey: fakeKey }
const signal = new AbortController().signal
const root = path.join(os.tmpdir(), 'arxiv-test-')
const id = '2511.01234v2'
const stamp = '2026-01-10T00:00:00.000Z'

async function workspace(t: TestContext) {
  // node:test 为每个测试文件创建独立进程。所有动态模块都在临时目录设置后加载。
  const dir = await fs.mkdtemp(root)
  process.env.ARXIV_CACHE_ROOT = dir
  delete process.env.DEEPSEEK_API_KEY
  t.after(async () => {
    if (dir.startsWith(root) && path.dirname(dir) === path.resolve(os.tmpdir())) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  return dir
}

test('本机设置、密钥保护、断点续译、重编译、历史恢复与进度流', { timeout: 30000 }, async t => {
  const dir = await workspace(t)
  const { CACHE_ROOT } = await import('../src/lib/paths')
  assert.equal(CACHE_ROOT, path.resolve(dir))
  const api = await import('../src/app/api/settings/route')
  const events = await import('../src/app/api/papers/[id]/events/route')
  const pdf = await import('../src/app/api/papers/[id]/pdf/route')
  const { getSettings, getDeepSeekKey } = await import('../src/lib/settings')
  const { paperAction, getState, getSegments, enqueue, listPapers } = await import('../src/lib/pipeline')
  const { srcDir, statePath, segmentsPath, pdfPath } = await import('../src/lib/paths')

  const post = (body: object, origin = 'http://localhost:3000') => api.POST(new Request('http://localhost:3000/api/settings',
    { method: 'POST', headers: { 'Content-Type': 'application/json', origin }, body: JSON.stringify(body) }))

  let failure = 0
  let hits = 0
  let block = false
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + fakeKey)
    if (url.endsWith('/models')) return Response.json({ data: [{ id: model }] })
    assert.equal(url, 'https://api.deepseek.com/chat/completions')
    hits++
    if (block) {
      await delay(5000, undefined, { signal: init.signal! })
    }
    if (failure) return Response.json({ error: { message: fakeKey } }, { status: failure })
    return Response.json({ choices: [{ message: { content: '测试译文。' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 14, completion_tokens: 4 } })
  })
  const settingsDir = path.join(dir, '_settings')
  await fs.mkdir(settingsDir, { recursive: true })
  for (const malformed of [null, false, ['invalid'], { ...settings, concurrency: -1, protectedKey: {} },
    { provider: 'other', model: 'other', concurrency: 'nan', protectedKey: 'plaintext' }]) {
    await fs.writeFile(path.join(settingsDir, 'translation.json'), JSON.stringify(malformed))
    const value = await getSettings()
    assert.equal(value.provider, 'deepseek')
    assert.ok(value.concurrency >= 1 && value.concurrency <= 8)
    assert.equal(value.keySource, null)
    assert.equal(await getDeepSeekKey(), '')
    assert.ok(!JSON.stringify(value).includes(fakeKey))
  }
  assert.equal((await post({ ...settings, action: 'save' }, 'https://example.org')).status, 403)
  assert.equal((await post({ ...settings, action: 'save', concurrency: 0 })).status, 400)
  assert.equal((await post({ ...settings, provider: 'other', action: 'save' })).status, 400)
  assert.equal((await post({ ...settings, action: 'test' })).status, 200)
  assert.equal((await getSettings()).keySource, null)
  if (process.platform === 'win32') {
    const saved = await post({ ...settings, action: 'save', remember: true })
    assert.equal(saved.status, 200, await saved.clone().text())
    assert.equal((await saved.json()).keySource, 'windows')
    assert.equal(await getDeepSeekKey(), fakeKey)
    const raw = await fs.readFile(path.join(dir, '_settings', 'translation.json'), 'utf8')
    assert.ok(!raw.includes(fakeKey))
  }
  const save = await post({ ...settings, action: 'save', remember: false })
  assert.equal(save.status, 200)
  assert.equal((await getSettings()).keySource, 'memory')
  assert.equal(await getDeepSeekKey(), fakeKey)
  assert.ok(!(await save.text()).includes(fakeKey))
  process.env.DEEPSEEK_API_KEY = 'sk-environment-fixture'
  assert.equal((await getSettings()).keySource, 'environment')
  assert.equal(await getDeepSeekKey(), process.env.DEEPSEEK_API_KEY)
  delete process.env.DEEPSEEK_API_KEY

  // 明确模拟编译器缺失，避免依赖本机是否安装 REVTeX 或联网安装宏包。
  process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'absent-latex')
  const tex = [
    '\\documentclass{revtex4-2}', '\\title{A small study}', '\\begin{document}',
    'We compare these methods.', '', 'The proposed approach works well.', '\\end{document}',
  ].join('\n')
  const initial: PaperState = { id, meta: { id: '2511.01234', title: 'A small study', abstract: 'A short summary.', version: '2' },
    stage: 'translating', segmentDone: 0, segmentTotal: 0, createdAt: stamp, updatedAt: stamp, warnings: [], compileRounds: 0 }
  await fs.mkdir(srcDir(id), { recursive: true })
  await fs.writeFile(path.join(srcDir(id), 'main.tex'), tex)
  await fs.writeFile(statePath(id), JSON.stringify(initial))
  assert.equal((await getState(id))?.stage, 'paused')
  assert.equal((await listPapers())[0].stage, 'paused')
  async function waitStage(stage: Stage) {
    for (let i = 0; i < 200; i++) {
      const state = await getState(id)
      if (state?.stage === stage) return state
      await delay(15)
    }
    throw new Error('未到达 ' + stage + '，当前状态 ' + JSON.stringify(await getState(id)))
  }
  block = true
  await paperAction(id, 'resume')
  await waitStage('translating')
  const ctx = { params: Promise.resolve({ id }) }
  const stream = await events.GET(new Request('http://localhost:3000/events', { signal }), ctx)
  const streamDone = stream.text()
  await assert.rejects(paperAction(id, 'reset'), /队列/)
  assert.equal((await enqueue('https://arxiv.org/pdf/' + id)).id, id)
  await paperAction(id, 'pause')
  await waitStage('paused')
  assert.match(await streamDone, /"stage":"paused"/)
  block = false
  hits = 0
  await paperAction(id, 'resume')
  const done = await waitStage('degraded')
  assert.equal(done.segmentDone, 3)
  assert.equal(done.compileRounds, 0)
  assert.ok(done.warnings.some(s => s.includes('hjfy-pdflatex') && s.includes('无需重新翻译')))
  await assert.rejects(fs.access(path.join(srcDir(id), '..', 'build')), { code: 'ENOENT' })
  assert.equal(hits, 3)
  assert.equal(done.usage?.promptTokens, 42)
  assert.equal(done.translation?.model, model)
  assert.equal((await getSegments(id))[0].zhText, '测试译文。')
  const cached = await fs.readFile(segmentsPath(id), 'utf8')

  const index = await import('../src/app/api/papers/route')
  const paper = await import('../src/app/api/papers/[id]/route')
  const rawText = await import('../src/app/api/papers/[id]/text/route')
  const cross = new Request('http://127.0.0.1:3000/papers', { headers: { origin: 'https://example.org' } })
  const local = new Request('http://localhost:3000/papers')
  assert.equal((await index.GET(cross)).status, 403)
  for (const get of [paper.GET, events.GET, pdf.GET, rawText.GET]) {
    assert.equal((await get(cross, ctx)).status, 403)
  }
  assert.equal((await index.GET(local)).status, 200)
  assert.equal((await paper.GET(local, ctx)).status, 200)
  const rows = JSON.parse(cached)
  for (const damaged of [null, {}, [null], [{ ...rows[0], tokens: [null] }], [rows[0], rows[0]],
      [rows[0], { ...rows[1], id: rows[0].id }], [{ ...rows[0], end: -1 }]]) {
    await fs.writeFile(segmentsPath(id), JSON.stringify(damaged))
    await assert.rejects(getSegments(id), /损坏或重复/)
    await assert.rejects(paperAction(id, 'recompile'), /损坏或重复/)
    assert.equal((await rawText.GET(local, ctx)).status, 409)
    assert.equal(await fs.readFile(segmentsPath(id), 'utf8'), JSON.stringify(damaged))
  }
  assert.equal(hits, 3)
  await fs.writeFile(segmentsPath(id), cached)
  await fs.writeFile(statePath(id), 'null')
  assert.equal((await paper.GET(local, ctx)).status, 409)
  assert.equal((await pdf.GET(local, ctx)).status, 409)
  assert.equal((await rawText.GET(local, ctx)).status, 409)
  assert.equal(await (await events.GET(local, ctx)).text(), '')
  await fs.writeFile(statePath(id), JSON.stringify(done))

  const getPdf = (range: string) => pdf.GET(new Request('http://localhost:3000/pdf', { headers: { range } }), ctx)
  await fs.writeFile(pdfPath(id), '%PDF-test-only')
  assert.equal((await getPdf('bytes=0-3')).status, 404)
  await fs.writeFile(statePath(id), JSON.stringify({ ...done, stage: 'done', pdfPath: 'paper.pdf' }))
  const part = await getPdf('bytes=0-3')
  assert.equal(part.status, 206)
  assert.equal(await part.text(), '%PDF')
  assert.equal((await getPdf('bytes=100-')).status, 416)
  assert.equal(await (await getPdf('bytes=-4')).text(), 'only')

  await post({ action: 'forget' })
  assert.equal((await getSettings()).keySource, null)
  await assert.rejects(paperAction(id, 'reset'), /API Key/)
  assert.equal(await fs.readFile(segmentsPath(id), 'utf8'), cached)
  await paperAction(id, 'recompile')
  await waitStage('degraded')
  assert.equal(hits, 3)
  await fs.writeFile(pdfPath(id), '%PDF-new-draft')
  await paperAction(id, 'restore')
  assert.equal(await fs.readFile(pdfPath(id), 'utf8'), '%PDF-test-only')
  assert.equal((await getState(id))?.stage, 'done')

  await post({ ...settings, action: 'save' })
  failure = 402
  await paperAction(id, 'reset')
  const failed = await waitStage('failed')
  assert.equal(failed.error?.code, 'DEEPSEEK_402')
  assert.equal(hits, 4)
  assert.ok(!(await fs.readFile(statePath(id), 'utf8')).includes(fakeKey))
  assert.ok(!(await fs.readFile(segmentsPath(id), 'utf8')).includes(fakeKey))
  await paperAction(id, 'restore')
  assert.equal(await fs.readFile(segmentsPath(id), 'utf8'), cached)
  assert.equal((await getState(id))?.stage, 'done')
})
