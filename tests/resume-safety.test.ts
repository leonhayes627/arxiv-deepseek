import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { PaperState } from '../src/lib/types'

test('进程在段落和进度分别落盘时退出，恢复前核对真实断点', { timeout: 15000 }, async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-resume-test-'))
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.DEEPSEEK_API_KEY = 'offline-fixture-only'
  t.after(async () => {
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-resume-test-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const sent: string[] = []
  let response: ((init: RequestInit) => Promise<Response>) | undefined
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions')
    const body = JSON.parse(String(init.body))
    assert.equal(body.model, 'deepseek-flash')
    sent.push(body.messages[1].content.split('待译片段：\n')[1])
    if (response) return response(init)
    return Response.json({ error: { code: 402 } }, { status: 402 })
  })
  const p = await import('../src/lib/paths')
  assert.equal(p.CACHE_ROOT, dir)
  const { prepareSegments } = await import('../src/lib/latex/segments')
  const { paperAction, getState, getSegments, activeJobCount, subscribe } = await import('../src/lib/pipeline')
  const { getSettings } = await import('../src/lib/settings')
  const { DEFAULT_DEEPSEEK_MODEL } = await import('../src/lib/models')
  const settings = { provider: 'deepseek' as const, model: 'deepseek-flash', concurrency: 1 }
  process.env.DEEPSEEK_MODEL = 'unknown-test-model'
  assert.equal((await getSettings()).model, DEFAULT_DEEPSEEK_MODEL)
  process.env.DEEPSEEK_MODEL = ' deepseek-v4-pro '
  assert.equal((await getSettings()).model, 'deepseek-v4-pro')
  await fs.mkdir(path.join(dir, '_settings'))
  await fs.writeFile(path.join(dir, '_settings', 'translation.json'), JSON.stringify(settings))
  assert.equal((await getSettings()).model, settings.model)
  const stamp = '2026-01-01T00:00:00.000Z'
  const translated = '我们介绍第一项实验。'
  async function seed(id: string, stage: PaperState['stage'], cached: boolean, model = settings.model) {
    const source = [
      '\\documentclass{article}', '\\begin{document}',
      'We describe the first experiment.', '', 'We measure the time of the second experiment.', '',
      ...(stage === 'segmenting' ? ['\\begin{tabular}{cc} Method & Accuracy \\\\ \\end{tabular}'] : []),
      '\\end{document}',
    ].join('\n')
    const state: PaperState = {
      id, stage, meta: { id, title: 'Experiments', abstract: 'A short summary.' },
      segmentDone: 0, segmentTotal: 0, translation: { ...settings, model },
      createdAt: stamp, updatedAt: stamp, warnings: [], compileRounds: 0,
    }
    const rows = prepareSegments(new Map([['main.tex', source]]), [], state.meta, 'main.tex').get('main.tex')!
    if (stage === 'translating') state.segmentTotal = rows.length
    if (cached) Object.assign(rows[0], { zhPayload: translated, zhText: translated, zhLatex: translated, status: 'done', attempts: 1 })
    await fs.mkdir(p.srcDir(id), { recursive: true })
    await fs.writeFile(path.join(p.srcDir(id), 'main.tex'), source)
    await fs.writeFile(p.statePath(id), JSON.stringify(state))
    await fs.writeFile(p.segmentsPath(id), JSON.stringify(rows))
    assert.equal((await getState(id))?.stage, 'paused')
    return { state, rows }
  }
  async function drained() {
    for (let i = 0; i < 500 && activeJobCount(); i++) await delay(5)
    assert.equal(activeJobCount(), 0)
  }

  for (const [id, stage, model, message] of [
    ['2601.54101', 'translating', 'deepseek-v4-pro', /当前模型与原任务不同/],
    ['2601.54102', 'queued', settings.model, /重置或首次切段/],
  ] as const) {
    const { state, rows } = await seed(id, stage, true, model)
    await assert.rejects(paperAction(id, 'resume', stamp), message)
    assert.equal(await fs.readFile(p.statePath(id), 'utf8'), JSON.stringify(state))
    assert.deepEqual(await getSegments(id), JSON.parse(JSON.stringify(rows)))
  }
  const lost = '2601.54103'
  await seed(lost, 'translating', false)
  await fs.rm(p.segmentsPath(lost))
  await assert.rejects(paperAction(lost, 'resume', stamp), /缓存译文缺失/)
  assert.equal(sent.length, 0)

  for (const [id, stage, cached] of [
    ['2601.54104', 'translating', true],
    ['2601.54105', 'segmenting', false],
  ] as const) {
    const { rows } = await seed(id, stage, cached)
    if (!cached) assert.ok(rows.some(row => row.kind === 'cell' && row.zhPayload))
    sent.length = 0
    await paperAction(id, 'resume', stamp)
    await drained()
    assert.equal((await getState(id))?.error?.code, 'DEEPSEEK_402')
    assert.deepEqual(sent, [rows[cached ? 1 : 0].payload])
    if (cached) assert.equal((await getSegments(id))[0].zhPayload, translated)
  }

  await t.test('排队时更换或移除密钥，已开始的任务使用原账户，下一篇等用户确认', async () => {
    const first = 'offline-qa-account-a', second = 'offline-qa-account-b'
    for (const [active, waiting, replacement] of [
      ['2601.54106', '2601.54107', second],
      ['2601.54108', '2601.54109', ''],
    ] as const) {
      process.env.DEEPSEEK_API_KEY = first
      await seed(active, 'translating', false)
      await seed(waiting, 'translating', false)
      const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
      const accounts: string[] = []
      const events: string[] = []
      const unsubscribe = subscribe(waiting, state => events.push(JSON.stringify(state)))
      response = async init => {
        const authorization = new Headers(init.headers).get('Authorization')
        accounts.push(authorization === 'Bearer ' + first ? 'A' : authorization === 'Bearer ' + second ? 'B' : '?')
        if (accounts.length === 1) {
          started.resolve()
          await release.promise
          return Response.json({ choices: [{ message: { content: translated }, finish_reason: 'stop' }] })
        }
        return Response.json({ error: { code: 402 } }, { status: 402 })
      }
      try {
        await paperAction(active, 'resume')
        await started.promise
        await paperAction(waiting, 'resume')
        assert.equal(activeJobCount(), 2)
        process.env.DEEPSEEK_API_KEY = replacement
      } finally {
        release.resolve()
      }
      await drained()
      unsubscribe()
      assert.deepEqual(accounts, ['A', 'A'])
      const paused = await getState(waiting)
      assert.equal(paused?.stage, 'paused')
      assert.match(paused!.error!.message, /密钥.*手动继续/)
      assert.equal(paused!.usage, undefined)
      const record = events.join('') + await fs.readFile(p.statePath(waiting), 'utf8') +
        await fs.readFile(p.segmentsPath(waiting), 'utf8')
      for (const value of [first, second]) {
        assert.ok(!record.includes(value) && !record.includes(createHash('sha256').update(value).digest('hex')))
      }
      process.env.DEEPSEEK_API_KEY = second
      await paperAction(waiting, 'resume', paused!.updatedAt)
      await drained()
      assert.deepEqual(accounts, ['A', 'A', 'B'])
    }
  })
})
