import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { followPaper } from '../src/components/paper-session'
import type { PaperState } from '../src/lib/types'

const id = '2501.00007v2'
const rev = (n: number) => new Date(Date.UTC(2026, 0, 1, 12, 0, n)).toISOString()
const paper = (n: number, stage: PaperState['stage'] = 'translating'): PaperState => ({
  id, stage, createdAt: rev(0), updatedAt: rev(n), meta: { id: '2501.00007', version: 'v2' },
  segmentTotal: 1024, segmentDone: stage === 'done' ? 1024 : n * 10, compileRounds: 1, warnings: [],
})

test('上一轮的完成事件不能关掉本轮进度流、打断在途查询或冒充重新连线', async t => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'EventSource')
  class Progress {
    static instance: Progress
    closed = false
    onmessage?: (event: { data: string }) => void
    constructor() { Progress.instance = this }
    send(state: PaperState) { this.onmessage?.({ data: JSON.stringify(state) }) }
    close() { this.closed = true }
  }
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: Progress })
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, 'EventSource', saved)
    else Reflect.deleteProperty(globalThis, 'EventSource')
  })
  const request = Promise.withResolvers<Response>()
  const signals: AbortSignal[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    assert.equal(options.method || 'GET', 'GET')
    signals.push(options.signal!)
    return request.promise
  })
  const seen: PaperState[] = []
  const offline: boolean[] = []
  const initial = paper(3)
  const watch = followPaper(id, 'running', next => seen.push(next), down => offline.push(down), () => initial)
  t.after(watch.close)
  const stream = Progress.instance
  const read = watch.refresh()
  stream.send(paper(2, 'done'))
  assert.equal(stream.closed, false)
  assert.equal(signals[0].aborted, false)
  assert.deepEqual(offline, [])
  stream.send(paper(5))
  stream.send(paper(4, 'paused')) // A new event also outranks a render that hasn't committed yet.
  assert.equal(stream.closed, false)
  assert.ok(signals[0].aborted)
  request.resolve(Response.json({ state: paper(3) }))
  await read
  stream.send(paper(6, 'done'))
  assert.equal(stream.closed, true)
  assert.deepEqual(seen, [paper(5), paper(6, 'done')])
  assert.deepEqual(offline, [false, false])
  assert.equal(signals.length, 1)
})

test('切回窗口时区分缺失、损坏、旧库和暂时离线，只接受当前或更新的版本', async t => {
  const displayed = paper(4, 'done')
  const replies = [
    Response.json({ state: paper(2, 'done') }),
    new Response(null, { status: 404 }),
    new Response(null, { status: 409 }),
    new Response(null, { status: 503 }),
    Response.json({ state: paper(5, 'done') }),
  ]
  const methods: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    methods.push(options.method || 'GET')
    return replies.shift()!
  })
  const events: string[] = []
  const seen: PaperState[] = []
  const watch = followPaper(id, 'idle', state => seen.push(state),
    (down, reason) => events.push(down ? reason || 'offline' : 'ok'), () => displayed)
  t.after(watch.close)
  await flush()
  for (let i = 0; i < 4; i++) await watch.refresh()
  assert.deepEqual(events, ['older', 'missing', 'unreadable', 'offline', 'ok'])
  assert.deepEqual(seen, [paper(5, 'done')])
  assert.deepEqual(methods, Array(5).fill('GET'))
})

test('旧状态查询晚于已确认的新版本，不把有效的新译本标为旧库', async t => {
  let displayed = paper(1, 'done')
  const pending = Promise.withResolvers<Response>()
  t.mock.method(globalThis, 'fetch', async () => pending.promise)
  const alerts: boolean[] = []
  const received: PaperState[] = []
  const watch = followPaper(id, 'idle', state => received.push(state), down => alerts.push(down), () => displayed)
  t.after(watch.close)
  displayed = paper(3, 'done')
  pending.resolve(Response.json({ state: paper(2, 'done') }))
  await flush()
  assert.deepEqual(received, [])
  assert.deepEqual(alerts, [])
})

test('提交回复丢失后，提交前的焦点查询不能用旧暂停记录重新开放续译', async t => {
  const paused = paper(4, 'paused')
  const pending = Promise.withResolvers<Response>()
  const requests: AbortSignal[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests.push(init.signal!)
    return requests.length === 1 ? pending.promise : Response.json({ state: paper(5, 'queued') })
  })
  const offline: boolean[] = []
  const seen: PaperState[] = []
  const watch = followPaper(id, 'idle', state => seen.push(state), down => offline.push(down), () => paused)
  t.after(watch.close)
  watch.focus()
  watch.discardRead()
  assert.ok(requests[0].aborted)
  pending.resolve(Response.json({ state: paused }))
  await flush()
  assert.equal(requests.length, 1)
  assert.deepEqual(offline, [])
  assert.deepEqual(seen, [])
  await watch.refresh()
  assert.deepEqual(offline, [false])
  assert.deepEqual(seen, [paper(5, 'queued')])
})
