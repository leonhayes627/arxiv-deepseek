import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { settingsSession } from '../src/components/TranslationSettings'
import type { PublicSettings } from '../src/lib/types'

const initial: PublicSettings = {
  provider: 'deepseek', model: 'deepseek-flash', concurrency: 1, revision: 'initial',
  keySource: 'windows', canRemember: true,
}
const removed: PublicSettings = { ...initial, keySource: null, revision: 'removed' }
const changed: PublicSettings = { ...initial, model: 'deepseek-v4-pro', revision: 'updated' }
const request = { action: 'forget', revision: initial.revision }

test('切回窗口已看到新设置，迟到的清除回执不可覆盖它，读到自己的回执则正常完成', async t => {
  let reply = Promise.withResolvers<Response>()
  let current = changed
  const writes: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/settings')
    if (!init.method) return Response.json(current)
    writes.push(init.method)
    return reply.promise
  })
  const updates: PublicSettings[] = []
  const session = settingsSession(initial, next => updates.push(next))
  const signal = new AbortController().signal
  const one = session.post(request, signal)
  await session.refresh()
  reply.resolve(Response.json(removed))
  assert.equal(await one, undefined)
  assert.deepEqual(updates, [changed])
  reply = Promise.withResolvers<Response>()
  current = removed
  const two = session.post({ ...request, revision: changed.revision }, signal)
  await session.refresh()
  reply.resolve(Response.json(removed))
  assert.deepEqual(await two, removed)
  assert.deepEqual(updates, [changed, removed])
  assert.deepEqual(writes, ['POST', 'POST'])
})

test('保存回执与进行中的焦点刷新重合时核对一次，保留已被其他窗口覆盖的术语草稿', async t => {
  const reply = Promise.withResolvers<Response>(), read = Promise.withResolvers<Response>()
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    calls.push(init.method ?? 'GET')
    if (init.method) return reply.promise
    return calls.length === 2 ? read.promise : Response.json(changed)
  })
  const updates: PublicSettings[] = []
  const session = settingsSession(initial, next => updates.push(next))
  const pending = session.post({ ...request, action: 'save', glossary: 'field = 场' }, new AbortController().signal)
  const older = session.refresh()
  reply.resolve(Response.json({ ...initial, revision: 'first-save', glossary: 'field = 场' }))
  await flush()
  read.resolve(Response.json(initial))
  assert.equal(await older, undefined)
  assert.equal(await pending, undefined)
  assert.deepEqual(updates.at(-1), changed)
  assert.deepEqual(calls, ['POST', 'GET', 'GET'])
})

test('设置正文悬挂时只发一次，超时后写操作仅读取最新状态，测试连接不保存也不重复发起', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    calls.push(init.method ?? 'GET')
    if (!init.method) return Response.json(changed)
    return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"revision":')) } }))
  })
  for (const action of ['save', 'glossary', 'forget', 'test']) {
    const updates: PublicSettings[] = []
    const session = settingsSession(initial, next => updates.push(next))
    const pending = session.post({ ...request, action }, new AbortController().signal)
    await flush()
    t.mock.timers.tick(90_000)
    await assert.rejects(pending, /未能确认.*没有自动重试/)
    await flush()
    assert.deepEqual(calls.splice(0), action === 'test' ? ['POST'] : ['POST', 'GET'])
    assert.deepEqual(updates, action === 'test' ? [] : [changed])
  }
})

test('设置提交中卸载窗口后不处理旧回执，网络断开时不把传输内容展示给用户', async t => {
  const calls: string[] = []
  const reply = Promise.withResolvers<Response>()
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    calls.push(init.method ?? 'GET')
    if (!init.method) return Response.json(changed)
    if (calls.length === 1) return reply.promise
    throw new Error('transport-private-marker')
  })
  const updates: PublicSettings[] = []
  const session = settingsSession(initial, next => updates.push(next))
  const controller = new AbortController()
  const cancelled = session.post(request, controller.signal)
  controller.abort()
  reply.resolve(Response.json(removed))
  assert.equal(await cancelled, undefined)
  assert.deepEqual(updates, [])
  await assert.rejects(session.post(request, new AbortController().signal), err => {
    assert.match(String(err), /没有自动重试/)
    assert.doesNotMatch(String(err), /private-marker/)
    return true
  })
  await flush()
  assert.deepEqual(calls, ['POST', 'POST', 'GET'])
  assert.deepEqual(updates, [changed])
})

test('焦点先看到自己的写入，再遇到另一条读取时等待核对；旧 GET 不可反向覆盖设置', async t => {
  const reply = Promise.withResolvers<Response>(), read = Promise.withResolvers<Response>()
  let gets = 0
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (init.method) return reply.promise
    gets++
    if (gets === 2) return read.promise
    return Response.json(gets === 1 ? removed : changed)
  })
  const updates: PublicSettings[] = []
  const session = settingsSession(initial, next => updates.push(next))
  const pending = session.post(request, new AbortController().signal)
  await session.refresh()
  const older = session.refresh()
  reply.resolve(Response.json(removed))
  await flush()
  read.resolve(Response.json(removed))
  assert.equal(await pending, undefined)
  assert.equal(await older, undefined)
  assert.deepEqual(updates, [removed, changed])
  assert.equal(gets, 3)
})

test('旧版本回显、空成功和损坏响应均不确认保存，冲突直接采用服务返回的有效版本', async t => {
  let reply: Response
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    calls.push(init.method ?? 'GET')
    return init.method ? reply : Response.json(changed)
  })
  for (reply of [Response.json(initial), Response.json({}), new Response('{"revision":')]) {
    const updates: PublicSettings[] = []
    const session = settingsSession(initial, next => updates.push(next))
    await assert.rejects(session.post(request, new AbortController().signal), /未能确认.*没有自动重试/)
    await flush()
    assert.deepEqual(updates, [changed])
    assert.deepEqual(calls.splice(0), ['POST', 'GET'])
  }
  reply = Response.json({ error: '请确认最新设置', current: changed }, { status: 409 })
  const updates: PublicSettings[] = []
  const session = settingsSession(initial, next => updates.push(next))
  await assert.rejects(session.post(request, new AbortController().signal), /请确认最新设置/)
  assert.deepEqual(updates, [changed])
  assert.deepEqual(calls, ['POST'])
})
