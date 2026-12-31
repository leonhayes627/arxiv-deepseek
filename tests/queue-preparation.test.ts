import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import undici from 'undici'
import { canPauseTranslation } from '../src/lib/labels'

test('暂停排队、下载、切段时不发出新请求，旧队列和旧页面不影响下一次启动', { timeout: 35000 }, async t => {
  const temp = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(temp, 'arxiv-pause-ready-'))
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'no-compiler')
  process.env.DEEPSEEK_API_KEY = 'offline-queue-fixture'
  const { enqueue, activeJobCount, getState, subscribe, paperAction, getSegments } = await import('./text-pipeline')
  const p = await import('../src/lib/paths')
  assert.equal(p.CACHE_ROOT, dir)
  const gate = Promise.withResolvers<void>()
  const began = Promise.withResolvers<void>()
  const downloading = Promise.withResolvers<void>()
  let downloads = 0
  const requests: number[] = []
  const drain = async () => {
    for (let i = 0; i < 1000 && activeJobCount(); i++) await delay(8)
    assert.equal(activeJobCount(), 0)
  }
  t.after(async () => {
    gate.resolve()
    await drain()
    if (path.dirname(dir) === temp && await fs.realpath(dir) === dir && path.basename(dir).startsWith('arxiv-pause-ready-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  t.mock.method(undici, 'fetch', (_url: string, options: { signal: AbortSignal }) => {
    downloads++
    downloading.resolve()
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
    })
  })
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions')
    const text = JSON.parse(String(init.body)).messages.at(-1).content
    const n = Number(text.match(/model (\d+)\.\s*$/)?.[1])
    assert.ok(n)
    requests.push(n)
    if (n === 1) {
      began.resolve()
      await gate.promise
    }
    return Response.json({ id: 'local-' + n, choices: [{ message: { content: '我们研究模型 ' + n + ' 的表现。' }, finish_reason: 'stop' }] })
  })
  const paper = async (n: number) => {
    const id = '2401.8100' + n
    await fs.mkdir(p.srcDir(id), { recursive: true })
    await fs.writeFile(path.join(p.srcDir(id), 'main.tex'), [
      '\\documentclass{article}', '\\begin{document}', 'We study the performance of model ' + n + '.', '\\end{document}',
    ].join('\n'))
    return id
  }

  await t.test('第一篇仍在翻译时，第二篇可立即暂停、恢复，原来的队列位置永不执行', async () => {
    const id = await paper(2)
    await enqueue(await paper(1))
    await began.promise
    const first = (await enqueue(id)).state
    assert.equal(first.stage, 'queued')
    assert.equal(activeJobCount(), 2)
    const stopped = await paperAction(id, 'pause', first.updatedAt)
    assert.equal(stopped.stage, 'paused')
    assert.equal((await getState(id))?.error?.code, 'PAUSED')
    assert.equal(activeJobCount(), 1)
    const next = await paperAction(id, 'resume', stopped.updatedAt)
    assert.equal(next.stage, 'queued')
    await assert.rejects(paperAction(id, 'pause', first.updatedAt), /版本/)
    assert.equal((await getState(id))?.stage, 'queued')
    assert.deepEqual(requests, [1])
    assert.equal(downloads, 0)
    gate.resolve()
    await drain()
    assert.deepEqual(requests, [1, 2])
    assert.equal((await getState(id))?.stage, 'degraded')
    assert.equal((await getSegments(id))[0].status, 'done')
  })
  await t.test('首条排队通知中暂停，任务不应被唤醒或残留写锁', async () => {
    const id = await paper(3)
    let paused: Promise<unknown> | undefined
    const stop = subscribe(id, state => {
      if (state.stage === 'queued') paused = paperAction(id, 'pause', state.updatedAt)
    })
    await enqueue(id)
    await paused
    stop()
    await drain()
    assert.equal((await getState(id))?.stage, 'paused')
    assert.deepEqual(requests, [1, 2])
    await paperAction(id, 'resume')
    await drain()
    assert.deepEqual(requests, [1, 2, 3])
  })
  await t.test('正在下载时暂停会取消下载，不重试备用站点或发送翻译', async () => {
    const id = '2401.81004'
    await enqueue(id)
    await downloading.promise
    const state = (await getState(id))!
    assert.equal(state.stage, 'downloading')
    await paperAction(id, 'pause', state.updatedAt)
    await drain()
    assert.equal(downloads, 1)
    assert.equal((await getState(id))?.error?.code, 'PAUSED')
    assert.deepEqual(requests, [1, 2, 3])
    assert.deepEqual((await fs.readdir(p.paperDir(id))).filter(name => name.startsWith('src-')), [])
  })
  await t.test('切段时暂停会阻止第一条请求，不影响同一论文恢复', async () => {
    const id = await paper(5)
    const stop = subscribe(id, state => {
      if (state.stage === 'segmenting') void paperAction(id, 'pause', state.updatedAt)
    })
    await enqueue(id)
    await drain()
    stop()
    assert.equal((await getState(id))?.stage, 'paused')
    assert.deepEqual(requests, [1, 2, 3])
    await paperAction(id, 'resume')
    await drain()
    assert.deepEqual(requests, [1, 2, 3, 5])
  })
})

test('试排、校对重编以及已经收尾的任务不出现收费任务暂停入口', () => {
  for (const stage of ['queued', 'downloading', 'parsing', 'segmenting', 'preflight', 'translating'] as const) {
    assert.equal(canPauseTranslation({ stage }), true)
    assert.equal(canPauseTranslation({ stage, preview: true }), false)
    assert.equal(canPauseTranslation({ stage, compileOnly: true }), false)
  }
  for (const stage of ['assembling', 'compiling', 'checking', 'done', 'failed', 'degraded', 'paused'] as const) {
    assert.equal(canPauseTranslation({ stage }), false)
  }
})
