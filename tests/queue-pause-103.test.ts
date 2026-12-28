import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import test, { type TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { POST } from '../src/app/api/papers/[id]/route'
import { getExportSegments, paperAction } from '../src/lib/pipeline'
import { segmentsPath, statePath } from '../src/lib/paths'
import { translateSegments } from '../src/lib/translate'
import type { PaperState, Segment, Stage } from '../src/lib/types'

const id = '2501.11116'
const other = '2501.11115'
const origin = 'http://127.0.0.1:4000'
const updatedAt = '2026-01-01T12:00:00.000Z'
type Job = { state: PaperState; controller: AbortController; finishing?: boolean }
const { jobs } = (globalThis as typeof globalThis & { __ARXIV_TASKS__: { jobs: Map<string, Job> } }).__ARXIV_TASKS__

function fixture(stage: Stage): Job {
  const state: PaperState = { id, meta: { id }, stage, createdAt: updatedAt, updatedAt, warnings: [],
    segmentTotal: 6, segmentDone: 0, compileRounds: 0 }
  const job = { state, controller: new AbortController() }
  jobs.set(id, job)
  return job
}

function post(query: string, site = origin) {
  return POST(new Request(origin + '/api/papers/' + id + '?' + query, {
    method: 'POST', headers: { origin: site, 'sec-fetch-site': 'same-origin' },
  }), { params: Promise.resolve({ id }) })
}

// Simulate a file that is slow to read. No real cache or service is involved.
async function heldExport(t: TestContext) {
  const entered = Promise.withResolvers<void>()
  const unblock = Promise.withResolvers<void>()
  t.mock.method(fs, 'stat', async (file: string) => {
    assert.equal(file, statePath(other))
    return { dev: 1n, ino: 2n, birthtimeNs: 3n }
  })
  t.mock.method(fs, 'readFile', async (file: string) => {
    if (file === statePath(other)) return '{}'
    assert.equal(file, segmentsPath(other))
    entered.resolve()
    await unblock.promise
    return '[]'
  })
  const reading = getExportSegments(other)
  t.after(async () => { unblock.resolve(); await reading })
  await entered.promise
  return async () => { unblock.resolve(); await reading }
}

for (const concurrency of [1, 3]) {
  test('另一篇导出卡住时暂停立即阻止后续请求，并发数 ' + concurrency, async t => {
    const { controller } = fixture('translating')
    t.after(() => { jobs.delete(id) })
    const rows: Segment[] = ['We present the experiment.', 'The results are consistent.', 'The conclusion is clear.',
      'This is a sample.', 'We report the main changes.', 'Our observations are reproducible.']
      .map((payload, i) => ({ id: i, file: 'main.tex', line: i + 1, kind: 'para', payload, origLatex: payload,
        enText: payload, status: 'pending', tokens: [], attempts: 0, start: i * 100, end: i * 100 + payload.length }))
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let calls = 0
    const worker = translateSegments(rows, { context: {}, concurrency, signal: controller.signal, complete: async () => {
      if (++calls === concurrency) started.resolve()
      await release.promise
      return '我们介绍实验结果。'
    } }).then(() => 'finished', error => error.code)
    await started.promise
    const finishExport = await heldExport(t)
    // A progress event may already have updated the running job's timestamp.
    const pause = post('action=pause&updatedAt=2026-01-01T11:59:59.000Z')
    await nextTurn()
    const stopped = controller.signal.aborted
    release.resolve()
    const outcome = await worker
    await finishExport()
    assert.equal((await pause).status, 200)
    assert.equal(stopped, true)
    assert.equal(calls, concurrency)
    assert.equal(outcome, 'PAUSED')
  })
}

test('暂停只针对收到请求时正在翻译的任务，不延迟到下一次启动', async t => {
  const waiting = fixture('queued')
  t.after(() => { jobs.delete(id) })
  const finishExport = await heldExport(t)
  const pause = post('action=pause')
  await nextTurn()
  const later = fixture('translating')
  await finishExport()
  assert.equal((await pause).status, 409)
  assert.equal(waiting.controller.signal.aborted, false)
  assert.equal(later.controller.signal.aborted, false)
})

test('跨站暂停和缺少版本的收费操作被拒绝，重复暂停不重置原因，收尾中不再中断', async t => {
  const job = fixture('translating')
  t.after(() => { jobs.delete(id) })
  assert.equal((await post('action=pause', 'https://other.invalid')).status, 403)
  assert.equal((await post('action=resume')).status, 409)
  assert.equal((await post('action=reset')).status, 409)
  assert.equal(job.controller.signal.aborted, false)
  await paperAction(id, 'pause', 'stale')
  const reason = job.controller.signal.reason
  assert.equal(reason.code, 'PAUSED')
  await paperAction(id, 'pause')
  assert.equal(job.controller.signal.reason, reason)
  const finishing = fixture('translating')
  finishing.finishing = true
  assert.equal((await post('action=pause')).status, 409)
  assert.equal(finishing.controller.signal.aborted, false)
  for (const stage of ['segmenting', 'assembling', 'done', 'paused'] as const) {
    const inactive = fixture(stage)
    assert.equal((await post('action=pause')).status, 409)
    assert.equal(inactive.controller.signal.aborted, false)
  }
  jobs.delete(id)
  assert.equal((await post('action=pause')).status, 409)
})
