import assert from 'node:assert/strict'
import test from 'node:test'
import timers from 'node:timers/promises'
import { deepSeekCompletion, TranslationError, type Usage } from '../src/lib/deepseek'

const key = 'offline-inconsistent-response'
const messages = [{ role: 'user' as const, content: 'private-fixture' }]
const signal = new AbortController().signal
const choice = { message: { role: 'assistant', content: '有效译文' }, finish_reason: 'stop' }
const error = { type: 'rate_limit_error', message: key + ' private-fixture' }
const rejects = (code: string) => (e: unknown) => e instanceof TranslationError &&
  e.code === code && !e.retryable && !e.message.includes(key) && !e.message.includes(messages[0].content)

test('限流与服务错误夹带格式异常的用量、结果或流式分包，均只发一次', async t => {
  const responses = [
    ...[' 24 ', '03.5', '9999999999999999999999', 0.5, -1, {}].map(total_tokens =>
      Response.json({ error, usage: { total_tokens } }, { status: 429 })),
    Response.json({ error, choices: { 0: choice } }, { status: 500 }),
    Response.json({ error, usage: { prompt_cache_hit_tokens: 17 } }),
    Response.json({ error, usage: { completion_tokens_details: { reasoning_tokens: 8 } } }),
    Response.json({ error: { ...error, usage: { total_tokens: 25 } } }),
    Response.json({ error, data: { choices: [choice] } }, { status: 503 }),
    Response.json([{ error, choices: [choice] }], { status: 429 }),
    new Response('data: {"choices":[{"delta":{"content":"半段"}}]}\n\ndata: [DONE]', { status: 500 }),
    new Response('busy\n{"usage":{"completion_tokens":14}}', { status: 503 }),
  ]
  const delay = t.mock.method(timers, 'setTimeout', async () => {})
  let calls = 0
  const usage: Usage[] = []
  t.mock.method(globalThis, 'fetch', async () => responses[calls++])
  const complete = deepSeekCompletion(key, 'deepseek-flash', entry => usage.push(entry))
  for (let i = 0; i < responses.length; i++) {
    await assert.rejects(complete(messages, signal), rejects('REQUEST_UNCERTAIN'))
    assert.equal(calls, i + 1)
  }
  assert.equal(usage.length, 0)
  assert.equal(delay.mock.callCount(), 0)
})

test('外层状态与内层永久错误冲突时不重发，错误不回显上游内容', async t => {
  const delay = t.mock.method(timers, 'setTimeout', async () => {})
  let requests = 0
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { ...error, code: ++requests === 1
    ? 'invalid_api_key' : 'insufficient_balance' } }, { status: 503 }))
  const complete = deepSeekCompletion(key, 'deepseek-flash')
  await assert.rejects(complete(messages, signal), rejects('DEEPSEEK_401'))
  await assert.rejects(complete(messages, signal), rejects('DEEPSEEK_402'))
  assert.equal(delay.mock.callCount(), 0)
  assert.equal(requests, 2)
})

test('明确零用量的普通限流仍可恢复，成功回复中的整数字符串按整数统计', async t => {
  const delay = t.mock.method(timers, 'setTimeout', async () => {})
  const usage: Usage[] = []
  const responses = [
    Response.json({ error, usage: { total_tokens: '0', completion_tokens_details: { reasoning_tokens: 0 } } }),
    new Response('Too many requests', { status: 429 }),
    Response.json({ choices: [choice], usage: { prompt_tokens: ' 12 ', completion_tokens: '03' } }),
  ]
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => responses[calls++])
  const complete = deepSeekCompletion(key, 'deepseek-flash', item => usage.push(item))
  assert.equal(await complete(messages, signal), '有效译文')
  assert.deepEqual(usage, [{ promptTokens: 12, completionTokens: 3 }])
  assert.equal(delay.mock.callCount(), 2)
  assert.equal(calls, 3)
})

test('长文第 514 次返回开头用过的请求 ID，不把旧译文写到新段落', async t => {
  let calls = 0, usage = 0
  t.mock.method(globalThis, 'fetch', async () => {
    const index = ++calls
    return Response.json({ id: 'request-' + (index === 514 ? 1 : index), choices: [choice] })
  })
  const complete = deepSeekCompletion(key, 'deepseek-flash', () => usage++)
  for (let i = 0; i < 513; i++) assert.equal(await complete(messages, signal), '有效译文')
  await assert.rejects(complete(messages, signal), rejects('DUPLICATE_RESPONSE'))
  assert.equal(calls, 514)
  assert.equal(usage, 513)
})

test('HTTP 状态与根部错误码或嵌套账户错误冲突时不自动重发', async t => {
  const errors = [
    [{ code: 402, message: key }, 503, 'DEEPSEEK_402'],
    [{ type: 'permission_denied', message: key }, 429, 'DEEPSEEK_403'],
    [{ code: 504, message: key }, 500, 'REQUEST_UNCERTAIN'],
    [{ data: { error: { code: 'authentication_error', message: key } } }, 200, 'DEEPSEEK_401'],
    [{ code: 'invalid_api_key', choices: [choice] }, 200, 'REQUEST_UNCERTAIN'],
    [{ data: { error: { code: 402 } }, choices: [choice] }, 200, 'REQUEST_UNCERTAIN'],
  ] as const
  const delay = t.mock.method(timers, 'setTimeout', async () => {})
  let calls = 0, usage = 0
  const complete = deepSeekCompletion(key, 'deepseek-flash', () => usage++)
  t.mock.method(globalThis, 'fetch', async () => {
    const [body, status] = errors[calls++]
    return Response.json(body, { status })
  })
  for (const [i, [, , code]] of errors.entries()) {
    await assert.rejects(complete(messages, signal), rejects(code))
    assert.equal(calls, i + 1)
  }
  assert.equal(usage, 0)
  assert.equal(delay.mock.callCount(), 0)
})

test('同一回复出现重复字段时不能覆盖已有计费记录或译文', async t => {
  const valid = JSON.stringify([choice])
  const cases = [
    ['{"choices":' + valid + ',"choices":[],"error":{"code":429}}', 503, 'REQUEST_UNCERTAIN'],
    ['{"usage":{"total_tokens":5,"total_tokens":0},"error":{"code":429}}', 200, 'RESPONSE'],
    ['{"id":"A","\\u0069d":"B","choices":' + valid + '}', 200, 'RESPONSE'],
    ['{"choices":[{"message":{"content":"译文一","content":"译文二"},"finish_reason":"stop"}]}', 200, 'RESPONSE'],
  ] as const
  const delay = t.mock.method(timers, 'setTimeout', async () => {})
  let calls = 0, usage = 0
  t.mock.method(globalThis, 'fetch', async () => {
    const [text, status] = cases[calls++]
    return new Response(text, { status })
  })
  const complete = deepSeekCompletion(key, 'deepseek-flash', () => usage++)
  for (const [i, [, , code]] of cases.entries()) {
    await assert.rejects(complete(messages, signal), rejects(code))
    assert.equal(calls, i + 1)
  }
  assert.equal(usage, 0)
  assert.equal(delay.mock.callCount(), 0)
})

test('译文内引用 JSON、网址、冒号和反斜杠时正常解析，用量里的同名子字段分开统计', async t => {
  const content = '正文给出 {"n":2,"path":"C:\\\\work"} 示例。链接 https://example.org/ 仍保留。'
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ ...choice, message: { ...choice.message, content } }],
    usage: { prompt_tokens: 1, completion_tokens: 2, data: [{ n: 2 }, { n: 2 }] },
  }))
  const usage: Usage[] = []
  assert.equal(await deepSeekCompletion(key, 'deepseek-flash', u => usage.push(u))(messages, signal), content)
  assert.deepEqual(usage, [{ promptTokens: 1, completionTokens: 2 }])
})
