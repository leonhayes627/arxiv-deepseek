import { needsReview, paperStatus } from '@/lib/labels'
import { parseArxivId } from '@/lib/paper-id'
import type { PaperState, Segment } from '@/lib/types'
import { paperActivity } from './paper-session'

export interface ReaderSegment {
  id: number
  kind: Segment['kind']
  en: string
  zh: string | null
  status: Segment['status']
  pdfFallback?: boolean
  reason?: string
  equation?: string
  reviewed?: boolean
  review?: string
  verbatim?: boolean
  missingSource?: boolean
}

export type ReaderFilter = 'all' | 'untranslated' | 'pdf'

// The sticky controls wrap when the filters or a long chapter menu appear.
// Prefer both headings on a narrow screen if there is room for both.
export function chapterScrollDistance(toolbarTop: number, toolbarHeight: number, viewport: number,
  heading: Pick<DOMRect, 'top' | 'bottom'>, original?: Pick<DOMRect, 'top'>) {
  const inset = toolbarTop + toolbarHeight + 10
  const top = original && heading.bottom - original.top <= viewport - inset
    ? Math.min(original.top, heading.top) : heading.top
  return top - inset
}

export interface ReaderPosition {
  id: number
  en: string
  fraction: number
}

// Bilingual text may be side by side or stacked on a narrow display.
// Measure the entire row even though the shared wrapper uses display: contents.
function rowBounds(translation: Element) {
  const zh = translation.getBoundingClientRect()
  const en = translation.previousElementSibling?.getBoundingClientRect()
  return { top: Math.min(zh.top, en?.top ?? zh.top), bottom: Math.max(zh.bottom, en?.bottom ?? zh.bottom) }
}

export function readerPosition(toolbar: HTMLElement | null, rows: ReaderSegment[]): ReaderPosition | undefined {
  if (!toolbar) return
  const bar = toolbar.getBoundingClientRect()
  const y = bar.bottom + 12
  // Leave the page heading and actions in place if the reader has not
  // scrolled down to the sticky bar yet.
  if (bar.top > (parseFloat(getComputedStyle(toolbar).top) || 0) + 1 || y >= window.innerHeight) return
  const reader = toolbar.parentElement?.querySelector('.reader')
  if (!reader) return
  const box = reader.getBoundingClientRect()
  const cell = document.elementFromPoint(box.left + box.width * 0.6, y)
    ?.closest('.reader-row')?.querySelector('.reader-cell.zh')
  if (!cell || !reader.contains(cell)) return
  const id = Number(cell.id.slice(4))
  const row = rows.find(item => item.id === id)
  if (!row) return
  const { top, bottom } = rowBounds(cell)
  return { id, en: row.en, fraction: Math.min(1, Math.max(0, (y - top) / Math.max(1, bottom - top))) }
}

export function restoreReaderPosition(toolbar: HTMLElement, rows: ReaderSegment[], position: ReaderPosition | 'first') {
  // A new scan can reuse a segment number for different text.
  const row = position === 'first' ? rows[0] : rows.find(item => item.id === position.id && item.en === position.en)
  if (!row) return
  const cell = document.getElementById('seg-' + row.id)
  if (!cell || !toolbar.parentElement?.contains(cell)) return
  const { top, bottom } = rowBounds(cell)
  const target = top + (position === 'first' ? 0 : position.fraction * (bottom - top))
  const inset = (parseFloat(getComputedStyle(toolbar).top) || 0) + toolbar.getBoundingClientRect().height + 12
  window.scrollBy({ top: target - inset })
}

export function readerRows(segments: ReaderSegment[], filter: ReaderFilter, running: boolean) {
  // A translated paragraph may have reverted to English only in the PDF.
  // Keep it out of the list the user opens before a paid retry.
  const untranslated = segments.filter(row => !row.pdfFallback &&
    (row.status === 'fallback' || row.status === 'failed' || (!running && row.status === 'pending')))
  const pdf = segments.filter(row => row.pdfFallback)
  const rows = filter === 'untranslated' ? untranslated : filter === 'pdf' ? pdf : segments
  return { rows, missing: untranslated.length, pdfOnly: pdf.length }
}

export function hasSavedText(state: PaperState, rows: ReaderSegment[]) {
  // A crash can leave a completed translation on disk before its counter.
  // The server checks the actual cached payload before a local rebuild.
  return !!state.segmentDone || rows.some(row => row.id >= 0 && row.kind !== 'cell' &&
    row.status === 'done' && !row.verbatim && !!row.zh && row.zh !== row.en)
}

export function matchesHistory(state: PaperState, filter: string) {
  if (!filter) return true
  if (filter === 'preview') return !!state.preview
  if (paperActivity(state) !== 'idle') return filter === 'running'
  if (state.stage === 'failed' || state.stage === 'paused' || needsReview(state)) return filter === 'unfinished'
  if (state.preview) return state.stage === 'degraded' && filter === 'unfinished'
  if (filter === 'unfinished') return state.stage === 'degraded' && !!state.fallbackCount
  return state.stage === filter
}

export const HISTORY_PAGE_SIZE = 40

/** Search the complete library before applying the rendering limit. */
export function searchHistory(papers: PaperState[], query: string, filter: string) {
  const needle = query.trim().toLowerCase()
  const ref = needle && parseArxivId(needle)
  return papers.filter(paper => {
    if (!matchesHistory(paper, filter)) return false
    if (!needle) return true
    const { id, version, title, titleZh, authors, primaryClass } = paper.meta
    if (ref) return id === ref.id && (!ref.version || version === ref.version)
    return [paper.id, titleZh, title, primaryClass, ...authors ?? []].join(' ').toLowerCase().includes(needle)
  })
}

export function statusText(state: PaperState) {
  if (paperActivity(state) === 'external') return '其他窗口处理中'
  if (state.stage === 'degraded' && !state.preview && state.fallbackCount) {
    return '仅对照 · 待补译 ' + state.fallbackCount + ' 段'
  }
  return paperStatus(state)
}
