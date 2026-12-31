import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import React, { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import PaperHistory from '../src/components/PaperHistory'
import { readerTitles } from '../src/components/reader-print'
import { HISTORY_PAGE_SIZE, searchHistory } from '../src/components/reader-state'
import { parseRecordId } from '../src/lib/paper-id'
import { historyRecord, validRecord } from '../src/lib/paper-state'
import type { PaperState } from '../src/lib/types'

function paper(id: string, rank = 0): PaperState {
  const p = parseRecordId(id)!
  const time = new Date(Date.UTC(2026, 3, 25, 8, 0, 0, rank)).toISOString()
  return { id, meta: { id: p.id, version: p.version }, preview: p.preview, preservePages: p.preservePages,
    stage: 'done', segmentTotal: 6, segmentDone: 6, pdfPath: 'paper.pdf',
    compileRounds: 1, warnings: [], createdAt: time, updatedAt: time }
}

test('history searches all versions, DOI and links, including items beyond the first page', t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { value: React, configurable: true })
  t.after(() => {
    if (old) Object.defineProperty(globalThis, 'React', old)
    else Reflect.deleteProperty(globalThis, 'React')
  })
  const initial = Array.from({ length: 1200 }, (_, i) => paper('2503.' + (10000 + i), i))
  const selected = paper('2506.20111v2')
  Object.assign(selected.meta, { authors: ['Lin Example'], title: 'The Final Article', titleZh: '指定版本译本', primaryClass: 'cs.LG' })
  initial.push(paper('2506.20111'), paper('preview-2506.20111v1'), selected, paper('pdf-hep-th/9901001v2'))
  const markup = renderToStaticMarkup(createElement(PaperHistory, { initial }))
  assert.equal(markup.match(/<article\b/g)?.length, HISTORY_PAGE_SIZE)
  assert.ok(!markup.includes('指定版本译本'))
  assert.match(markup, /再显示/)
  for (const query of ['https://arxiv.org/pdf/2506.20111v2.pdf#page=7', 'arXiv:2506.20111v2',
    'https://doi.org/10.48550/arXiv.2506.20111v2', '  lin example  ', '指定版本', 'cs.lg', 'final article']) {
    assert.deepEqual(searchHistory(initial, query, ''), [selected])
  }
  assert.equal(searchHistory(initial, 'https://arxiv.org/abs/2506.20111', '').length, 3)
  assert.equal(searchHistory(initial, '2506.20111', 'preview').length, 1)
  assert.equal(searchHistory(initial, '2506.20111v2', 'preview').length, 0)
  assert.equal(searchHistory(initial, 'https://arxiv.org/abs/hep-th/9901001v2', '')[0].id, 'pdf-hep-th/9901001v2')
})

test('compact history keeps identifiers, review badges and search fields without sending the full paper', () => {
  const state: PaperState = { ...paper('preview-pdf-2506.20111v2'), notes: ['full diagnostics'], pdfFallbackCount: 1,
    error: { code: 'EXAMPLE', message: 'see details', detail: 'private detail' } }
  Object.assign(state.meta, { titleZh: '标题', abstract: 'long abstract', abstractZh: '长摘要', authors: ['Jane'], primaryClass: 'cs.AI' })
  const compact = historyRecord(state)
  assert.ok(validRecord(compact))
  assert.equal(compact.error?.code, 'EXAMPLE')
  assert.equal(compact.pdfFallbackCount, 1)
  assert.equal(compact.meta.authors?.[0], 'Jane')
  assert.equal(searchHistory([compact], 'cs.ai', 'preview').length, 1)
  assert.doesNotMatch(JSON.stringify(compact), /long abstract|长摘要|private detail|full diagnostics/)
  assert.equal(state.meta.abstract, 'long abstract')
  assert.equal(state.error?.detail, 'private detail')
})

test('old line breaks are normalized identically in search and the reader without changing saved metadata', () => {
  const state = paper('2506.20111v2')
  const raw = String.raw`A Study\\[-1pt]of
Results $a_{i} \\ b$`
  state.meta.title = raw
  const compact = historyRecord(state)
  assert.equal(compact.meta.title, String.raw`A Study of Results $a_{i} \\ b$`)
  assert.equal(readerTitles(state.meta, []).en, compact.meta.title)
  assert.equal(searchHistory([compact], 'study of results', '').length, 1)
  assert.equal(state.meta.title, raw)
})

test('history limits concurrent file reads and reports corrupt records without losing healthy ones', async t => {
  const tmp = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(tmp, 'arxiv-library-scale-'))
  process.env.ARXIV_CACHE_ROOT = dir
  t.after(async () => {
    if (path.dirname(dir) === tmp && path.basename(dir).startsWith('arxiv-library-scale-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const paths = await import('../src/lib/paths')
  const { listPaperHistory } = await import('../src/lib/paper-store')
  assert.equal(paths.CACHE_ROOT, dir)
  const records = Array.from({ length: 103 }, (_, i) => paper('2504.' + (10000 + i), i))
  for (const p of records) {
    await fs.mkdir(paths.paperDir(p.id))
    await fs.writeFile(paths.statePath(p.id), p === records[1] ? 'invalid' : JSON.stringify(p))
  }
  const original = fs.readFile
  let active = 0, peak = 0
  t.mock.method(fs, 'readFile', async (...args: Parameters<typeof original>) => {
    active++
    peak = Math.max(peak, active)
    try {
      if (active > 16) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' })
      return await original(...args)
    } finally { active-- }
  })
  const { papers, unreadable } = await listPaperHistory()
  assert.equal(unreadable, 1)
  assert.deepEqual(papers.map(p => p.id), records.filter((_, i) => i !== 1).reverse().map(p => p.id))
  assert.ok(peak > 1 && peak <= 12)
  assert.equal(active, 0)
})
