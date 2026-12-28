import assert from 'node:assert/strict'
import test from 'node:test'
import { localErrorText, readRetryPlan } from '../src/components/paper-session'
import { settingsSession } from '../src/components/TranslationSettings'
import type { PublicSettings, RetryPlan } from '../src/lib/types'

test('本机接口的错误对象和空文本不交给 React 渲染，正常中文提示原样保留', () => {
  const fallback = '操作失败。'
  for (const value of [undefined, null, '', ' \t', {}, ['错误'], 409, { reason: '详情' }]) {
    assert.equal(localErrorText(value, fallback), fallback)
  }
  const message = '请先在翻译设置中填写 DeepSeek API Key。'
  assert.equal(localErrorText(message, fallback), message)
})

test('补译计划核对版本、重编标志和剩余段数，兼容省略附加统计的旧版', () => {
  const updatedAt = '2026-01-02T03:04:05.000Z'
  const compact = { updatedAt, refresh: false, remaining: 2 }
  const plan = { ...compact, added: 0, localized: 0, preserved: 0 }
  assert.deepEqual(readRetryPlan(compact, updatedAt, 2), plan)
  const repair = { ...plan, refresh: true, remaining: 4, added: 3, preserved: 1 }
  assert.deepEqual(readRetryPlan(repair, updatedAt, 2), repair)
  for (const invalid of [null, {}, { ...plan, updatedAt: 'old' }, { ...plan, refresh: 'false' },
    { ...plan, remaining: undefined }, { ...plan, remaining: 3 }, { ...plan, preserved: 1 },
    { ...repair, added: -1 }, { ...repair, localized: null }, { ...repair, remaining: 1.1 },
    { ...repair, remaining: {} }, { ...repair, preserved: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.equal(readRetryPlan(invalid as Partial<RetryPlan> | null, updatedAt, 2), undefined)
  }
})

test('设置返回异常错误对象时使用本地提示，不重复提交或改动当前设置', async t => {
  const settings: PublicSettings = { provider: 'deepseek', model: 'deepseek-flash', concurrency: 2,
    keySource: null, canRemember: false, revision: 'fixture' }
  const session = settingsSession(settings, () => assert.fail('不应接受异常答复'))
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    calls.push(options.method + ' ' + url)
    return Response.json({ error: { reason: 'invalid payload' } }, { status: 400 })
  })
  await assert.rejects(session.post({ action: 'glossary', revision: settings.revision, glossary: '' },
    new AbortController().signal), /操作失败，请检查设置/)
  assert.deepEqual(calls, ['POST /api/settings'])
})
