import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { acceptPaper, followPaper, paperActivity, postPaper, reviewSuperseded, sameRevisionWrite } from '../src/components/paper-session'
import type { PaperState } from '../src/lib/types'

const id = '2501.00007', stamp = '2026-01-02T03:04:05.000Z'
const api = '/api/papers/' + id
const sendReviewRequest = (path: string, body: string, signal: AbortSignal) => postPaper(path + '/segments', signal, body)
const saved: PaperState = { id, meta: { id }, stage: 'degraded', createdAt: stamp, updatedAt: stamp,
  warnings: [], compileRounds: 1, segmentTotal: 3, segmentDone: 3 }
const writing: PaperState = { ...saved, stage: 'paused', error: { code: 'ACTIVE_ELSEWHERE', message: '正在写入' } }

test('校对应答迟于另一窗口恢复时保留草稿，自己的编译进度更新不构成版本冲突', () => {
  const receipt: PaperState = { ...saved, stage: 'queued', updatedAt: '2026-01-02T03:04:06.000Z' }
  const later = { ...saved, updatedAt: '2026-01-02T03:04:07.000Z' }
  for (const stage of ['done', 'degraded', 'failed', 'paused'] as const) {
    assert.ok(reviewSuperseded(receipt, { ...later, stage }))
  }
  assert.equal(reviewSuperseded(receipt, { ...later, stage: 'compiling' }), false)
  assert.equal(reviewSuperseded(receipt, { ...later, id: '2501.00008' }), false)
  assert.equal(reviewSuperseded(receipt, { ...saved, updatedAt: receipt.updatedAt }), false)
  assert.equal(reviewSuperseded(receipt, saved), false)
  assert.equal(reviewSuperseded(receipt, undefined), false)
})

test('同版本草稿在跨窗口写入期间只读，回滚时可重新进入校对', () => {
  const before = acceptPaper(saved, writing)
  assert.equal(paperActivity(before), 'external')
  assert.equal(sameRevisionWrite(before, id, stamp), true)
  const rollback = acceptPaper(before, saved)
  assert.equal(paperActivity(rollback), 'idle')
  assert.equal(sameRevisionWrite(rollback, id, stamp), false)
  const done = { ...saved, updatedAt: '2026-01-02T03:04:06.000Z' }
  assert.equal(acceptPaper(done, writing), done)
  assert.equal(sameRevisionWrite(acceptPaper(before, done), id, stamp), false)
})

test('临时写入只认同一论文、完全相同的有效版本，恢复中断仍然锁定', () => {
  const sameTime = '2026-01-02T11:04:05+08:00'
  for (const other of [
    undefined, { ...writing, id: '2501.00008' }, { ...writing, preview: true },
    { ...writing, stage: 'failed' }, { ...writing, updatedAt: sameTime },
    { ...writing, updatedAt: '2026-01-02T03:04:06.000Z' },
    { ...writing, error: { code: 'RESTORE_INTERRUPTED', message: '恢复中断' } },
    { ...writing, error: { code: 'PAUSED', message: '已暂停' } },
  ] satisfies Array<PaperState | undefined>) assert.equal(sameRevisionWrite(other, id, stamp), false)
  assert.equal(sameRevisionWrite({ ...writing, updatedAt: 'invalid' }, id, 'invalid'), false)
})

for (const action of ['apply', 'draft', 'check']) {
  test('校对 ' + action + ' 无响应超时不重发，保留会话以便只读核对', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const pending = Promise.withResolvers<Response>()
    const session = new AbortController()
    const calls: RequestInit[] = []
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      assert.equal(url, api + '/segments')
      calls.push(init)
      return pending.promise
    })
    const body = JSON.stringify({ action, updatedAt: stamp, edits: [] })
    const done = assert.rejects(sendReviewRequest(api, body, session.signal), /超时/)
    t.mock.timers.tick(89999)
    assert.equal(calls[0].signal?.aborted, false)
    t.mock.timers.tick(1)
    await done
    assert.equal(session.signal.aborted, false)
    assert.equal(calls[0].signal?.aborted, true)
    pending.resolve(Response.json({ state: saved }))
    await flush()
    assert.deepEqual(calls.map(request => [request.method, request.body]), [['POST', body]])
  })
}

test('只收到响应头也会超时，晚到的正文不能被当成第二次提交的结果', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const json = Promise.withResolvers<unknown>()
  const session = new AbortController()
  const network = t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: () => json.promise }))
  const done = assert.rejects(sendReviewRequest(api, '{}', session.signal), /超时/)
  await flush()
  t.mock.timers.tick(90000)
  await done
  json.resolve({ state: saved })
  await flush()
  assert.equal(network.mock.callCount(), 1)
  assert.equal(session.signal.aborted, false)
})

test('正常校验不残留超时，已关闭的校对会话不发送新的提交', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const session = new AbortController()
  const requests: RequestInit[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests.push(init)
    return Response.json({ checked: [{ id: 8 }] })
  })
  const result = await sendReviewRequest(api, '{}', session.signal)
  assert.deepEqual(result.data.checked, [{ id: 8 }])
  session.abort()
  t.mock.timers.tick(90000)
  assert.equal(requests[0].signal?.aborted, false)
  await assert.rejects(sendReviewRequest(api, '{}', session.signal), { name: 'AbortError' })
  assert.equal(requests.length, 1)
})

test('切回窗口时旧的版面检查尚未返回，多个焦点事件只合并一次只读更新', async t => {
  const first = Promise.withResolvers<Response>()
  const newer = { ...saved, updatedAt: '2026-01-02T03:04:06.000Z' }
  const calls: string[] = []
  const seen: PaperState[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push((init.method ?? 'GET') + ' ' + url)
    return calls.length === 1 ? first.promise : Response.json({ state: newer })
  })
  const monitor = followPaper(id, 'idle', state => seen.push(state), () => {})
  t.after(monitor.close)
  for (let i = 0; i < 15; i++) monitor.focus()
  assert.equal(calls.length, 1)
  first.resolve(Response.json({ state: saved }))
  await flush()
  assert.deepEqual(calls, Array(2).fill('GET ' + api + '?checkLayout=1'))
  assert.deepEqual(seen, [saved, newer])
})

test('焦点刷新超时且离线时不循环重试，迟到的旧内容不覆盖断线提示', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const old = Promise.withResolvers<Response>()
  const signals: AbortSignal[] = []
  const offline: boolean[] = []
  const seen: PaperState[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    signals.push(init.signal!)
    if (signals.length === 1) return old.promise
    throw new Error('offline')
  })
  const monitor = followPaper(id, 'idle', state => seen.push(state), down => offline.push(down))
  t.after(monitor.close)
  monitor.focus()
  monitor.focus()
  t.mock.timers.tick(90000)
  await flush()
  old.resolve(Response.json({ state: saved }))
  t.mock.timers.tick(600000)
  await flush()
  assert.equal(signals.length, 2)
  assert.equal(signals[0].aborted, true)
  assert.deepEqual(seen, [])
  assert.ok(offline.length && offline.every(Boolean))
})

test('切换论文或关闭窗口后丢弃旧的焦点请求和未结束的读取', async t => {
  const stale = Promise.withResolvers<Response>()
  const other = { ...saved, id: '2501.00008', meta: { id: '2501.00008' } }
  const seen: PaperState[] = []
  const network = t.mock.method(globalThis, 'fetch', async (url: string) =>
    url.startsWith(api + '?') ? stale.promise : Response.json({ state: other }))
  const old = followPaper(id, 'idle', state => seen.push(state), () => {})
  old.focus()
  old.close()
  const monitor = followPaper(other.id, 'idle', state => seen.push(state), () => {})
  t.after(monitor.close)
  old.focus()
  stale.resolve(Response.json({ state: saved }))
  await flush()
  assert.deepEqual(seen, [other])
  assert.equal(network.mock.callCount(), 2)
})

test('运行中的任务先收到进度事件时，切窗不会额外请求或用迟到响应覆盖进度', async t => {
  const current: PaperState = { ...saved, stage: 'translating', updatedAt: '2026-01-02T03:04:06.000Z' }
  const stale = Promise.withResolvers<Response>()
  const seen: PaperState[] = []
  class Stream {
    static current: Stream
    onmessage?: (event: { data: string }) => void
    constructor() { Stream.current = this }
    close() {}
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'EventSource')
  Object.defineProperty(globalThis, 'EventSource', { value: Stream, configurable: true })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'EventSource', previous)
    else Reflect.deleteProperty(globalThis, 'EventSource')
  })
  const network = t.mock.method(globalThis, 'fetch', async () => stale.promise)
  const monitor = followPaper(id, 'running', state => seen.push(state), () => {})
  t.after(monitor.close)
  for (let i = 0; i < 10; i++) monitor.focus()
  Stream.current.onmessage!({ data: JSON.stringify(current) })
  stale.resolve(Response.json({ state: saved }))
  await flush()
  assert.deepEqual(seen, [current])
  assert.equal(network.mock.callCount(), 1)
})
