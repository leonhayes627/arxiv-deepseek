import { test } from 'node:test'
import assert from 'node:assert/strict'
import timers from 'node:timers/promises'
import { deepSeekCompletion, testDeepSeek, TranslationError, type Messages, type Usage } from '../src/lib/deepseek'

const key = 'offline-transport-test-only'
const model = 'deepseek-flash'
const messages: Messages = [{ role: 'user', content: 'We compare the results.' }]
const signal = new AbortController().signal
const choice = { index: 0, message: { role: 'assistant', content: '中文结果。' }, finish_reason: 'stop' }
const result = { id: 'offline-id', choices: [choice], usage: { prompt_tokens: 8, completion_tokens: 4 } }
const hasCode = (code: string) => (e: unknown) =>
  e instanceof TranslationError && e.code === code && !e.message.includes(key)

test('按字节分包的 UTF-8 和保活空行能正确解码，只记录有效用量', async t => {
  const bytes = new TextEncoder().encode('\n\n ' + JSON.stringify(result) + '\r\n')
  let cursor = 0
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    async pull(controller) {
      await new Promise<void>(resolve => setImmediate(resolve))
      if (cursor === bytes.length) controller.close()
      else controller.enqueue(bytes.slice(cursor, ++cursor))
    },
  })))
  const usage: Usage[] = []
  assert.equal(await deepSeekCompletion(key, model, u => usage.push(u))(messages, signal), '中文结果。')
  assert.deepEqual(usage, [{ promptTokens: 8, completionTokens: 4 }])
})

test('成功状态下断流、拼接 JSON、非法 UTF-8 或响应超限不自动重发', { timeout: 5000 }, async t => {
  let cancelled = false
  const responses = [
    new Response('{"choices":[{"message":'),
    new Response(JSON.stringify(result).repeat(2)),
    new Response(new ReadableStream({ start(c) { c.error(new Error(key)) } })),
    new Response(new Uint8Array([0xc3, 0x28])),
    new Response(new ReadableStream({
      start(c) { c.enqueue(new Uint8Array(4 * 1024 * 1024 + 1)) },
      cancel() { cancelled = true },
    })),
  ]
  let attempts = 0, billed = 0
  t.mock.method(globalThis, 'fetch', async () => responses[attempts++])
  const complete = deepSeekCompletion(key, model, () => billed++)
  for (let i = 0; i < responses.length; i++) {
    await assert.rejects(complete(messages, signal), hasCode('RESPONSE'))
    assert.equal(attempts, i + 1)
  }
  assert.equal(billed, 0)
  assert.equal(cancelled, true)
})

test('缺少完成标志、错误角色和重复候选不可写入译文或重复计数', async t => {
  const replies = [
    {}, { choices: [] }, { choices: [choice, choice] },
    { choices: [{ message: choice.message }] },
    { choices: [{ ...choice, finish_reason: null }] },
    { choices: [{ ...choice, finish_reason: 'unknown' }] },
    { choices: [{ ...choice, index: 1 }] },
    { choices: [{ ...choice, message: { role: 'user', content: '不应显示' } }] },
  ]
  let calls = 0, charged = 0
  t.mock.method(globalThis, 'fetch', async () => Response.json(replies[calls++]))
  const complete = deepSeekCompletion(key, model, () => charged++)
  for (let i = 0; i < replies.length; i++) {
    await assert.rejects(complete(messages, signal), hasCode('RESPONSE'))
    assert.equal(calls, i + 1)
  }
  assert.equal(charged, 0)
})

test('同一请求 ID 不重复写入，新客户端独立，统计回调失败不引起再次付费请求', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json(result))
  let billed = 0
  const complete = deepSeekCompletion(key, model, () => billed++)
  assert.equal(await complete(messages, signal), '中文结果。')
  await assert.rejects(complete([{ role: 'user', content: 'Another request.' }], signal), hasCode('DUPLICATE_RESPONSE'))
  assert.equal(billed, 1)
  assert.equal(await deepSeekCompletion(key, model)(messages, signal), '中文结果。')
  const broken = deepSeekCompletion(key, model, () => { throw new TranslationError('LOCAL', '本地统计失败', true) })
  await assert.rejects(broken(messages, signal), hasCode('LOCAL'))
  assert.equal(mock.mock.callCount(), 4)
})

test('截断和过滤只上报有效整数用量，不返回残缺正文或推理内容', async t => {
  const usage: Usage[] = []
  let i = 0
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    id: 'reply-' + i,
    choices: [{ ...choice, finish_reason: ['length', 'content_filter'][i++], reasoning_content: key }],
    usage: { prompt_tokens: i === 1 ? '12' : -1, completion_tokens: i === 1 ? 'Infinity' : 3.5 },
  }))
  const complete = deepSeekCompletion(key, model, u => usage.push(u))
  assert.equal(await complete(messages, signal), '')
  await assert.rejects(complete(messages, signal), hasCode('CONTENT_FILTER'))
  assert.deepEqual(usage, [{ promptTokens: 12, completionTokens: 0 }, { promptTokens: 0, completionTokens: 0 }])
})

test('鉴权和余额错误立即停止，忽略上游敏感正文和永不结束的取消响应', { timeout: 5000 }, async t => {
  const responses = [
    new Response(new ReadableStream({ cancel: () => new Promise<void>(() => {}) }), { status: 401 }),
    Response.json({ error: { message: key } }, { status: 402 }),
    Response.json({ error: { code: '402', message: key } }),
    Response.json({ error: { type: 'insufficient_balance', message: key } }),
    Response.json({ error: { type: 'invalid_api_key', message: key } }),
    Response.json({ error: { type: 'unrecognized', message: key } }),
  ]
  let calls = 0, billed = 0
  t.mock.method(globalThis, 'fetch', async () => responses[calls++])
  const complete = deepSeekCompletion(key, model, () => billed++)
  for (const code of ['DEEPSEEK_401', 'DEEPSEEK_402', 'DEEPSEEK_402', 'DEEPSEEK_402', 'DEEPSEEK_401', 'RESPONSE']) {
    await assert.rejects(complete(messages, signal), hasCode(code))
  }
  assert.equal(calls, responses.length)
  assert.equal(billed, 0)
})

test('连接失败和短期限流按指定间隔退避，持续失败不超过三次，长时间限流立即返回', async t => {
  const now = Date.UTC(2026, 1, 1)
  t.mock.method(Date, 'now', () => now)
  t.mock.method(Math, 'random', () => 0.5)
  const waits: number[] = []
  t.mock.method(timers, 'setTimeout', async (ms: number) => { waits.push(ms) })
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls++
    if (calls === 1) throw new TypeError(key, { cause: { code: 'ENOTFOUND' } })
    if (calls === 2) return new Response(null, { status: 429, headers: { 'Retry-After': '3' } })
    if (calls === 3) return Response.json(result)
    if (calls <= 6) return new Response(null, { status: 503 })
    return new Response(null, { status: 429, headers: { 'Retry-After': new Date(now + 45_000).toUTCString() } })
  })
  assert.equal(await deepSeekCompletion(key, model)(messages, signal), '中文结果。')
  assert.deepEqual(waits, [1000, 3000])
  await assert.rejects(deepSeekCompletion(key, model)(messages, signal), hasCode('DEEPSEEK_503'))
  assert.deepEqual(waits, [1000, 3000, 1000, 1800])
  await assert.rejects(deepSeekCompletion(key, model)(messages, signal), e =>
    e instanceof TranslationError && e.code === 'DEEPSEEK_429' && e.retryAfterMs === 45_000)
  assert.equal(calls, 7)
})

test('响应头到达前断开时不盲目重复提交，DNS 和拒绝连接仍可重试', async t => {
  const waits: number[] = []
  t.mock.method(timers, 'setTimeout', async (ms: number) => { waits.push(ms) })
  let calls = 0, usage = 0, failure: unknown
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls++
    assert.equal(url, 'https://api.deepseek.com/chat/completions')
    assert.equal(init.redirect, 'error')
    assert.equal(init.method, 'POST')
    if (failure) throw failure
    return Response.json(result)
  })
  const complete = deepSeekCompletion(key, model, () => usage++)
  for (const code of ['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE', undefined]) {
    const before = calls
    failure = new TypeError(key, { cause: { code, socket: { bytesWritten: 4096 }, message: key } })
    await assert.rejects(complete(messages, signal), error => hasCode('REQUEST_UNCERTAIN')(error) &&
      error instanceof TranslationError && !error.retryable && /核对用量/.test(error.message))
    assert.equal(calls, before + 1)
  }
  assert.equal(usage, 0)
  assert.deepEqual(waits, [])
  for (const code of ['ECONNREFUSED', 'EAI_AGAIN']) {
    const before = calls
    failure = new TypeError(key, { cause: { code } })
    await assert.rejects(complete(messages, signal), hasCode('NETWORK'))
    assert.equal(calls, before + 3)
  }
  assert.equal(waits.length, 4)
  failure = undefined
  assert.equal(await complete(messages, signal), '中文结果。')
  assert.equal(usage, 1)
})

test('同篇并发工作共享短期限流，退避时取消保留原暂停原因', { timeout: 5000 }, async t => {
  const mock = t.mock.method(globalThis, 'fetch', async () =>
    new Response(null, { status: 429, headers: { 'Retry-After': '15' } }))
  const controller = new AbortController()
  const pause = new Error('模拟暂停')
  const complete = deepSeekCompletion(key, model)
  const first = complete(messages, controller.signal)
  await new Promise<void>(resolve => setImmediate(resolve))
  const second = complete(messages, controller.signal)
  await new Promise<void>(resolve => setImmediate(resolve))
  controller.abort(pause)
  const answers = await Promise.allSettled([first, second])
  assert.equal(mock.mock.callCount(), 1)
  assert.ok(answers.every(x => x.status === 'rejected' && x.reason === pause))
})

test('超时可以打断停滞的连接或响应体，无自动重发，模型查询与翻译分别限时', { timeout: 5000 }, async t => {
  const limits: number[] = []
  let timeout = new AbortController(), calls = 0, cancelled = 0
  t.mock.method(AbortSignal, 'timeout', (ms: number) => { limits.push(ms); return timeout.signal })
  t.mock.method(globalThis, 'fetch', async () => {
    calls++
    setImmediate(() => timeout.abort(new Error('模拟超时')))
    if (calls !== 2) return new Promise<Response>(() => {})
    return new Response(new ReadableStream({ cancel() { cancelled++ } }))
  })
  const complete = deepSeekCompletion(key, model)
  await assert.rejects(complete(messages, signal), hasCode('TIMEOUT'))
  timeout = new AbortController()
  await assert.rejects(complete(messages, signal), hasCode('TIMEOUT'))
  timeout = new AbortController()
  await assert.rejects(testDeepSeek(key, model, signal), hasCode('TIMEOUT'))
  assert.deepEqual(limits, [90_000, 90_000, 12_000])
  assert.equal(calls, 3)
  assert.equal(cancelled, 1)
})

test('底层请求超时或套接字超时不当成普通断网重复发送', async t => {
  const errors = [
    new DOMException(key, 'TimeoutError'),
    new TypeError(key, { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } }),
    new TypeError(key, { cause: { code: 'ETIMEDOUT' } }),
  ]
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => { throw errors[calls++] })
  const complete = deepSeekCompletion(key, model)
  for (let i = 0; i < errors.length; i++) {
    await assert.rejects(complete(messages, signal), hasCode('TIMEOUT'))
    assert.equal(calls, i + 1)
  }
})

test('暂停前置、迟到响应、中途断流和同步异常都不能越过取消或记录用量', { timeout: 5000 }, async t => {
  const reason = new Error('主动暂停')
  let calls = 0, billed = 0, cancelled = 0
  let controller = new AbortController()
  t.mock.method(globalThis, 'fetch', () => {
    if (++calls === 1) {
      controller.abort(reason)
      return Promise.resolve(Response.json(result))
    }
    if (calls === 2) {
      setImmediate(() => controller.abort(reason))
      return Promise.resolve(new Response(new ReadableStream({ cancel() { cancelled++ } })))
    }
    controller.abort(reason)
    throw new Error('同时发生的底层异常')
  })
  await assert.rejects(testDeepSeek(key, model, AbortSignal.abort(reason)), e => e === reason)
  assert.equal(calls, 0)
  const complete = deepSeekCompletion(key, model, () => billed++)
  for (let i = 1; i <= 3; i++) {
    controller = new AbortController()
    await assert.rejects(complete(messages, controller.signal), e => e === reason)
    assert.equal(calls, i)
  }
  assert.equal(cancelled, 1)
  assert.equal(billed, 0)
})
