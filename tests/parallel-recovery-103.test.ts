import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { TranslationError, deepSeekCompletion } from '../src/lib/deepseek'
import { translateSegments } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

function rows(count: number) {
  return Array.from({ length: count }, (_, i): Segment => {
    const payload = 'We study the performance of model ' + (i + 1) + '.'
    return { id: i + 1, file: 'main.tex', line: i + 1, start: i * 60, end: i * 60 + payload.length,
      kind: 'para', payload, tokens: [], status: 'pending', attempts: 0, origLatex: payload }
  })
}
const result = (id: number, content = '我们研究模型 ' + id + ' 的表现。') =>
  Response.json({ id: 'row-' + id, choices: [{ message: { content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 16, completion_tokens: 9 } })
const client = (usage: number[] = []) => deepSeekCompletion('offline-test-key', 'deepseek-flash', u => usage.push(u.completionTokens))
const balance = (e: unknown) => e instanceof TranslationError && e.code === 'DEEPSEEK_402'

test('某段服务失败后仍保存已发出的合格回复，续译不重发这段及其副本', async t => {
  const list = rows(5)
  list[4] = { ...list[1], id: 5, line: 5 }
  let n = 0
  const usage: number[] = []
  const progress: number[] = []
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    const i = ++n
    if (i === 1) return new Response(null, { status: 402 })
    await delay(45)
    return result(i)
  })
  await assert.rejects(translateSegments(list, {
    concurrency: 2, context: {}, complete: client(usage),
    onProgress: done => { progress.push(done) },
  }), balance)
  assert.equal(n, 2)
  assert.deepEqual(list.map(s => s.status), ['pending','done','pending','pending','done'])
  assert.equal(list[1].zhPayload, '我们研究模型 2 的表现。')
  assert.deepEqual(usage, [9])
  assert.deepEqual(progress, [0, 2])
  fetch.mock.restore()
  const sent: number[] = []
  await translateSegments(list, { concurrency: 2, context: {}, complete: async messages => {
    const number = Number(messages[1].content.match(/model (\d+)\.\s*$/)?.[1])
    sent.push(number)
    return '我们研究模型 ' + number + ' 的表现。'
  } })
  assert.deepEqual(sent, [1, 3, 4])
  assert.ok(list.every(r => r.status === 'done'))
})

test('并发收尾不再启动内容重试、限流重试或新段落，保留原来的停止原因', { timeout: 3500 }, async t => {
  const list = rows(7)
  let calls = 0
  const usage: number[] = []
  t.mock.method(globalThis, 'fetch', async () => {
    const i = ++calls
    if (i === 1) {
      await delay(15)
      return new Response(null, { status: 402 })
    }
    if (i === 2) return new Response(null, { status: 429, headers: { 'Retry-after': '9' } })
    await delay(60)
    if (i === 3) return result(i, '数值错误 999。')
    if (i === 4) return new Response(null, { status: 503 })
    return result(i)
  })
  await assert.rejects(translateSegments(list, { context: {}, concurrency: 5, complete: client(usage) }), balance)
  assert.equal(calls, 5)
  assert.deepEqual(usage,[9,9])
  assert.deepEqual(list.map(r => r.status), ['pending','pending','pending','pending','done','pending','pending'])
})

test('已发出的其他回复停滞时，主动暂停仍会立即生效，不收取迟到结果', { timeout: 2500 }, async t => {
  let calls = 0
  const usage: number[] = []
  const list = rows(4)
  const stop = new AbortController()
  const pause = new TranslationError('PAUSED','用户要求停止')
  t.mock.method(globalThis, 'fetch', async () => {
    const i = ++calls
    if (i === 1) return new Response(null, { status: 402 })
    setTimeout(() => stop.abort(pause), 30)
    await delay(120)
    return result(i)
  })
  const pending = translateSegments(list, { context: {}, concurrency: 2, complete: client(usage), signal: stop.signal })
  await assert.rejects(pending, e => e === pause)
  assert.equal(calls, 2)
  assert.deepEqual(usage, [])
  assert.ok(list.every(s => s.status === 'pending'))
})
