import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { confirmedAction, PaperReplyError, postPaper, requestPaper, uncertainAction } from '../src/components/paper-session'
import type { PaperState } from '../src/lib/types'

const id = '2501.00007v2'
const paper: PaperState = { id, stage: 'degraded', meta: { id: '2501.00007', version: '2' },
  updatedAt: '2026-01-02T03:04:05.000Z', createdAt: '2026-01-02T03:04:00.000Z', warnings: [],
  segmentTotal: 8, segmentDone: 8, compileRounds: 1 }
const request = { input: 'https://arxiv.org/abs/' + id, preview: false, preservePages: false }
const revision = { 'X-Arxiv-Settings-Revision': 'fixture' }

test('新建任务等待超时后仅读取同篇、同版本的记录，晚到回复不触发第二次提交', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stalled = Promise.withResolvers<Response>()
  const calls: Array<[string, string, string | null]> = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push([init.method ?? 'GET', url, new Headers(init.headers).get('X-Arxiv-Settings-Revision')])
    return init.method ? stalled.promise : Response.json({ state: paper })
  })
  const idPromise = requestPaper(request, new AbortController().signal, revision)
  t.mock.timers.tick(90000)
  assert.equal(await idPromise, id)
  stalled.resolve(Response.json({ id: '2501.00007v1' }))
  await flush()
  assert.deepEqual(calls, [['POST', '/api/papers', 'fixture'], ['GET', '/api/papers/' + id, null]])
})

test('正式翻译、免费试排和无密钥查找出现断线时只标注适用的费用风险', async t => {
  const calls: Array<[string, string | null]> = []
  const signal = new AbortController().signal
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push([url, new Headers(init.headers).get('X-Arxiv-Settings-Revision')])
    throw new TypeError('offline')
  })
  await assert.rejects(requestPaper(request, signal, revision), /可能.*DeepSeek API 费用.*没有自动重试/)
  assert.deepEqual(calls.splice(0), [['/api/papers', 'fixture'], ['/api/papers/' + id, null]])
  await assert.rejects(requestPaper({ ...request, preview: true, preservePages: true }, signal, revision), error => {
    assert.match(String(error), /免费试排.*没有自动重试/)
    assert.doesNotMatch(String(error), /费用|DeepSeek/)
    return true
  })
  assert.deepEqual(calls.splice(0), [['/api/papers', null], ['/api/papers/preview-pdf-' + id, null]])
  await assert.rejects(requestPaper(request, signal, { 'X-Arxiv-Settings-Revision': '' }), error => {
    assert.match(String(error), /本机已有译本/)
    assert.doesNotMatch(String(error), /费用|DeepSeek/)
    return true
  })
  assert.deepEqual(calls, [['/api/papers', ''], ['/api/papers/' + id, null]])
})

test('服务意外返回其他版本或试排编号时不跳错记录，仅接受相同版本的明确 PDF 复用', async t => {
  let result = '2501.00007v1'
  const signal = new AbortController().signal
  const reads: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (init.method) return Response.json({ id: result })
    reads.push(url)
    return Response.json({ state: { ...paper, id: result } })
  })
  for (result of ['2501.00007v1', '2501.00007', 'preview-' + id, '2501.00008v2']) {
    await assert.rejects(requestPaper(request, signal, revision), /本地服务已响应.*没有自动重试/)
  }
  assert.deepEqual(reads.splice(0), Array(4).fill('/api/papers/' + id))
  result = 'pdf-' + id
  assert.equal(await requestPaper(request, signal, revision), result)
  result = 'preview-' + id
  assert.equal(await requestPaper({ ...request, preview: true, preservePages: true }, signal, revision), result)
  assert.equal(reads.length, 0)
})

test('暂停可以确认同版受理，恢复和补译只接受当前论文且更新后的回复', () => {
  const next: PaperState = { ...paper, stage: 'queued', updatedAt: '2026-01-02T03:04:06.000Z' }
  assert.ok(confirmedAction(paper, paper, 'pause'))
  for (const action of ['resume', 'restore', 'reset', 'recompile'] as const) {
    assert.ok(confirmedAction(next, paper, action))
    assert.equal(confirmedAction(paper, paper, action), false)
    assert.equal(confirmedAction({ ...next, id: '2501.00007v3' }, paper, action), false)
    assert.equal(confirmedAction({ ...next, preview: true }, paper, action), false)
    assert.equal(confirmedAction(undefined, paper, action), false)
  }
})

test('有响应头但没有完整正文时，暂停、恢复、重译与校对给出不同提醒', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const json = Promise.withResolvers<unknown>()
  const network = t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 200, json: () => json.promise }))
  const response = postPaper('/api/papers/' + id + '?action=pause', new AbortController().signal)
  await flush()
  t.mock.timers.tick(90000)
  await assert.rejects(response, error => {
    assert.ok(error instanceof PaperReplyError)
    assert.equal(error.status, 200)
    assert.match(uncertainAction('pause', error), /已响应.*暂停.*可能继续产生/)
    assert.match(uncertainAction('restore', error), /已响应.*备份.*避免重复恢复/)
    assert.match(uncertainAction('reset', error), /已响应.*费用.*避免重复提交/)
    assert.match(uncertainAction('review', error), /没有重复提交.*导出草稿/)
    assert.doesNotMatch(uncertainAction('recompile', error), /费用|DeepSeek/)
    return true
  })
  json.resolve({ state: paper })
  await flush()
  assert.equal(network.mock.callCount(), 1)
})
