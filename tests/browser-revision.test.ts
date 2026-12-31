import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import undici from 'undici'
import type { PaperState } from '../src/lib/types'

test('旧标签页缺少版本时不能写设置或触发收费，免费入口与本机脚本保持可用', { timeout: 15000 }, async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-browser-revision-'))
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'no-compiler')
  delete process.env.DEEPSEEK_API_KEY
  delete process.env.DEEPSEEK_MODEL
  t.after(async () => {
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-browser-revision-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const model = 'deepseek-flash', key = 'offline-browser-fixture'
  let checks = 0, jobs = 0
  const network = t.mock.method(undici, 'fetch', async () => { throw new Error('禁止外部下载') })
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + key)
    if (url === 'https://api.deepseek.com/models') {
      checks++
      return Response.json({ data: [{ id: model }] })
    }
    assert.equal(url, 'https://api.deepseek.com/chat/completions')
    jobs++
    return new Response(null, { status: 402 })
  })
  const paths = await import('../src/lib/paths')
  assert.equal(paths.CACHE_ROOT, dir)
  const settings = await import('../src/app/api/settings/route')
  const papers = await import('../src/app/api/papers/route')
  const paper = await import('../src/app/api/papers/[id]/route')
  const { activeJobCount, getState } = await import('../src/lib/pipeline')
  const wait = async () => {
    for (let n = 0; n < 500 && activeJobCount(); n++) await delay(10)
    assert.equal(activeJobCount(), 0)
  }
  const origin = 'http://localhost:3000'
  const browser = { 'Sec-Fetch-Site': 'same-origin' }
  const script = { 'Sec-Fetch-Mode': 'cors', 'user-agent': 'node' }
  const request = (route: string, headers: Record<string, string>, body = {}) => new Request(origin + '/api/' + route, {
    method: 'POST', headers: { origin, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  })
  const action = (id: string, query: string, headers: Record<string, string>) =>
    paper.POST(request('papers/' + id + '?action=' + query, headers), { params: Promise.resolve({ id }) })
  const id = '2511.11930', fresh = '2511.11931', stamp = '2026-01-01T00:00:00.000Z'
  for (const paperId of [id, fresh]) {
    await fs.mkdir(paths.srcDir(paperId), { recursive: true })
    await fs.writeFile(path.join(paths.srcDir(paperId), 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nWe compare the experimental results.\n\\end{document}')
  }
  const state: PaperState = { id, meta: { id, title: 'Results', abstract: 'Experiments.' }, stage: 'paused',
    segmentDone: 0, segmentTotal: 0, compileRounds: 0, warnings: [], createdAt: stamp, updatedAt: stamp }
  await fs.writeFile(paths.statePath(id), JSON.stringify(state))
  const cached = await papers.POST(request('papers', browser, { input: id }))
  assert.deepEqual(await cached.json(), { id })
  const trial = await papers.POST(request('papers', browser, { input: id, preview: true }))
  assert.deepEqual(await trial.json(), { id: 'preview-' + id })
  await wait()
  assert.equal((await getState('preview-' + id))?.stage, 'degraded')
  assert.equal((await action('preview-' + id, 'recompile', browser)).status, 200)
  await wait()
  assert.equal(jobs + checks, 0)

  const save = { action: 'save', provider: 'deepseek', model, concurrency: 1, apiKey: key, remember: false }
  assert.equal((await settings.POST(request('settings', browser, save))).status, 409)
  const first = await settings.POST(request('settings', browser, { ...save, revision: '0' }))
  assert.equal((await first.json()).keySource, 'memory')
  const file = path.join(dir, '_settings', 'translation.json')
  const saved = await fs.readFile(file, 'utf8')
  assert.ok(!saved.includes(key))
  for (const headers of [browser, { 'sec-ch-ua': '"Chromium"' }, { 'user-agent': 'Mozilla/5.0' }] as Record<string, string>[]) {
    for (const a of ['forget', 'save', 'glossary']) {
      const reply = await settings.POST(request('settings', headers, { ...save, action: a, glossary: 'VLA = 新术语' }))
      assert.equal(reply.status, 409)
      assert.ok(!(await reply.text()).includes(key))
    }
    const denied = await papers.POST(request('papers', headers, { input: fresh }))
    assert.match((await denied.json()).error, /翻译设置已更改/)
    assert.equal(await getState(fresh), null)
  }
  assert.equal(await fs.readFile(file, 'utf8'), saved)
  assert.equal(checks, 1)
  assert.equal((await settings.POST(request('settings', browser, { ...save, action: 'test' }))).status, 200)
  assert.equal(checks, 2)
  const local = await settings.POST(request('settings', script, { action: 'glossary', glossary: 'VLA = 视觉语言动作模型' }))
  const latest = await local.json()
  assert.equal(latest.keySource, 'memory')
  const current = { ...browser, 'X-Arxiv-Settings-Revision': latest.revision }
  for (const a of ['resume', 'reset']) {
    assert.equal((await action(id, a + '&updatedAt=' + stamp, browser)).status, 409)
    assert.equal((await action(id, a, current)).status, 409)
    assert.equal((await action(id, a + '&updatedAt=stale', current)).status, 409)
  }
  assert.equal(await fs.readFile(paths.statePath(id), 'utf8'), JSON.stringify(state))
  assert.equal(jobs, 0)
  assert.equal((await action(id, 'resume&output=text&updatedAt=' + stamp, current)).status, 409)
  const allowText = async (target: string, headers: Record<string, string>) => {
    const paused = await getState(target)
    assert.equal(paused?.error?.code, 'LAYOUT_PREFLIGHT')
    assert.equal(paused?.stage, 'paused')
    assert.equal(paused?.usage, undefined)
    const query = 'resume&output=text&updatedAt=' + encodeURIComponent(paused!.updatedAt)
    assert.equal((await action(target, 'resume&output=text', headers)).status, headers === script ? 400 : 409)
    assert.equal((await action(target, query + '&output=text', headers)).status, 400)
    assert.equal((await action(target, query, browser)).status, 409)
    assert.equal((await action(target, query, headers)).status, 200)
    await wait()
    assert.equal((await action(target, query, headers)).status, 409)
  }
  assert.equal((await action(id, 'resume&updatedAt=' + stamp, current)).status, 200)
  await wait()
  assert.equal(jobs, 0)
  await allowText(id, current)
  assert.equal(jobs, 1)
  assert.equal((await papers.POST(request('papers', current, { input: fresh }))).status, 200)
  await wait()
  assert.equal(jobs, 1)
  await allowText(fresh, current)
  assert.equal(jobs, 2)
  assert.equal((await action(fresh, 'resume', script)).status, 200)
  await wait()
  assert.equal(jobs, 2)
  await allowText(fresh, script)
  assert.equal(jobs, 3)
  assert.equal(network.mock.callCount(), 0)
})
