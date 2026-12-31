import { STAGE_LABEL } from './labels'
import { displayTitle } from './latex/title'
import { parseRecordId } from './paper-id'
import type { LayoutReport, PaperState } from './types'

// Reset checkpoints link to their predecessors using opaque local IDs.
// Ordinary recompile and review backups retain the original format.
export type SavedState = PaperState & { resetBackup?: string; restoringTarget?: true; sentenceEpoch?: string }

const strings = (v: unknown) => Array.isArray(v) && v.every(x => typeof x === 'string')
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const optionalCount = (n: unknown) => n === undefined || count(n)

// These fields control billing, resuming, source identity or recovery. Never
// substitute defaults when a record is present but cannot be safely resumed.
export function validRecord(s: SavedState | null): s is SavedState {
  if (!s || typeof s.id !== 'string' || !s.meta) return false
  const record = parseRecordId(s.id)
  const { translation, usage, pdfSource } = s
  return !!record && s.meta.id === record.id && s.meta.version === record.version &&
    record.preview === !!s.preview && record.preservePages === !!s.preservePages &&
    [s.preview, s.preservePages, s.previousAvailable, s.compileOnly].every(v => v === undefined || typeof v === 'boolean') &&
    (s.restoringTarget === undefined || (s.restoringTarget === true && s.previousAvailable === true &&
      s.stage === 'failed' && s.error?.code === 'RESTORE_INTERRUPTED')) &&
    (s.sentenceEpoch === undefined || (typeof s.sentenceEpoch === 'string' && /^[a-f0-9]{32}$/.test(s.sentenceEpoch))) &&
    (s.resetBackup === undefined || (s.previousAvailable === true &&
      typeof s.resetBackup === 'string' && /^[a-f0-9]{32}$/.test(s.resetBackup))) &&
    typeof s.stage === 'string' && Object.hasOwn(STAGE_LABEL, s.stage) && strings(s.warnings) &&
    typeof s.createdAt === 'string' && typeof s.updatedAt === 'string' && s.updatedAt.length <= 64 &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(s.updatedAt) &&
    Date.parse(s.updatedAt) < Date.UTC(9999, 0, 1) &&
    count(s.segmentTotal) && count(s.segmentDone) && s.segmentDone <= s.segmentTotal && count(s.compileRounds) &&
    [s.fallbackCount, s.pdfFallbackCount, s.scanRevision].every(optionalCount) &&
    (s.pdfPath === undefined || s.pdfPath === 'paper.pdf') &&
    (pdfSource === undefined || (!!pdfSource && count(pdfSource.pages) && pdfSource.pages > 0 &&
      count(pdfSource.textPages) && pdfSource.textPages <= pdfSource.pages)) &&
    (translation === undefined || (!!translation && translation.provider === 'deepseek' &&
      typeof translation.model === 'string' && !!translation.model && count(translation.concurrency) && translation.concurrency > 0)) &&
    (usage === undefined || (!!usage && [usage.requests, usage.promptTokens, usage.completionTokens].every(count))) &&
    (s.meta.authors === undefined || strings(s.meta.authors)) &&
    [s.meta.title, s.meta.titleZh, s.meta.abstract, s.meta.abstractZh].every(v => v === undefined || typeof v === 'string')
}

function pick<T extends object, K extends keyof T>(source: T, fields: K[]): Pick<T, K> {
  return Object.fromEntries(fields.filter(k => Object.hasOwn(source, k)).map(k => [k, source[k]])) as Pick<T, K>
}

function readableLayout(report: LayoutReport): LayoutReport {
  const pages = count(report?.pages) ? report.pages : 0
  const locations = (xs?: number[]) => Array.isArray(xs) ? xs.filter(n => count(n) && n > 0 && n <= pages) : []
  const rows = Array.isArray(report?.issues) ? report.issues : []
  const issues = rows.filter(row => typeof row?.message === 'string').map(row => ({
    kind: typeof row.kind === 'string' ? row.kind : 'size', message: row.message,
    ...(count(row.page) && row.page > 0 && row.page <= pages && { page: row.page }),
    ...(count(row.line) && row.line > 0 && { line: row.line }),
  }))
  const issueCount = count(report?.issueCount) ? Math.max(report.issueCount, issues.length) : issues.length
  const valid = Array.isArray(report?.issues) && rows.length === issues.length &&
    [report.pages, report.rendered, report.boxes, report.issueCount].every(count) &&
    ['review', 'partial', 'pass'].includes(report.status) &&
    (report.incomplete === undefined || typeof report.incomplete === 'string') &&
    (report.status !== 'pass' || (!issueCount && pages && pages === report.rendered && !report.incomplete))
  return {
    status: valid ? report.status : 'partial', pages, issues, issueCount,
    rendered: count(report?.rendered) ? report.rendered : 0, boxes: count(report?.boxes) ? report.boxes : 0,
    ...(count(report?.textPages) && { textPages: report.textPages }),
    ...(report?.figurePages && { figurePages: locations(report.figurePages) }),
    ...(report?.labelOverlapPages && { labelOverlapPages: locations(report.labelOverlapPages) }),
    ...(!valid ? { incomplete: '旧版排版记录不完整，可免费重新编译更新检查结果。' }
      : report.incomplete && { incomplete: report.incomplete }),
  }
}

// The home page never displays abstracts or full diagnostics. Send those
// only when a paper is opened, especially while polling a large library.
export function historyRecord(state: PaperState): PaperState {
  const fields = pick(state, ['id', 'preview', 'preservePages', 'scanRevision', 'fallbackCount', 'pdfFallbackCount',
    'compileOnly', 'stage', 'segmentTotal', 'segmentDone', 'compileRounds', 'warnings', 'pdfPath',
    'createdAt', 'updatedAt', 'translation', 'pdfSource', 'layout'])
  const meta = pick(state.meta, ['id', 'version', 'title', 'titleZh', 'authors', 'primaryClass'])
  if (meta.title) meta.title = displayTitle(meta.title)
  return { ...fields, meta, ...(state.error && { error: pick(state.error, ['code', 'message']) }) }
}

// Display-only metadata can be absent or take an older shape. Keep readable
// content and avoid publishing unknown fields from private cache files.
export function readableRecord(s: SavedState): SavedState {
  const state = pick(s, ['id', 'preview', 'preservePages', 'scanRevision', 'fallbackCount', 'pdfFallbackCount',
    'previousAvailable', 'compileOnly', 'resetBackup', 'restoringTarget', 'sentenceEpoch', 'stage', 'segmentTotal', 'segmentDone',
    'compileRounds', 'warnings', 'pdfPath', 'createdAt', 'updatedAt', 'meta']) as SavedState
  state.meta = pick(s.meta, ['id', 'version', 'title', 'titleZh', 'abstract', 'abstractZh', 'authors'])
  for (const key of ['primaryClass', 'docClass', 'publishedAt'] as const) {
    if (typeof s.meta[key] === 'string') state.meta[key] = s.meta[key]
  }
  if (s.usage) state.usage = pick(s.usage, ['requests', 'promptTokens', 'completionTokens'])
  if (s.translation) state.translation = pick(s.translation, ['provider', 'model', 'concurrency'])
  if (s.pdfSource) {
    state.pdfSource = pick(s.pdfSource, ['pages', 'textPages'])
    if (s.pdfSource.orientation !== undefined) {
      state.pdfSource.orientation = s.pdfSource.orientation === 'preview' ? 'preview' : 'unknown'
    }
  }
  if (Array.isArray(s.notes)) state.notes = s.notes.filter(note => typeof note === 'string')
  if (s.layout !== undefined) state.layout = readableLayout(s.layout)
  if (s.error) state.error = {
    code: typeof s.error.code === 'string' ? s.error.code : 'UNKNOWN',
    message: typeof s.error.message === 'string' ? s.error.message : '旧版错误信息不完整，请检查本地任务进度。',
    ...(typeof s.error.detail === 'string' && { detail: s.error.detail }),
  }
  return state
}
