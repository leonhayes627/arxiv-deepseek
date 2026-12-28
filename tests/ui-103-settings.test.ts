import assert from 'node:assert/strict'
import test from 'node:test'
import { latestRequest } from '../src/components/paper-session'
import { readPublicSettings, resolveSubmissionError, settingsHeaders } from '../src/components/TranslationSettings'
import type { PublicSettings } from '../src/lib/types'

const revised: PublicSettings = { provider: 'deepseek', revision: 'v2', model: 'deepseek-v4-pro',
  concurrency: 4, keySource: 'memory', canRemember: false }
const missing: PublicSettings = { ...revised, keySource: null, revision: '0' }
const stale = '翻译设置已更改，本次未发送翻译请求。请刷新页面，确认当前模型和账户后再提交。'

test('密钥为空也保留缓存错误和提交未确认的提示，不擅自打开设置', async () => {
  const signal = new AbortController().signal
  const refresh = async () => assert.fail('unexpected settings request')
  const open = () => assert.fail('unexpected settings dialog')
  for (const message of ['缓存无法读取。', '未能确认任务是否提交。请先在翻译记录中核对，程序没有自动重试。']) {
    assert.equal(await resolveSubmissionError(message, signal, refresh, open), message)
  }
  assert.equal(settingsHeaders(missing)['X-Arxiv-Settings-Revision'], '')
})

test('检测到旧设置只读核对一次，切换账户或模型后须重新明确提交', async t => {
  const reads = latestRequest(), signal = new AbortController().signal
  const revisions: string[] = []
  let dialogs = 0, latest = revised
  const network = t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.equal(url, '/api/settings')
    assert.equal(init?.method ?? 'GET', 'GET')
    assert.equal(init?.cache, 'no-store')
    return Response.json(latest)
  })
  const refresh = () => readPublicSettings(reads, settings => revisions.push(settings.revision!))
  const open = () => { dialogs++ }
  assert.match(await resolveSubmissionError(stale, signal, refresh, open), /确认当前模型和账户/)
  assert.deepEqual(revisions, ['v2'])
  assert.equal(dialogs, 0)
  assert.equal(network.mock.callCount(), 1)
  latest = missing
  assert.equal(await resolveSubmissionError(stale, signal, refresh, open), '')
  assert.equal(dialogs, 1)
  assert.deepEqual(revisions, ['v2', '0'])
  assert.equal(network.mock.callCount(), 2)
})

test('切换页面、离线和不完整的设置响应不会误打开密钥框或覆盖已知设置', async t => {
  const signal = new AbortController()
  const reads = latestRequest()
  const open = () => assert.fail('unexpected settings dialog')
  const updates: PublicSettings[] = []
  const refresh = () => readPublicSettings(reads, settings => updates.push(settings))
  let reply: unknown
  t.mock.method(globalThis, 'fetch', async () => {
    if (!reply) throw new Error('offline')
    return Response.json(reply)
  })
  for (reply of [undefined, {}, { ...revised, keySource: undefined }, { ...missing, revision: '' }]) {
    assert.equal(await resolveSubmissionError(stale, signal.signal, refresh, open), stale)
  }
  assert.deepEqual(updates, [])
  const late = resolveSubmissionError(stale, signal.signal, async () => missing, open)
  signal.abort()
  assert.equal(await late, stale)
})

test('后一次焦点刷新优先于迟到的设置响应，忽略已被替代的密钥状态', async t => {
  let release!: (response: Response) => void
  const old = new Promise<Response>(resolve => { release = resolve })
  let count = 0
  t.mock.method(globalThis, 'fetch', async () => ++count === 1 ? old : Response.json(revised))
  const requests = latestRequest(), updates: PublicSettings[] = []
  const refresh = () => readPublicSettings(requests, settings => updates.push(settings))
  const pending = refresh()
  assert.deepEqual(await refresh(), revised)
  release(Response.json(missing))
  assert.equal(await pending, undefined)
  assert.deepEqual(updates, [revised])
})
