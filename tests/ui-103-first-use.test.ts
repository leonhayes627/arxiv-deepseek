import assert from 'node:assert/strict'
import test from 'node:test'
import React, { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AppRouterContext, type AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import NewPaperForm, { checkLocalLayout, paperEntryKeys } from '../src/components/NewPaperForm'
import { refreshedHistory } from '../src/components/PaperHistory'
import { SettingsProvider } from '../src/components/TranslationSettings'
import { requestPaper } from '../src/components/paper-session'
import { parseArxivId } from '../src/lib/paper-id'
import type { PaperState, PublicSettings } from '../src/lib/types'

test('选词回车晚于 compositionend 时仍不提交，松开或重新输入后可以继续', () => {
  const keys = paperEntryKeys()
  const enter = { keyCode: 13, isComposing: false }
  assert.equal(keys.canSubmit(), true)
  assert.equal(keys.keyDown({ ...enter, keyCode: 229 }), true)
  assert.equal(keys.canSubmit(), false)
  keys.onKeyUp()
  assert.equal(keys.canSubmit(), true)
  keys.onCompositionStart()
  assert.equal(keys.keyDown(enter), true)
  keys.onCompositionEnd()
  assert.equal(keys.canSubmit(), false)
  keys.onKeyUp()
  assert.equal(keys.canSubmit(), true)
  assert.equal(keys.keyDown({ ...enter, isComposing: true }), true)
  assert.equal(keys.canSubmit(), false)
  assert.equal(keys.keyDown(enter), false)
  assert.equal(keys.canSubmit(), true)
  keys.onCompositionStart()
  keys.onBlur()
  assert.equal(keys.canSubmit(), true)
})

test('输入框隐式回车不能合成正式翻译按钮点击，Edge 截短超长粘贴后也不能通过版本校验', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { value: React, configurable: true })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'React', original)
    else Reflect.deleteProperty(globalThis, 'React')
  })
  const initial: PublicSettings = { provider: 'deepseek', model: 'deepseek-flash', concurrency: 2,
    canRemember: false, keySource: 'memory', revision: 'fixture' }
  const html = renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: {} as AppRouterInstance },
    createElement(SettingsProvider, { initial, children: createElement(NewPaperForm) })))
  assert.doesNotMatch(html, /type="submit"/)
  assert.match(html, /<button type="button"[^>]*>免费试排/)
  assert.match(html, /<button type="button"[^>]*>开始翻译/)
  const limit = Number(/maxlength="(\d+)"/i.exec(html)?.[1])
  const link = 'https://arxiv.org/abs/2501.10001v2#'.padEnd(1024, 'a')
  assert.equal(parseArxivId(link)?.version, '2')
  for (const text of [
    '2501.10001v1'.padStart(1024) + '2',
    '2501.10001'.padStart(1024) + 'v3',
    link + ' https://arxiv.org/abs/2501.10002v3',
    link + '🔗 https://arxiv.org/abs/2501.10002v3',
  ]) {
    const clipped = text.slice(0, limit).replace(/[\ud800-\udbff]$/, '')
    assert.ok(clipped.length > 1024)
    assert.equal(parseArxivId(clipped), null)
  }
})

test('排版自检只显示本机接口的有效结果，错误对象与空消息不能进入页面', async t => {
  const signal = new AbortController().signal
  let reply: unknown
  let status = 200
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url)
    assert.equal(init.signal, signal)
    assert.equal(init.method, 'POST')
    assert.equal(init.body, '{}')
    return Response.json(reply, { status })
  })
  for (const type of ['pass', 'limited', 'error']) {
    reply = { status: type, message: '已核对本地排版环境。' }
    assert.deepEqual(await checkLocalLayout(signal), reply)
  }
  for (reply of [null, {}, { status: 'pass', message: {} }, { status: 'error', message: '  ' },
    { status: 'running', message: '状态错误' }]) await assert.rejects(checkLocalLayout(signal))
  status = 503
  reply = { status: 'pass', message: '状态错误' }
  await assert.rejects(checkLocalLayout(signal))
  assert.deepEqual(calls, Array(9).fill('/api/layout-test'))
})

test('提交返回非字符串错误时显示中文提示，正常错误保留，不重复提交', async t => {
  const args = { input: '2501.10001v12', preview: false, preservePages: false }
  const signal = new AbortController().signal
  const calls: string[] = []
  let error: unknown
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(init.method + ' ' + url)
    return Response.json({ error }, { status: 400 })
  })
  for (error of [null, {}, [], 42, '  ']) await assert.rejects(requestPaper(args, signal, {}), /^Error: 提交失败/)
  error = '此论文已有缓存，但缺少任务记录。'
  await assert.rejects(requestPaper(args, signal, {}), /已有缓存/)
  assert.deepEqual(calls, Array(6).fill('POST /api/papers'))
})

const empty = { papers: [], unavailable: false, unreadable: 0, knownRecords: false }

test('损坏的历史响应不会当成空库，正常老编号和另一窗口的还原中间状态仍可列出', () => {
  const stamp = '2026-05-01T00:00:00+08:00'
  const valid: PaperState = { id: 'math/0309136v4', meta: { id: 'math/0309136', version: '4' },
    stage: 'done', segmentDone: 4, segmentTotal: 4, compileRounds: 1, pdfPath: 'paper.pdf',
    createdAt: stamp, updatedAt: stamp, warnings: [] }
  const restoring = { ...valid, stage: 'paused' as const, previousAvailable: true, restoringTarget: true,
    error: { code: 'ACTIVE_ELSEWHERE', message: '另一窗口正在保存。' } }
  for (const reply of [{ papers: [] }, { papers: [], missing: true }, { papers: [valid], unreadable: 1 },
    { papers: [restoring] }]) assert.equal(refreshedHistory(empty, reply).unavailable, false)
  assert.equal(restoring.restoringTarget, true)
  const known = refreshedHistory(empty, { papers: [valid] })
  for (const reply of [
    null, {}, { papers: [null] }, { papers: [valid, null] }, { papers: [], unreadable: '2' },
    { papers: [], missing: 'true' }, { papers: [], unavailable: true }, { papers: [], unavailable: 0 },
    { papers: [{ ...valid, meta: { ...valid.meta, primaryClass: {} } }] },
    { papers: [{ ...valid, meta: { ...valid.meta, title: [] } }] },
    { papers: [{ ...valid, updatedAt: 4 }] },
  ]) {
    const data = reply as Parameters<typeof refreshedHistory>[1]
    assert.equal(refreshedHistory(empty, data).unavailable, true)
    const stale = refreshedHistory(known, data)
    assert.equal(stale.unavailable, true)
    assert.deepEqual(stale.papers, [valid])
  }
})

test('全库损坏后连续掉线不能误报首次空库，确认目录确实清空后恢复正常', () => {
  const missing = { papers: [], missing: true }
  assert.deepEqual(refreshedHistory(refreshedHistory(empty, null), missing), empty)
  const broken = refreshedHistory(empty, { papers: [], unreadable: 2 })
  assert.equal(broken.unreadable, 2)
  for (const issue of [null, missing, { papers: [], unavailable: true }]) {
    const stale = refreshedHistory(refreshedHistory(refreshedHistory(broken, issue), missing), missing)
    assert.equal(stale.unavailable, true)
    assert.equal(stale.knownRecords, true)
    assert.equal(stale.unreadable, 0)
    const cleared = refreshedHistory(stale, { papers: [] })
    assert.deepEqual(cleared, empty)
    assert.deepEqual(refreshedHistory(cleared, missing), empty)
  }
})
