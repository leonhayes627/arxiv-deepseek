import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import LayoutCheck from '../src/components/LayoutCheck'
import PaperView from '../src/components/PaperView'
import PaperHistory from '../src/components/PaperHistory'
import { acceptPaper, followPaper, latestRequest, paperActivity, readPaper, requestPaper } from '../src/components/paper-session'
import { SettingsProvider, settingsHeaders } from '../src/components/TranslationSettings'
import type { LayoutReport, PaperState, PublicSettings } from '../src/lib/types'

const id = 'math/0309136v2'
const stamp = '2026-01-02T03:04:05Z'
const newer = '2026-01-02T03:04:05.123Z'
const paper: PaperState = { id, meta: { id: 'math/0309136', version: '2' }, updatedAt: stamp, createdAt: stamp,
  stage: 'translating', warnings: [], segmentTotal: 10, segmentDone: 2, compileRounds: 0 }
const done: PaperState = { ...paper, updatedAt: newer, stage: 'done', segmentDone: 10, pdfPath: 'paper.pdf' }

function browserGlobal(t: TestContext, name: string, value: unknown) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { configurable: true, value })
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, name, saved)
    else Reflect.deleteProperty(globalThis, name)
  })
}

test('按实际时间比较译本，拒绝其他论文、坏数据与重启前的旧进度', () => {
  assert.equal(acceptPaper(paper, done), done)
  assert.equal(acceptPaper(done, paper), done)
  assert.equal(acceptPaper(done, { ...paper, updatedAt: '2026-01-02T11:04:05+08:00' }), done)
  assert.equal(acceptPaper(paper, { ...done, id: '2501.01234' }), paper)
  assert.equal(acceptPaper(paper, { ...done, updatedAt: 'bad date' }), paper)
  const paused: PaperState = { ...paper, stage: 'paused' }
  assert.equal(acceptPaper(paper, paused), paused)
  assert.equal(acceptPaper(paused, paper), paused)
})

test('焦点切换后丢弃迟到的列表或设置，切走时已提交的任务不能抢回导航', async () => {
  const reads = latestRequest()
  const late = Promise.withResolvers<string>()
  let title = ''
  async function read(result: Promise<string>) {
    const signal = reads.begin()
    const value = await result
    if (!signal.aborted) title = value
  }
  const old = read(late.promise)
  await read(Promise.resolve('最新译本'))
  late.resolve('旧译本')
  await old
  assert.equal(title, '最新译本')
  const submit = () => reads.active ? undefined : reads.begin()
  reads.cancel()
  const first = submit()
  assert.ok(first)
  assert.equal(submit(), undefined)
  reads.cancel()
  assert.ok(first.aborted)
  assert.ok(submit())
})

test('未配置的页面只可命中已存译本，有密钥时原样传递实际设置版本', () => {
  const settings: PublicSettings = { provider: 'deepseek', model: 'deepseek-flash', concurrency: 2,
    keySource: null, canRemember: false, revision: '0' }
  const revision = (s: PublicSettings) => settingsHeaders(s)['X-Arxiv-Settings-Revision']
  assert.equal(revision(settings), '')
  assert.equal(revision({ ...settings, revision: 'other' }), '')
  assert.equal(revision({ ...settings, keySource: 'memory', revision: undefined }), '')
  assert.equal(revision({ ...settings, keySource: 'environment', revision: 'changed' }), 'changed')
})

test('提交回复丢失时只核对相同论文、版本和排版方式，不重复提交', async t => {
  const calls: Array<[string, string, string | null]> = []
  const headers = { 'X-Arxiv-Settings-Revision': 'demo-revision' }
  const request = { input: 'https://arxiv.org/pdf/math/0309136v2.pdf', preview: false, preservePages: true }
  const controller = new AbortController()
  let mode = 'lost'
  let state = { ...paper, id: 'pdf-' + id, preservePages: true }
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push([init.method || 'GET', url, new Headers(init.headers).get('x-arxiv-settings-revision')])
    if (!init.method) return Response.json({ state })
    if (mode === 'rejected') return Response.json({ error: '设置已更改' }, { status: 400 })
    throw new TypeError('lost response')
  })
  assert.equal(await requestPaper(request, controller.signal, headers), 'pdf-' + id)
  assert.deepEqual(calls.splice(0), [['POST', '/api/papers', 'demo-revision'],
    ['GET', '/api/papers/pdf-math%2F0309136v2', null]])
  const sample = { ...request, preview: true }
  await assert.rejects(requestPaper(sample, controller.signal, headers), /没有自动重试/)
  assert.deepEqual(calls.splice(0), [['POST', '/api/papers', null], ['GET', '/api/papers/preview-pdf-math%2F0309136v2', null]])
  state = { ...state, id: 'preview-pdf-' + id, preview: true }
  assert.equal(await requestPaper(sample, controller.signal, headers), state.id)
  assert.equal(calls.splice(0).length, 2)
  mode = 'rejected'
  await assert.rejects(requestPaper(request, controller.signal, headers), /设置已更改/)
  assert.deepEqual(calls.splice(0), [['POST', '/api/papers', 'demo-revision']])
  controller.abort()
  await assert.rejects(requestPaper(request, controller.signal, headers), /取消/)
  assert.equal(calls.length, 0)
})

test('离开页面时取消未完成的状态核对，本机无响应时不会永远卡住', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const reads: AbortSignal[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) =>
    new Promise<Response>((_, reject) => {
      reads.push(init.signal!)
      init.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }))
  const ctrl = new AbortController()
  const first = readPaper(id, ctrl.signal)
  ctrl.abort()
  assert.equal(await first, undefined)
  const second = readPaper(id, new AbortController().signal)
  t.mock.timers.tick(10000)
  assert.equal(await second, undefined)
  assert.deepEqual(reads.map(s => s.aborted), [true, true])
})

test('事件流不可用时轮询恢复，只发本机 GET，卸载时停止定时器', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 1000 })
  browserGlobal(t, 'EventSource', class { constructor() { throw new Error('SSE unavailable') } })
  const calls: string[] = []
  const offline: boolean[] = []
  const seen: PaperState[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push((init.method ?? 'GET') + ' ' + url)
    if (calls.length === 1) throw new Error('local service unavailable')
    return Response.json({ state: done })
  })
  const session = followPaper(id, 'running', next => seen.push(next), down => offline.push(down))
  t.after(session.close)
  await flush()
  assert.deepEqual(offline, [true])
  t.mock.timers.tick(6000)
  await flush()
  assert.deepEqual(seen, [done])
  assert.deepEqual(offline, [true, false])
  session.close()
  t.mock.timers.tick(60000)
  assert.deepEqual(calls, Array(2).fill('GET /api/papers/math%2F0309136v2'))
})

test('共享论文库的第二个窗口只能刷新，原窗口结束后自动显示可用译本', async t => {
  browserGlobal(t, 'React', React)
  const outside: PaperState = { ...paper, stage: 'paused', previousAvailable: true,
    error: { code: 'ACTIVE_ELSEWHERE', message: '请在原窗口查看进度。' } }
  assert.equal(paperActivity(outside), 'external')
  assert.equal(paperActivity({ ...outside, error: { code: 'INTERRUPTED', message: '中断' } }), 'idle')
  const initial: PublicSettings = { provider: 'deepseek', model: 'deepseek-flash', concurrency: 2,
    keySource: 'memory', canRemember: false, revision: 'fixture' }
  const render = (state: PaperState) => renderToStaticMarkup(React.createElement(SettingsProvider,
    { initial, children: React.createElement(PaperView, { initial: state }) }))
  for (const state of [outside, { ...outside, preview: true, id: 'preview-' + id }]) {
    const html = render(state)
    assert.match(html, /其他窗口处理中/)
    assert.match(html, /刷新状态/)
    assert.doesNotMatch(html, /继续翻译|正式翻译|恢复上次译本|重新翻译|校对译文|重新试排|重新编译|免费重编|免费试排原页对照/)
  }
  assert.match(renderToStaticMarkup(React.createElement(PaperHistory, { initial: [outside] })), /其他窗口处理中/)
  assert.match(render(done), /下载中文 PDF/)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 })
  let streams = 0
  browserGlobal(t, 'EventSource', class { constructor() { streams++ } })
  const calls: string[] = []
  const seen: PaperState[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push((init.method || 'GET') + ' ' + url)
    return Response.json({ state: calls.length === 1 ? outside : done })
  })
  const session = followPaper(id, paperActivity(outside), next => seen.push(next), () => {})
  t.after(session.close)
  await flush()
  t.mock.timers.tick(6000)
  await flush()
  assert.equal(streams, 0)
  assert.deepEqual(seen, [outside, done])
  assert.deepEqual(calls, Array(2).fill('GET /api/papers/math%2F0309136v2'))
})

test('坏事件触发单次检查，后来的有效进度优先，离开的窗口忽略迟到事件', async t => {
  class Stream {
    static instance: Stream
    closed = false
    onmessage?: (event: { data: string }) => void
    onerror?: () => void
    constructor(readonly url: string) { Stream.instance = this }
    close() { this.closed = true }
  }
  browserGlobal(t, 'EventSource', Stream)
  const pending = Promise.withResolvers<Response>()
  const signals: AbortSignal[] = []
  const seen: PaperState[] = []
  const offline: boolean[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    signals.push(init.signal!)
    return pending.promise
  })
  const session = followPaper(id, 'running', next => seen.push(next), down => offline.push(down))
  t.after(session.close)
  const stream = Stream.instance
  assert.equal(stream.url, '/api/papers/math%2F0309136v2/events')
  stream.onmessage!({ data: '{' })
  stream.onmessage!({ data: JSON.stringify({ ...paper, id: '2501.01234' }) })
  stream.onerror!()
  assert.equal(signals.length, 1)
  stream.onmessage!({ data: JSON.stringify(paper) })
  assert.ok(signals[0].aborted)
  pending.resolve(Response.json({ state: { ...paper, segmentDone: 1 } }))
  await flush()
  assert.deepEqual(seen, [paper])
  stream.onmessage!({ data: JSON.stringify(done) })
  assert.equal(stream.closed, true)
  session.close()
  stream.onmessage!({ data: JSON.stringify(paper) })
  stream.onerror!()
  assert.deepEqual(seen, [paper, done])
  assert.deepEqual(offline, [false, false])
  assert.equal(signals.length, 1)
})

test('旧版布局摘要缺少问题列表仍可阅读，图表链接保留 PDF 版本并过滤错页', t => {
  // The test runner transpiles the project's JSX in classic mode.
  browserGlobal(t, 'React', React)
  const render = (report: Partial<LayoutReport>) => renderToStaticMarkup(React.createElement(LayoutCheck,
    { report: report as LayoutReport, pdf: '/pdf?v=edition' }))
  const old = render({ status: 'pass', pages: 4 })
  assert.match(old, /旧版排版记录不完整/)
  assert.doesNotMatch(old, /自动排版检查通过|undefined/)
  const html = render({ status: 'pass', pages: 4, rendered: 4, issues: [], issueCount: 0,
    figurePages: [0, 1, 1, 3, 5], labelOverlapPages: [4, 8] })
  assert.match(html, /自动排版检查通过/)
  assert.deepEqual([...html.matchAll(/href="\/pdf\?v=edition#page=(\d+)/g)].map(m => m[1]).sort(), ['1', '3', '4'])
})
