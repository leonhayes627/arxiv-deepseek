import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs/promises'
import path from 'node:path'
import React, { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import LayoutCheck from '../src/components/LayoutCheck'

test('本地历史按实际时间排序，兼容旧显示字段，计费及恢复信息损坏时不覆盖原件', async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-history-'))
  process.env.ARXIV_CACHE_ROOT = dir
  delete process.env.DEEPSEEK_API_KEY
  const p = await import('../src/lib/paths')
  assert.equal(p.CACHE_ROOT, dir)
  const { getState, listPapers, enqueue, paperAction } = await import('../src/lib/pipeline')
  const calls = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Offline test') })
  t.after(async () => {
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-history-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const older = '2507.10001', newer = '2507.10002', stamp = '2026-02-03T02:00:00.001Z'
  async function write(id: string, fields: object) {
    await fs.mkdir(path.dirname(p.statePath(id)), { recursive: true })
    const content = JSON.stringify({ id, meta: { id }, stage: 'done', pdfPath: 'paper.pdf', segmentDone: 2, segmentTotal: 2,
      compileRounds: 0, createdAt: '2026-01-01T08:00:00+08:00', updatedAt: stamp, warnings: [], ...fields })
    await fs.writeFile(p.statePath(id), content)
    return content
  }
  await write(older, { updatedAt: '2026-02-03T10:00:00+08:00' })
  await write(newer, {})
  await t.test('同一秒的偏移时间戳保留原始版本值，更新的记录排在前面', async () => {
    const states = await listPapers()
    assert.deepEqual(states.map(s => s.id), [newer, older])
    assert.equal(states[1].updatedAt, '2026-02-03T10:00:00+08:00')
  })
  await t.test('旧版附加信息异常时仍可阅读 PDF，浏览器拿不到额外私有字段', async () => {
    const extra = 'private-test-field'
    const content = await write(newer, { notes: ['可用的说明', { bad: 1 }], error: { code: 'OLD', message: {} },
      meta: { id: newer, title: '保留的标题', primaryClass: { old: 1 }, docClass: [], unknown: extra },
      translation: { model: 'deepseek-flash', provider: 'deepseek', concurrency: 2, apiKey: extra },
      internal: extra, layout: { status: 'pass', rendered: 1, pages: 1, boxes: 1, issueCount: 1, incomplete: {},
        issues: [{ kind: 'edge', message: '版心', line: {} }], figurePages: [1, 2, '3'] } })
    const state = await getState(newer)
    assert.ok(state)
    assert.equal(state.pdfPath, 'paper.pdf')
    assert.equal(state.meta.title, '保留的标题')
    assert.equal(state.meta.primaryClass, undefined)
    assert.deepEqual(state.notes, ['可用的说明'])
    assert.equal(typeof state.error?.message, 'string')
    assert.equal(state.layout?.status, 'partial')
    const oldReact = Object.getOwnPropertyDescriptor(globalThis, 'React')
    Object.defineProperty(globalThis, 'React', { configurable: true, value: React })
    t.after(() => {
      if (oldReact) Object.defineProperty(globalThis, 'React', oldReact)
      else Reflect.deleteProperty(globalThis, 'React')
    })
    const html = renderToStaticMarkup(createElement(LayoutCheck, { report: state.layout!, pdf: 'paper.pdf' }))
    assert.ok(html.includes('排版检查未完成') && html.includes('版心'))
    assert.ok(!JSON.stringify(await listPapers()).includes(extra))
    assert.equal(await fs.readFile(p.statePath(newer), 'utf8'), content)
  })
  await t.test('进度、费用、原页来源、备份或模型失真不会导致重复请求', async () => {
    for (const fields of [
      { fallbackCount: '0' }, { fallbackCount: -2 }, { segmentDone: 3 }, { compileOnly: 'false' },
      { previousAvailable: 1 }, { translation: { model: 'undeclared' } }, { pdfSource: { pages: 1, textPages: 2 } },
      { usage: { requests: {}, completionTokens: 20, promptTokens: 10 } }, { scanRevision: {} },
      { updatedAt: '9999-12-31T23:59:59.999Z' }, { pdfPath: ['paper.pdf'] },
    ]) {
      const content = await write(newer, fields)
      assert.deepEqual((await listPapers()).map(s => s.id), [older], JSON.stringify(fields))
      await assert.rejects(enqueue(newer), /记录损坏/)
      await assert.rejects(paperAction(newer, 'resume', stamp), /记录损坏/)
      assert.equal(await fs.readFile(p.statePath(newer), 'utf8'), content)
    }
    assert.equal(calls.mock.callCount(), 0)
  })
})
