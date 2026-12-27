import assert from 'node:assert/strict'
import { test } from 'node:test'
import timers from 'node:timers/promises'
import { deepSeekCompletion, testDeepSeek, TranslationError, type Messages, type Usage } from '../src/lib/deepseek'
import { translateSegments } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

const key = 'offline-reliability-fixture'
const model = 'deepseek-flash'
const messages: Messages = [{ role: 'user', content: 'We compare the results.' }]
const signal = new AbortController().signal
const choice = { finish_reason: 'stop', message: { role: 'assistant', content: '我们比较这些结果。' } }
const safeError = (code: string) => (error: unknown) =>
  error instanceof TranslationError && error.code === code && !error.retryable &&
  !error.message.includes(key) && !error.message.includes(messages[0].content)

test('HTTP 错误中有生成结果或用量时，停止重发且不把可疑用量当成有效记录', async t => {
  const replies = [
    Response.json({ choices: [choice] }, { status: 503 }),
    Response.json({ error: { message: key }, usage: { prompt_tokens: 5 } }, { status: 429 }),
    Response.json({ usage: { completion_tokens: '8' } }, { status: 500 }),
    new Response(JSON.stringify({ usage: { total_tokens: 8 } }), { status: 408 }),
  ]
  const delay = t.mock.method(timers, 'setTimeout', async () => {})
  let calls = 0, recorded = 0
  t.mock.method(globalThis, 'fetch', async () => replies[calls++])
  const complete = deepSeekCompletion(key, model, () => recorded++)
  for (let i = 0; i < replies.length; i++) {
    await assert.rejects(complete(messages, signal), safeError('REQUEST_UNCERTAIN'))
    assert.equal(calls, i + 1)
  }
  assert.equal(recorded, 0)
  assert.equal(delay.mock.callCount(), 0)
})

test('明确短期限流和服务繁忙仍只按原预算重试，永久错误立即返回', async t => {
  const replies = [
    Response.json({ error: { message: key }, choices: [], usage: { total_tokens: 0 } }, { status: 429 }),
    new Response('Service unavailable', { status: 503 }),
    Response.json({ choices: [choice] }),
    Response.json({ error: { message: key } }, { status: 402 }),
  ]
  const delay = t.mock.method(timers, 'setTimeout', async () => {})
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => replies[calls++])
  const complete = deepSeekCompletion(key, model)
  assert.equal(await complete(messages, signal), choice.message.content)
  assert.equal(delay.mock.callCount(), 2)
  await assert.rejects(complete(messages, signal), safeError('DEEPSEEK_402'))
  assert.equal(calls, replies.length)
})

test('检查错误响应时遇到断流、停滞或用户暂停会及时退出，暂停原因原样返回', { timeout: 5000 }, async t => {
  const pause = new AbortController()
  const reason = new Error('主动暂停')
  let calls = 0, cancelled = 0
  const delay = t.mock.method(timers, 'setTimeout', async () => {})
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const timer = new AbortController()
    if (ms === 3000) setImmediate(() => timer.abort())
    return timer.signal
  })
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) return new Response('{"usage":{"total_tokens":', { status: 500 })
    if (calls === 3) setImmediate(() => pause.abort(reason))
    return new Response(new ReadableStream({
      cancel() { cancelled++; return new Promise<void>(() => {}) },
    }), { status: 503 })
  })
  const complete = deepSeekCompletion(key, model)
  await assert.rejects(complete(messages, signal), safeError('REQUEST_UNCERTAIN'))
  await assert.rejects(complete(messages, signal), safeError('REQUEST_UNCERTAIN'))
  await assert.rejects(complete(messages, pause.signal), e => e === reason)
  assert.equal(calls, 3)
  assert.equal(cancelled, 2)
  assert.equal(delay.mock.callCount(), 0)
})

test('内容过滤有独立错误，保留已确认用量，长度截断仍留给上层按句校验', async t => {
  const usage: Usage[] = []
  const reasons = ['content_filter', 'length']
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ finish_reason: reasons[calls++], message: { role: 'assistant', content: key } }],
    usage: { prompt_tokens: 8, completion_tokens: 3 },
  }))
  const complete = deepSeekCompletion(key, model, entry => usage.push(entry))
  await assert.rejects(complete(messages, signal), safeError('CONTENT_FILTER'))
  assert.equal(calls, 1)
  assert.equal(await complete(messages, signal), '')
  assert.equal(calls, 2)
  assert.deepEqual(usage, Array(2).fill({ promptTokens: 8, completionTokens: 3 }))
})

test('真实分段流程在收到过滤标志后只保留该段原文，后续段落继续翻译', async t => {
  const rows: Segment[] = ['We describe the experimental setup.', messages[0].content].map((payload, id) => ({
    id, kind: 'para', file: 'paper.tex', line: id + 1, start: 100 * id, end: 100 * id + payload.length,
    payload, origLatex: payload, enText: payload, tokens: [], attempts: 0, status: 'pending',
  }))
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [
    ++calls === 1 ? { finish_reason: 'content_filter', message: { content: null } } : choice,
  ] }))
  await translateSegments(rows, { context: {}, complete: deepSeekCompletion(key, model), concurrency: 1 })
  assert.equal(calls, 2)
  assert.deepEqual(rows.map(s => s.attempts), [1, 1])
  assert.deepEqual(rows.map(s => s.status), ['fallback', 'done'])
  assert.equal(rows[0].zhLatex, rows[0].origLatex)
  assert.equal(rows[1].zhPayload, choice.message.content)
})

test('模型查询收到 HTML、损坏的 JSON 或非法结构时提示连接异常，不误报计费或无模型', async t => {
  const replies = [
    new Response('<html>' + key + '</html>'),
    new Response('{"data":'),
    Response.json({ data: null }),
    Response.json({ data: [null, {}] }),
    Response.json({ error: { message: key } }),
    Response.json({ data: [{ id: 'another-model' }] }),
  ]
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => replies[calls++])
  for (let i = 0; i < replies.length - 1; i++) {
    await assert.rejects(testDeepSeek(key, model, signal), e =>
      safeError('MODEL_RESPONSE')(e) && e instanceof TranslationError &&
      /模型列表/.test(e.message) && !/计费|用量|没有所选模型/.test(e.message))
  }
  await assert.rejects(testDeepSeek(key, model, signal), safeError('MODEL'))
  assert.equal(calls, replies.length)
})
