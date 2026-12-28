import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { acceptPaper, followPaper } from '../src/components/paper-session'
import type { PaperState } from '../src/lib/types'

const stamp = '2026-01-02T03:04:05.000Z'
const sample: PaperState = { id: '2501.01234', meta: { id: '2501.01234' }, createdAt: stamp, updatedAt: stamp,
  stage: 'done', pdfPath: 'paper.pdf', segmentTotal: 1600, segmentDone: 1600, compileRounds: 1, warnings: [] }

test('重启后的暂停状态不被同一时间、不同 UTC 表示的旧进度覆盖', () => {
  const paused: PaperState = { ...sample, stage: 'paused' }
  const old: PaperState = { ...sample, stage: 'translating', updatedAt: '2026-01-02T11:04:05+08:00' }
  assert.equal(acceptPaper(paused, old), paused)
  assert.equal(acceptPaper(paused, { ...old, updatedAt: '2026-01-02T03:04:05Z' }), paused)
  const resumed = { ...old, updatedAt: '2026-01-02T03:04:05.001Z' }
  assert.equal(acceptPaper(paused, resumed), resumed)
})

for (const activity of ['idle', 'external'] as const) {
  test(activity === 'idle'
    ? '旧 PDF 保留一分钟检查时间，服务一直无响应时解除占用并允许手动刷新'
    : '其他窗口的状态读取一直无响应时恢复轮询，迟到的响应不会撤销新状态', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 })
    const stalled = Promise.withResolvers<Response>()
    const signals: AbortSignal[] = []
    const methods: string[] = []
    const seen: PaperState[] = []
    const offline: boolean[] = []
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      signals.push(init.signal!)
      methods.push(init.method || 'GET')
      return signals.length === 1 ? stalled.promise : Response.json({ state: sample })
    })
    const monitor = followPaper(sample.id, activity, current => seen.push(current), down => offline.push(down))
    t.after(monitor.close)
    if (activity === 'idle') {
      t.mock.timers.tick(60000)
      assert.deepEqual(offline, [])
      assert.equal(signals[0].aborted, false)
      t.mock.timers.tick(30000)
      assert.deepEqual(offline, [true])
      await monitor.refresh()
    } else {
      t.mock.timers.tick(15000)
      assert.deepEqual(offline, [true])
      t.mock.timers.tick(3000)
    }
    await flush()
    assert.ok(signals[0].aborted)
    assert.deepEqual(methods, ['GET', 'GET'])
    assert.deepEqual(seen, [sample])
    stalled.resolve(Response.json({ state: { ...sample, stage: 'paused' } }))
    await flush()
    assert.deepEqual(seen, [sample])
    assert.deepEqual(offline, [true, false])
  })
}
