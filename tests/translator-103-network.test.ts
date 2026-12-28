import assert from 'node:assert/strict'
import test from 'node:test'
import timers from 'node:timers/promises'
import { deepSeekCompletion, TranslationError, type Usage } from '../src/lib/deepseek'
import { translateOne } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

const credential = 'offline-fixture-only'
const payload = 'We present the experiment.'
const messages = [{ role: 'user' as const, content: payload }]
const signal = new AbortController().signal
const usage = { prompt_tokens: 12, completion_tokens: 3 }
const choice = (content: string, finish_reason = 'stop') => ({
  finish_reason, message: { role: 'assistant', content, reasoning_content: payload },
})
const rate = { code: 'rate_limit_error', message: credential + payload }
const safe = (code: string) => (e: unknown) => e instanceof TranslationError && !e.retryable &&
  e.code === code && !e.message.includes(payload) && !e.message.includes(credential)

test('已结束但没有可见译文时保留用量，拒绝自动补发，明确截断仍走原分句策略', async t => {
  let content = '', reason = 'stop', count = 0
  const calls: Usage[] = []
  const submit = deepSeekCompletion(credential, 'offline', value => calls.push(value))
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ id: 'mock-' + ++count, choices: [choice(content, reason)], usage }))
  for (content of ['', '\n \t', '\ufeff', '\u200b\u200e', '\u00ad\u2060', '\u3164', '\u2800', '\u0301']) {
    const row: Segment = { kind: 'para', payload, tokens: [], status: 'pending', attempts: 0,
      id: 1, file: 'test.tex', start: 0, end: payload.length, line: 1 }
    const before = count
    await assert.rejects(translateOne(row, {}, submit, signal), e =>
      safe('EMPTY_RESPONSE')(e) && e instanceof Error && /空译文.*停止自动重发/.test(e.message))
    assert.equal(row.attempts, 1)
    assert.equal(count, before + 1)
    assert.equal(calls.length, count)
    assert.deepEqual(calls.at(-1), { promptTokens: 12, completionTokens: 3 })
  }
  reason = 'length'
  assert.equal(await submit(messages, signal), '')
  reason = 'stop'
  content = '结果正常。'
  assert.equal(await submit(messages, signal), content)
})

test('只检查有限层 error/data 的结果、用量及互相冲突的错误类型，拒绝额外付费风险', async t => {
  const wait = t.mock.method(timers, 'setTimeout', async () => {})
  const data = [
    [429, { error: { ...rate, data: { usage } } }, 'REQUEST_UNCERTAIN'],
    [503, { error: { ...rate, data: { choices: [choice('部分结果')] } } }, 'REQUEST_UNCERTAIN'],
    [200, { error: rate, data: { error: { usage } } }, 'REQUEST_UNCERTAIN'],
    [429, { data: { error: { data: { delta: {} } } } }, 'REQUEST_UNCERTAIN'],
    [503, { error: rate, data: { data: { data: { data: {} } } } }, 'REQUEST_UNCERTAIN'],
    [503, { error: { ...rate, type: 'insufficient_balance' } }, 'DEEPSEEK_402'],
    [200, { error: { ...rate, data: { error: { code: 'invalid_api_key' } } } }, 'DEEPSEEK_401'],
    [429, { data: { error: { type: 'permission_denied' } } }, 'DEEPSEEK_403'],
    [503, { error: { ...rate, data: { code: 504 } } }, 'REQUEST_UNCERTAIN'],
  ] as const
  let index = 0
  const send = t.mock.method(globalThis, 'fetch', async () => Response.json(data[index][1], { status: data[index][0] }))
  const submit = deepSeekCompletion(credential, 'offline', () => assert.fail('异常信封无可信用量'))
  for (; index < data.length; index++) {
    await assert.rejects(submit(messages, signal), safe(data[index][2]))
    assert.equal(send.mock.callCount(), index + 1)
  }
  assert.equal(wait.mock.callCount(), 0)
})

test('明确零用量和空候选的限流可退避恢复，不解析用户内容及任意对象字段', async t => {
  const wait = t.mock.method(timers, 'setTimeout', async () => {})
  const error = { ...rate, data: { choices: [], usage: { total_tokens: '0' }, debug: { usage } } }
  let count = 0
  t.mock.method(globalThis, 'fetch', async () => ++count === 1 ? Response.json({ error }, { status: 429 })
    : Response.json({ choices: [choice('测试通过。')] }))
  assert.equal(await deepSeekCompletion(credential, 'offline')(messages, signal), '测试通过。')
  assert.equal(count, 2)
  assert.equal(wait.mock.callCount(), 1)
})
