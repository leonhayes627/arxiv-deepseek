import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import PaperView from '../src/components/PaperView'
import { SettingsProvider } from '../src/components/TranslationSettings'
import { chapterScrollDistance, hasSavedText, matchesHistory, readerRows, statusText, type ReaderSegment } from '../src/components/reader-state'
import type { PaperState, PublicSettings } from '../src/lib/types'

const stamp = '2026-01-02T03:04:05.000Z'
const paper: PaperState = { id: '2501.01234', meta: { id: '2501.01234' }, updatedAt: stamp, createdAt: stamp,
  stage: 'degraded', warnings: [], segmentTotal: 4, segmentDone: 4, fallbackCount: 2, compileRounds: 1 }
const translated: ReaderSegment = { id: 0, kind: 'para', en: 'A result.', zh: '一个结果。', status: 'done' }
const missing: ReaderSegment = { id: 1, kind: 'para', en: 'Sample.', zh: 'Sample.', status: 'fallback' }
const pdfOnly: ReaderSegment = { ...translated, id: 2, status: 'fallback', pdfFallback: true }
const failed: ReaderSegment = { ...missing, id: 3, status: 'failed' }
const pending: ReaderSegment = { ...missing, id: 4, status: 'pending', zh: null }

test('章节跳转避开实际换行的阅读栏，窄屏优先同屏展示中英文标题', () => {
  const heading = { top: 1750, bottom: 1843 }
  const original = { top: 1623 }
  const narrow = chapterScrollDistance(59, 178, 620, heading, original)
  assert.equal(original.top - narrow, 247)
  assert.ok(heading.bottom - narrow <= 620)
  const short = chapterScrollDistance(59, 178, 380, heading, original)
  assert.equal(heading.top - short, 247)
  const desktop = chapterScrollDistance(68, 107, 620, heading, heading)
  assert.equal(heading.top - desktop, 185)
  assert.equal(chapterScrollDistance(68, 107, 620, heading), desktop)
  assert.ok(chapterScrollDistance(68, 107, 620, { top: -100, bottom: -40 }) < 0)
})

test('补译范围和 PDF 排版回退分别筛选，已译的回退段落保留中文', () => {
  const rows = [translated, missing, pdfOnly, failed]
  const selection = readerRows(rows, 'untranslated', false)
  assert.equal(selection.missing, paper.fallbackCount)
  assert.deepEqual(selection.rows, [missing, failed])
  const pdf = readerRows(rows, 'pdf', false)
  assert.equal(pdf.pdfOnly, 1)
  assert.deepEqual(pdf.rows, [pdfOnly])
  assert.equal(pdf.rows[0].zh, translated.zh)
  assert.deepEqual(readerRows(rows, 'all', false).rows, rows)
  assert.deepEqual(readerRows([translated, pdfOnly], 'untranslated', false).rows, [])
})

test('长论文中途暂停后可筛未译段落，进行中的段落不提前标记失败', () => {
  const rows = Array.from({ length: 1600 }, (_, id) => ({ ...translated, id }))
  const last = { ...pending, id: rows.length }
  assert.deepEqual(readerRows([...rows, last], 'untranslated', false).rows, [last])
  assert.deepEqual(readerRows([...rows, last], 'untranslated', true).rows, [])
})

test('已译正文先于计数写入时可免费重编，表头、公式和字面标识符不能假冒进度', () => {
  const paused: PaperState = { ...paper, stage: 'paused', segmentDone: 0 }
  assert.ok(hasSavedText(paused, [translated, pending]))
  assert.equal(hasSavedText(paused, [missing, failed, pending, { ...translated, id: -1 },
    { ...translated, kind: 'cell' }, { ...translated, verbatim: true }, { ...translated, zh: translated.en }]), false)
  assert.ok(hasSavedText(paper, []))
})

test('仅对照且待补译的译本在两组筛选中均可找到，其他窗口的任务仍是进行中', () => {
  assert.ok(matchesHistory(paper, 'degraded'))
  assert.ok(matchesHistory(paper, 'unfinished'))
  assert.match(statusText(paper), /仅对照.*待补译 2 段/)
  assert.equal(matchesHistory({ ...paper, fallbackCount: 0 }, 'unfinished'), false)
  const trial = { ...paper, preview: true }
  assert.ok(matchesHistory(trial, 'preview'))
  assert.ok(matchesHistory(trial, 'unfinished'))
  assert.equal(matchesHistory(trial, 'degraded'), false)
  const busy: PaperState = { ...paper, stage: 'paused', error: { code: 'ACTIVE_ELSEWHERE', message: '其他窗口处理中' } }
  assert.ok(matchesHistory(busy, 'running'))
  assert.equal(matchesHistory(busy, 'unfinished'), false)
  assert.equal(matchesHistory(busy, 'done'), false)
})

test('恢复中断时只展示恢复选项，普通暂停仍允许继续翻译', t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { value: React, configurable: true })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'React', previous)
    else Reflect.deleteProperty(globalThis, 'React')
  })
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline') })
  const initial: PublicSettings = { provider: 'deepseek', model: 'deepseek-flash', concurrency: 2,
    canRemember: false, keySource: 'memory', revision: 'fixture' }
  const render = (state: PaperState) => renderToStaticMarkup(React.createElement(SettingsProvider,
    { initial, children: React.createElement(PaperView, { initial: state }) }))
  const interrupted = render({ ...paper, stage: 'failed', compileOnly: true, previousAvailable: true,
    error: { code: 'RESTORE_INTERRUPTED', message: '恢复中断' } })
  assert.match(interrupted, /恢复上次译本/)
  assert.doesNotMatch(interrupted, /继续翻译|重新翻译|正式翻译|重新编译|免费试排原页对照|校对译文/)
  const paused = render({ ...paper, stage: 'paused' })
  assert.match(paused, /继续翻译/)
  assert.match(paused, /免费重编已有译文/)
  assert.equal(network.mock.callCount(), 0)
})
