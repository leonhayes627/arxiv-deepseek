import { decodeTex, missingChapter } from './latex/source'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { copyCachedSource, downloadSource, fetchMetadata, findCachedMain, findMainTex, incompatibleStyle, installSource, parseArxivId, shouldTranslateFile } from './arxiv'
import { assembleWithMap } from './latex/assemble'
import { collectMacroSpecs } from './latex/scan'
import { explicitDisplays } from './latex/math-alias'
import { balanceReaderPages } from './latex/reader-layout'
import { compilePaper, installedEngines, missingDependency, blockedRepair } from './latex/compile'
import { auditPdf } from './latex/pdf-audit'
import { referenceWarnings } from './latex/layout-log'
import { layoutDiagnostics } from './latex/float-layout'
import { graphicResolver, pdfBoxResolver } from './latex/graphics'
import { prepareEps } from './latex/eps'
import {
  canOmitNiceMatrix, canOmitSecondaryLatin, niceMatrixVersionError, omitNiceMatrixDeclaration, omitSecondaryLatin,
} from './latex/optional-package'
import { usesAmsMath } from './latex/layout-source'
import { injectChinese, localizeStyle, mixedSubfigures, sanitizePreamble, withChineseHighlight } from './latex/preamble'
import { repairTranslations } from './latex/repair'
import { prepareSegments, translatedTitle } from './latex/segments'
import { codeLabel, modelSettingLabel, strayCodeText } from './latex/identifiers'
import { sameSource, matchLocalScan, repairCachedCalls } from './latex/cache-match'
import { afterTableRule } from './latex/table-arguments'
import { fillLayoutSample, markLayoutSample } from './latex/sample'
import { documentOrder } from './latex/document'
import { joinSplitMain } from './latex/split-main'
import { validateDocument } from './latex/validate'
import { translateOne, translateSegments } from './translate'
import { checkedDraft, correctedRows, editInfo } from './corrections'
import { checkKey, deepSeekCompletion, TranslationError } from './deepseek'
import { isRunning } from './labels'
import { readableRecord, validRecord, type SavedState } from './paper-state'
import { getSettings, getDeepSeekKey, parseSettings } from './settings'
import { acquirePdfWriter, acquireWriter, writingElsewhere } from './library-writer'
import { openSentenceProgress } from './sentence-progress'
import { progressWriter, recoveredRows, readyToConsolidate, segmentDigest, type RecentTranslations } from './translation-progress'
import { paperId, parseRecordId, recordId } from './paper-id'
import { copyDir, copyFileAtomic, ensureDir, listFiles, readJson, renameWithRetry, rmrf, writeJson } from './fsx'
import {
  CACHE_ROOT, backupPath, backupPdfPath, backupSegmentsPath, paperKey,
  buildDir as buildDirOf,
  paperDir as paperDirOf,
  pdfPath as pdfPathOf,
  segmentsPath,
  srcDir as srcDirOf,
  statePath,
} from './paths'
import { PATH_SCAN_REVISION, SCAN_REVISION, type PaperState, type RetryPlan, type Segment } from './types'

// ---------------------------------------------------------------------------
// 状态存储与订阅
// ---------------------------------------------------------------------------

type Listener = (state: PaperState) => void
type ResumeCheck = { rows: number; digest: string; fill?: number; interrupted: boolean }
type ReviewPlan = { digest: string; sources?: string; changes: Segment[] }
type DiskState = SavedState & { pendingScan?: string; recentTranslations?: RecentTranslations; publishingFrom?: string }
type Job = {
  state: SavedState; controller: AbortController; resume?: ResumeCheck; review?: ReviewPlan
  keyDigest?: string; glossary?: string; checkPdfDuplicate: boolean; requiredSources: string[]
  release?: () => Promise<void>
  finishing?: boolean; finished?: Promise<void>; terminal?: PaperState
}
type TaskQueue = {
  jobs: Map<string, Job>
  tail: Promise<void>
  submitting: Promise<unknown>
  submittingId?: string
  restoringId?: string
  publication?: { id: string; revision: string }
  reads?: Set<{ id: string; stale: boolean }>
}

const g = globalThis as typeof globalThis & {
  __ARXIV_SUBS__?: Map<string, Set<Listener>>
  __ARXIV_TASKS__?: TaskQueue
}
const subs = g.__ARXIV_SUBS__ ??= new Map<string, Set<Listener>>()
const queue: TaskQueue = g.__ARXIV_TASKS__ ??= {
  jobs: new Map(), tail: Promise.resolve(), submitting: Promise.resolve(),
}

export function activeJobCount() {
  // The native window must not close in the middle of a restore or while
  // a submission is saving its snapshot before the job enters the queue.
  return queue.jobs.size + Number(!!queue.submittingId && !queue.jobs.has(queue.submittingId))
}

export function subscribe(id: string, fn: Listener): () => void {
  if (!subs.has(id)) subs.set(id, new Set())
  const listeners = subs.get(id)!
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
    if (!listeners.size) subs.delete(id)
  }
}

function emit(state: PaperState) {
  for (const fn of subs.get(state.id) ?? []) {
    try { fn(state) } catch { /* 某个浏览器断开不影响后台任务 */ }
  }
}

// updatedAt also identifies a particular set of PDF bytes, text and
// confirmed actions. A quick save, a restore, or a clock change must never
// give different versions the same ID or cause the UI to reject a new one.
function nextRevision(previous: string, floor = previous) {
  return new Date(Math.max(Date.now(), Date.parse(previous) + 1, Date.parse(floor) + 1)).toISOString()
}

async function saveState(state: PaperState, floor?: string, recentTranslations?: RecentTranslations) {
  state.updatedAt = nextRevision(state.updatedAt, floor)
  const job = !isRunning(state.stage) ? queue.jobs.get(state.id) : undefined
  if (job) job.finishing = true
  await writeJson(statePath(state.id), recentTranslations ? { ...state, recentTranslations } : state)
  // A completion event is also permission to immediately resume, edit, or
  // restore. Don't send it while we're still retiring the previous files.
  if (job) job.terminal = state
  else emit(state)
}

// 进程退出后内存队列已丢失。只有用户主动恢复时才继续产生模型费用。
async function liveState(record: DiskState, recheck = true): Promise<PaperState> {
  const { pendingScan } = record
  const state = readableRecord(record)
  // A queued edit/reset or the durable recovery marker of a restore can
  // still roll back. Never let a viewer pin the uncommitted timestamp:
  // after rollback that viewer would reject the real, earlier revision.
  const prior = record.publishingFrom
  if (typeof prior === 'string' && Date.parse(prior) < Date.parse(state.updatedAt) &&
      (state.stage === 'queued' || state.error?.code === 'RESTORE_INTERRUPTED')) {
    const local = queue.publication?.id === state.id && queue.publication.revision === state.updatedAt
    const job = queue.jobs.get(state.id)
    if (local || (!job && await writingElsewhere(state.id).catch(() => true))) {
      return { ...state, updatedAt: prior, stage: 'paused', error: {
        code: 'ACTIVE_ELSEWHERE', message: '正在保存这篇论文的本地文件，完成后会自动刷新。',
      } }
    }
    // A delayed read may have opened the marker before the rollback and
    // resumed only after the writer released its lock. A genuine process
    // interruption, in contrast, leaves the same recovery marker on disk.
    if (recheck && job?.state.updatedAt !== state.updatedAt) {
      const current = await readJson<DiskState | undefined>(statePath(state.id), undefined, true)
      if (current?.id === state.id && validRecord(current) && current.updatedAt !== state.updatedAt) {
        return liveState(current, false)
      }
    }
  }
  if (!isRunning(state.stage) || queue.jobs.has(state.id)) return state
  if (await writingElsewhere(state.id).catch(() => true)) {
    return { ...state, stage: 'paused', error: { code: 'ACTIVE_ELSEWHERE',
      message: '另一个应用实例正在处理这篇论文，请在原窗口查看进度，完成后刷新此页。' } }
  }
  // A crash can leave the newly scanned rows on disk with the previous
  // counters. Reconcile only an exact match to this offline scan. A partial
  // or unrelated file still fails the normal cache checks on resume.
  if (pendingScan && state.compileOnly && !state.preview && state.stage === 'segmenting') {
    const rows = await readSavedSegments(state.id).catch(() => null)
    if (rows?.length && segmentDigest(state.id, rows) === pendingScan) {
      state.segmentTotal = state.segmentDone = rows.length
      state.fallbackCount = rows.filter(row => row.status === 'fallback' || row.status === 'failed').length
    }
  }
  return { ...state, stage: 'paused', error: { code: 'INTERRUPTED', message: '上次运行中断，可从已保存的进度继续。' } }
}

export async function getState(id: string): Promise<PaperState | null> {
  const state = await readJson<PaperState | undefined>(statePath(id), undefined, true)
  if (state === undefined) return null
  if (!validRecord(state) || state.id !== id) {
    throw new Error('本地论文记录损坏或与编号、版本不一致，已保留原文件并停止操作。')
  }
  return liveState(state)
}

// A first launch may have no library directory. A disconnected drive or
// unreadable record must not look like an empty history of paid work.
export async function listPaperHistory(): Promise<{
  papers: PaperState[]; unreadable?: number; missing?: true; unavailable?: true
}> {
  let entries
  try {
    entries = await fs.readdir(CACHE_ROOT, { withFileTypes: true })
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { papers: [], missing: true }
      : { papers: [], unavailable: true }
  }
  let unreadable = 0
  const states = await Promise.all(entries.filter(e => e.isDirectory() && /^[a-f0-9]{12}$/.test(e.name))
    .map(async e => {
      try {
        const dir = path.join(CACHE_ROOT, e.name)
        const record = await readJson<DiskState | undefined>(path.join(dir, 'state.json'), undefined, true)
        if (record === undefined) {
          // Empty working directories and a downloaded source alone do
          // not establish a saved translation. Published rows or a backup do.
          const names = await fs.readdir(dir).catch(error => {
            if (error.code === 'ENOENT') return []
            throw error
          })
          if (!names.some(name => /^(?:segments\.json|paper\.pdf|previous(?:-segments)?\.json|previous\.pdf|reset-[a-f0-9]{32}(?:-segments)?\.(?:json|pdf))$/.test(name))) return null
        } else if (validRecord(record) && paperKey(record.id) === e.name) return await liveState(record)
      } catch { /* Do not expose paths, raw records or filesystem errors. */ }
      unreadable++
      return null
    }))
  const papers = states.filter((s): s is PaperState => !!s)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  return unreadable ? { papers, unreadable } : { papers }
}

export async function listPapers(): Promise<PaperState[]> {
  return (await listPaperHistory()).papers
}

const segmentKinds = new Set<Segment['kind']>(['para', 'heading', 'abstract', 'caption', 'item', 'footnote', 'title', 'cell', 'link', 'keywords'])
const tokenKinds = new Set<Segment['tokens'][number]['kind']>(['math', 'cite', 'ref', 'cmd', 'verb', 'comment', 'align', 'other'])

function validSegments(rows: Segment[] | null): rows is Segment[] {
  if (!Array.isArray(rows)) return false
  const ids = new Set<number>()
  const positions = new Set<string>()
  for (const row of rows) {
    if (!row || typeof row.file !== 'string' || !row.file || typeof row.payload !== 'string' ||
        !Number.isSafeInteger(row.id) || row.id < 0 || ids.has(row.id) ||
        !Number.isSafeInteger(row.start) || row.start < 0 || !Number.isSafeInteger(row.end) || row.end <= row.start ||
        !Number.isSafeInteger(row.line) || row.line < 1 || !segmentKinds.has(row.kind) ||
        !Number.isSafeInteger(row.attempts) || row.attempts < 0 ||
        (row.localLabel !== undefined && row.localLabel !== true) ||
        !['pending', 'done', 'fallback', 'failed'].includes(row.status) ||
        [row.origLatex, row.zhPayload, row.zhLatex, row.zhText, row.enText, row.error]
          .some(s => s !== undefined && typeof s !== 'string') ||
        (row.origLatex !== undefined && row.origLatex.length !== row.end - row.start) ||
        !Array.isArray(row.tokens) || row.tokens.some(token => !token || !tokenKinds.has(token.kind) ||
          typeof token.raw !== 'string' || typeof token.display !== 'string')) return false
    const key = row.file + ':' + row.start
    if (positions.has(key)) return false
    positions.add(key)
    ids.add(row.id)
  }
  return true
}

async function readSavedSegments(id: string, saved?: DiskState): Promise<Segment[]> {
  const record = saved ?? await readJson<DiskState | undefined>(statePath(id), undefined, true)
  if (record?.error?.code === 'RESTORE_INTERRUPTED') throw new Error('正在恢复译本，请刷新后重试。')
  const rows = await readJson<Segment[]>(segmentsPath(id), [], true)
  if (!validSegments(rows)) throw new Error('本地 segments.json 中的段落记录损坏或重复，已保留文件并停止操作，避免重复计费。')
  const progress = record?.recentTranslations
  if (record && progress !== undefined) {
    if (record.id !== id || record.segmentTotal !== rows.length || record.preview || record.compileOnly ||
        !['translating', 'paused', 'failed'].includes(record.stage) || !progress || !validSegments(progress.rows)) {
      throw new Error('翻译断点不完整，已停止操作并保留已保存的段落。')
    }
    return recoveredRows(id, rows, progress)
  }
  return rows
}

// Only the writer may consolidate a former process's checkpoint. Finish
// before replacing the state with "queued" or saving a restore snapshot.
async function recoverInterruptedProgress(id: string) {
  const record = await readJson<DiskState | undefined>(statePath(id), undefined, true)
  if (!record || record.recentTranslations === undefined) return
  const rows = await readSavedSegments(id, record)
  const { recentTranslations, ...clean } = record
  const ready = readyToConsolidate(id, recentTranslations, rows)
  if (ready.next !== recentTranslations.next) {
    await writeJson(statePath(id), { ...clean, recentTranslations: ready })
  }
  await writeJson(segmentsPath(id), rows)
  await writeJson(statePath(id), clean)
}

// A restore can replace a file and then roll it back under the same timestamp.
// Invalidate even reads that started before the swap and finish after rollback.
// Readers do not enter the job queue or delay an unrelated paper.
export async function duringPaperRead<T>(id: string, read: (stale: () => boolean) => Promise<T>) {
  const readers = queue.reads ??= new Set()
  const guard = { id, stale: queue.restoringId === id }
  readers.add(guard)
  try { return await read(() => guard.stale) }
  finally { readers.delete(guard) }
}

// An external restore can roll back to the very same updatedAt. Its
// rollback copy has a different file ID, even with identical JSON bytes.
async function stateIdentity(id: string) {
  try {
    const file = await fs.stat(statePath(id), { bigint: true })
    return [file.dev, file.ino, file.birthtimeNs].join(':')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return ''
  }
}

export function getSegments(id: string) {
  return duringPaperRead(id, async stale => {
    const before = queue.jobs.has(id) ? undefined : await stateIdentity(id)
    const rows = await readSavedSegments(id)
    if (stale() || (before !== undefined && before !== await stateIdentity(id))) {
      throw new Error('译本正在更新，请刷新后重试。')
    }
    return rows
  })
}

function newState(id: string): PaperState {
  const now = new Date().toISOString()
  const parsed = parseRecordId(id)!
  return {
    id, preview: parsed.preview || undefined, preservePages: parsed.preservePages || undefined,
    meta: { id: parsed.id, version: parsed.version }, stage: 'queued',
    segmentTotal: 0, segmentDone: 0, compileRounds: 0,
    warnings: [], createdAt: now, updatedAt: now,
  }
}

// 串行完成 “查重 → 保存 → 加入队列”，避免双击或多个页面同时提交时启动两次。
function submit<T>(id: string, fn: () => Promise<T>) {
  const run = async () => {
    queue.submittingId = id
    try {
      const prior = queue.jobs.get(id)
      if (prior?.finishing) await prior.finished
      return await fn()
    }
    finally { delete queue.publication; delete queue.submittingId }
  }
  const next = queue.submitting.then(run, run)
  queue.submitting = next.catch(() => {})
  return next
}

// All mutations enter through submit(). Between reading the state and
// acquiring the per-record writer another process may have committed a job.
// Recheck before touching a backup, clearing a draft or using a credential.
async function modify<T>(state: PaperState, run: () => Promise<T>) {
  const release = await acquireWriter(state.id)
  try {
    const current = await getState(state.id)
    const changed = state.stage === 'queued' ? !!current :
      current?.updatedAt !== state.updatedAt || current.stage !== state.stage
    if (changed) throw new Error('论文状态已更新，请刷新后再操作。')
    if (current?.stage === 'paused' || current?.stage === 'failed') await recoverInterruptedProgress(state.id)
    return await run()
  } finally {
    const job = queue.jobs.get(state.id)
    if (job) job.release = release
    else await release()
  }
}

// A restore can replace rows and then roll them back without changing the
// saved revision. Never export an intermediate copy in that window.
export function getExportSegments(id: string) {
  return submit(id, () => getSegments(id))
}

export async function enqueue(input: string, preview = false, preservePages = false, settingsRevision?: string) {
  const parsed = parseArxivId(input)
  if (!parsed) throw new Error('请输入有效的 arXiv 编号或链接，例如 2501.14787 或 https://arxiv.org/abs/2501.14787。')
  const arxiv = paperId(parsed.id, parsed.version)
  const id = recordId(arxiv, preview, preservePages)
  return submit(id, async () => {
    const existing = await getState(id)
    const otherId = recordId(arxiv, preview, !preservePages)
    if (existing) {
      if (!preview && existing.error?.code === 'PDF_ALREADY_TRANSLATED' && !existing.segmentDone) {
        const own = await getSegments(id).catch(() => null)
        if (own && !own.some(hasTranslation) && !await hasSavedSentences(existing, own)) {
          const other = await translatedPdf(otherId, path.join(srcDirOf(id), 'original.pdf'))
          if (other) return { id: other.id, state: other }
        }
      }
      return { id, state: existing }
    }
    if (preview && preservePages) {
      const automatic = await getState(otherId).catch(() => null)
      if (automatic?.pdfSource) return { id: automatic.id, state: automatic }
    }
    // A missing state file does not mean an empty library entry. A new
    // translation here would erase paid work before making its first call.
    if (!preview) {
      const files = await fs.readdir(paperDirOf(id)).catch(err => {
        if (err.code !== 'ENOENT') throw err
        return [] as string[]
      })
      if ([segmentsPath, pdfPathOf, backupPath, backupSegmentsPath, backupPdfPath]
        .some(file => files.includes(path.basename(file(id)))) ||
        files.some(file => /^reset-[a-f0-9]{32}(?:-segments)?\.(?:json|pdf)$/.test(file) ||
          /^sentences-[a-f0-9]{24}\.json$/.test(file))) {
        throw new Error('此论文已有缓存，但缺少任务记录。已保留原文件并停止提交，避免重复计费。')
      }
      // A formal job reuses its own source before a preview. If the preview
      // will supply the PDF, its original bytes can identify an existing
      // translation before we create a second record or request credentials.
      if (!files.includes(path.basename(srcDirOf(id)))) {
        const trial = await getState(recordId(arxiv, true, preservePages)).catch(() => null)
        if (preservePages || trial?.pdfSource) {
          const original = trial?.pdfSource ? path.join(srcDirOf(trial.id), 'original.pdf') : undefined
          const other = await translatedPdf(otherId, original)
          if (other) return { id: other.id, state: other }
        }
      }
    }
    return { id, state: await schedule(newState(id), 'reset', undefined, settingsRevision) }
  })
}

type RestoreUndo = { target?: string; replaced: string }
type Snapshot = SavedState & { integrity?: { segments: string; pdf?: string }; restoreUndo?: RestoreUndo }

class InvalidPdf extends Error {}

async function pdfDigest(file: string, original = false) {
  const hash = createHash('sha256')
  let first = true
  let tail = Buffer.alloc(0)
  for await (const block of createReadStream(file)) {
    if (first && block.subarray(0, 5).toString() !== '%PDF-') throw new InvalidPdf('旧版 PDF 格式异常。')
    hash.update(block)
    if (original) tail = block.length >= 65536 ? block.subarray(-65536) : Buffer.concat([tail, block]).subarray(-65536)
    first = false
  }
  if (first) throw new InvalidPdf('旧版 PDF 为空。')
  if (original && !tail.includes('%%EOF')) throw new InvalidPdf('原始 PDF 不完整。')
  return hash.digest('hex')
}

function hasTranslation(row: Segment) {
  return row.kind !== 'cell' && row.status === 'done' && !!row.zhPayload?.trim()
}

// Offline builds leave pending passages in English. Use the same test before
// replacing a resumable draft and when deciding whether to assemble the PDF.
function canAssembleTranslation(rows: Segment[]) {
  if (!rows.some(row => row.kind !== 'cell' && row.zhPayload)) return false
  const body = rows.filter(row => row.kind === 'para' || row.kind === 'abstract')
  return body.some(row => row.zhPayload) || !body.some(row => row.status === 'pending' || row.status === 'fallback')
}

// Only inspect the other mode. A missing or damaged sibling record must
// neither block a valid task nor supply cached rows to its compilation.
async function translatedPdf(id: string, original?: string, digest?: string) {
  try {
    const state = await getState(id)
    if (!state?.pdfSource || state.preview) return
    const rows = await getSegments(id)
    if (rows.length !== state.segmentTotal || (!rows.some(hasTranslation) && !await hasSavedSentences(state, rows))) return
    const info = await pdfSourceInfo(srcDirOf(id))
    if (!info || info.stats.pages !== state.pdfSource.pages || info.stats.textPages !== state.pdfSource.textPages) return
    if (original) {
      if (!digest && !(await fs.lstat(original)).isFile()) return
      if ((digest ?? await pdfDigest(original, true)) !== info.digest) return
    }
    return state
  } catch {
    return
  }
}

function snapshotPaths(id: string, key?: string) {
  if (key === undefined) return [backupPath(id), backupSegmentsPath(id), backupPdfPath(id)]
  if (typeof key !== 'string' || !/^[a-f0-9]{32}$/.test(key)) throw new Error('旧译本备份编号无效。')
  const stem = path.join(paperDirOf(id), 'reset-' + key)
  return [stem + '.json', stem + '-segments.json', stem + '.pdf']
}

// The previous state is the commit record for the segment and PDF copies.
// Older snapshots lack digests, but must still match the task and be complete.
async function readSnapshot({ id, resetBackup }: SavedState) {
  const [manifest, segments, pdf] = snapshotPaths(id, resetBackup)
  const saved = await readJson<Snapshot | null>(manifest, null, true)
  const rows = await readJson<Segment[]>(segments, [], true)
  const stages = resetBackup ? ['done', 'degraded', 'paused', 'failed'] : ['done', 'degraded']
  if (!validRecord(saved) || saved.id !== id || !stages.includes(saved.stage) ||
      (resetBackup && (!saved.integrity || saved.resetBackup === resetBackup)) ||
      (saved.restoreUndo !== undefined && (!resetBackup || !saved.restoreUndo ||
        typeof saved.restoreUndo.replaced !== 'string' || !/^[a-f0-9]{64}$/.test(saved.restoreUndo.replaced) ||
        (saved.restoreUndo.target !== undefined && (typeof saved.restoreUndo.target !== 'string' ||
          !/^[a-f0-9]{32}$/.test(saved.restoreUndo.target) || saved.restoreUndo.target === resetBackup)))) ||
      (saved.stage === 'done') !== !!saved.pdfPath || (saved.pdfPath && saved.pdfPath !== 'paper.pdf') ||
      !validSegments(rows) || !rows.length || rows.length !== saved.segmentTotal ||
      (saved.integrity && (!!saved.integrity.pdf !== !!saved.pdfPath || segmentDigest(id, rows) !== saved.integrity.segments))) {
    throw new Error('旧译本记录或段落不完整，已停止恢复并保留现有文件。')
  }
  const { integrity, restoreUndo } = saved
  const previous = readableRecord(saved)
  if (previous.pdfPath) {
    const digest = await pdfDigest(pdf).catch(() => null)
    if (!digest || (integrity && digest !== integrity.pdf)) {
      throw new Error('旧译本 PDF 缺失或与备份不符，已保留当前译文和备份。')
    }
  }
  return { previous, rows, pdf, restoreUndo }
}

async function clearSnapshot(id: string, key?: string) {
  await Promise.all(snapshotPaths(id, key)
    .map(file => fs.rm(file, { force: true }).catch(() => {})))
}

async function writeSnapshot(state: SavedState, rows: Segment[], key?: string, restoreUndo?: RestoreUndo) {
  const { id } = state
  const [manifest, segments, pdfFile] = snapshotPaths(id, key)
  if (!rows.length || rows.length !== state.segmentTotal) throw new Error('当前译文与段落记录不符，已保留原文件并停止备份。')
  const snapshot: Snapshot = { ...state, restoreUndo }
  try {
    let pdf: string | undefined
    if (state.stage === 'done' && state.pdfPath && await fs.stat(pdfPathOf(id)).catch(err => {
      if (err.code !== 'ENOENT') throw err
      return null
    })) {
      await copyFileAtomic(pdfPathOf(id), pdfFile)
      try {
        pdf = await pdfDigest(pdfFile)
      } catch (error) {
        // A damaged output can be rebuilt from the translations. Never
        // ignore a real I/O error or accept a corrupt backup for restoration.
        if (!(error instanceof InvalidPdf)) throw error
        snapshot.warnings = [...snapshot.warnings, '旧 PDF 已损坏，仅保存译文。请免费重新编译。']
      }
    }
    if (!pdf) {
      if (snapshot.stage === 'done') snapshot.stage = 'degraded'
      snapshot.pdfPath = undefined
      snapshot.layout = undefined
      await fs.rm(pdfFile, { force: true })
    }
    snapshot.integrity = { segments: segmentDigest(id, rows), pdf }
    await writeJson(segments, rows)
    await writeJson(manifest, snapshot)
  } catch (error) {
    if (key) await clearSnapshot(id, key)
    throw error
  }
}

async function saveCheckpoint(state: SavedState, rows: Segment[], restoreUndo?: RestoreUndo) {
  const key = randomUUID().replaceAll('-', '')
  await writeSnapshot(state, rows, key, restoreUndo)
  return key
}

// At most one recent correction, one later complete translation and one
// later partial translation. Never retire the separate original backup.
async function resetCheckpoint(state: SavedState, rows: Segment[]) {
  const rank = (s: SavedState, data: Segment[]) => data.some(r => r.reviewed && r.zhPayload) ? 3
    : s.stage === 'done' || s.stage === 'degraded' ? 2 : 1
  const priority = rank(state, rows)
  const snapshot = { ...state }
  const retired: string[] = []
  while (snapshot.resetBackup) {
    if (retired.includes(snapshot.resetBackup) || retired.length >= 3) {
      throw new Error('旧译本备份顺序异常，已保留原文件并停止重译。')
    }
    const cached = await readSnapshot(snapshot)
    // Rebuilding the exact draft just restored must not discard its undo
    // step, even if both drafts have the same priority (e.g. two edits).
    if (cached.restoreUndo && cached.restoreUndo.replaced === segmentDigest(state.id, rows)) break
    if (rank(cached.previous, cached.rows) > priority) break
    retired.push(snapshot.resetBackup)
    snapshot.resetBackup = cached.previous.resetBackup
    snapshot.previousAvailable = cached.previous.previousAvailable
  }
  return { key: await saveCheckpoint(snapshot, rows), retired }
}

// Restoring spans three independently published files. Pin the originals
// until the state commit succeeds. A rename can roll them back even when
// the failed write exhausted the free disk space.
async function restoreSnapshot(current: SavedState) {
  const { id, resetBackup } = current
  const { previous, rows, pdf, restoreUndo } = await readSnapshot(current)
  const dir = await fs.mkdtemp(path.join(paperDirOf(id), 'restore-'))
  const undo: Array<() => Promise<void>> = []
  let undoKey: string | undefined
  let revision = current.updatedAt
  let clean = true
  async function replace(file: string, publish: () => Promise<void>) {
    const copy = path.join(dir, path.basename(file))
    let existed = true
    // A separate copy of the small manifest also invalidates readers
    // in another process if we have to undo the swap.
    if (file === statePath(id)) await fs.copyFile(file, copy)
    else try {
      await fs.link(file, copy)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') existed = false
      else await fs.copyFile(file, copy)
    }
    await publish()
    undo.push(() => existed ? renameWithRetry(copy, file) : fs.rm(file, { force: true }))
  }
  try {
    if (current.error?.code === 'RESTORE_INTERRUPTED') {
      // An undo marker points to the edits that must be recovered first.
      // A plain marker already points directly at the requested snapshot.
      if (resetBackup && !current.restoringTarget) {
        previous.resetBackup = restoreUndo?.target
        previous.previousAvailable = true
      }
    } else {
      const active = await readSavedSegments(id)
      const prior = new Map(rows.map(row => [row.file + ':' + row.start, row]))
      const gained = active.some(row => {
        if (!row.zhPayload) return false
        const old = prior.get(row.file + ':' + row.start)
        if (row.reviewed) return !old?.reviewed || row.zhPayload !== old.zhPayload || !sameSource(old, row, true)
        // A free rebuild can expose missing text, followed by a paid retry.
        // A PDF-only fallback still has the paid reply in zhPayload.
        return (row.status === 'done' || row.status === 'fallback') && row.attempts > 0 &&
          !old?.zhPayload && (!old || sameSource(old, row, true))
      })
      // Identical pending rows can point to different sets of paid replies.
      // Restoring another edition must not strand the newer sentence file.
      const otherEdition = (current.sentenceEpoch ?? current.createdAt) !== (previous.sentenceEpoch ?? previous.createdAt)
      const partial = otherEdition && await hasSavedSentences(current, active).catch(() => true)
      if ((gained || partial) && (!restoreUndo || restoreUndo.replaced !== segmentDigest(id, active))) {
        // Keep edits and newly translated content even for partial checkpoints.
        // Insert the undo step ahead of any older versions. Consuming that
        // step without further edits must not create a two-version cycle.
        undoKey = await saveCheckpoint({
          ...current, resetBackup: previous.resetBackup, previousAvailable: !!previous.previousAvailable,
        }, active, { target: resetBackup, replaced: segmentDigest(id, rows) })
        previous.resetBackup = undoKey
        previous.previousAvailable = true
      }
      // Even a restore with no new edits can be interrupted between two
      // renames. Publish the recovery pointer before either file changes.
      revision = nextRevision(revision)
      queue.publication = { id, revision }
      await replace(statePath(id), () => writeJson(statePath(id), {
        ...current, resetBackup: undoKey ?? resetBackup, restoringTarget: !undoKey || undefined,
        publishingFrom: current.updatedAt,
        stage: 'failed', compileOnly: true, segmentDone: 0, segmentTotal: 0,
        pdfPath: undefined, layout: undefined, updatedAt: revision,
        error: { code: 'RESTORE_INTERRUPTED', message: undoKey
          ? '上次恢复中断。请先点击“恢复上次译本”找回译文和校对内容，之后仍可恢复更早的备份。'
          : '上次恢复中断。请点击“恢复上次译本”继续恢复，不会调用翻译接口。' },
      }))
    }
    await replace(segmentsPath(id), () => writeJson(segmentsPath(id), rows))
    if (previous.pdfPath) await replace(pdfPathOf(id), () => copyFileAtomic(pdf, pdfPathOf(id)))
    await saveState(previous, revision)
  } catch {
    // Roll back the state last. If a file cannot be restored, keep the
    // interruption marker pointing at the still-intact corrections.
    for (const revert of undo.reverse()) {
      try { await revert() }
      catch { clean = false; break }
    }
    if (!clean) throw new Error('恢复未完成，已在论文缓存的 ' + path.basename(dir) + ' 目录保留未能回滚的文件。')
    if (undoKey) await clearSnapshot(id, undoKey)
    throw new Error('恢复写入失败，已保留当前译本和备份。请检查磁盘空间或文件占用后重试。')
  } finally {
    if (clean) await rmrf(dir).catch(() => {})
  }
  await clearSnapshot(id, resetBackup)
  return previous
}

export type PaperAction = 'reset' | 'resume' | 'recompile' | 'pause' | 'restore'

// 本机命令行在独立进程运行，直接等队列完成落盘和快照清理。
// 这样下一份样张不会和上一份争用 state.json 或临时 PDF。
export async function recompileCachedPaper(id: string) {
  await paperAction(id, 'recompile')
  await queue.tail
  return getState(id)
}

export async function paperAction(id: string, action: PaperAction, expectedUpdatedAt?: string, settingsRevision?: string) {
  // Pause signals the current worker only. Waiting for an unrelated export
  // or snapshot could allow more paid requests, or target a later run.
  if (action === 'pause') {
    const job = queue.jobs.get(id)
    if (job?.state.stage !== 'translating' || job.finishing) throw new Error('任务已离开翻译阶段。')
    job.controller.abort(new TranslationError('PAUSED', '翻译已暂停，已完成的段落会保留。'))
    return job.state
  }
  return submit(id, async () => {
    if (queue.jobs.has(id)) throw new Error('这篇论文已在队列中。')
    const state = await getState(id)
    if (!state || state.id !== id || !parseRecordId(id)) throw new Error('未找到该论文。')
    // Compare inside the serialized submission, before saving a snapshot,
    // clearing rows or issuing requests. A pause targets the live job above.
    if (expectedUpdatedAt !== undefined && state.updatedAt !== expectedUpdatedAt) {
      throw new Error('论文状态已更新，请刷新后再操作。')
    }
    if (action === 'restore') {
      if (!state.previousAvailable) throw new Error('没有可恢复的旧译本。')
      queue.restoringId = id
      for (const read of queue.reads ?? []) if (read.id === id) read.stale = true
      try { return await modify(state, () => restoreSnapshot(state)) }
      finally { delete queue.restoringId }
    }
    if (state.error?.code === 'RESTORE_INTERRUPTED') throw new Error('请先恢复上次译本，再执行其他操作。')
    return schedule(state, action, undefined, settingsRevision)
  })
}

async function readSources(dir: string) {
  const files = await listFiles(dir)
  const sources = new Map<string, string>()
  for (const rel of files.filter(shouldTranslateFile)) {
    sources.set(rel, decodeTex(await fs.readFile(path.join(dir, rel))))
  }
  return { files, sources }
}

// A valid main file alone cannot establish that the old manuscript is
// still present. Check the source map, never open a path from cached rows.
function requireChapters(files: string[], sources: ReadonlyMap<string, string>) {
  if (files.some(file => missingChapter(sources.get(file)))) {
    throw new Error('部分章节源码缺失或为空，操作已停止。可继续阅读和导出已保存的译文，请恢复同一版本的原始章节后重试。')
  }
}

async function reviewData(id: string, updatedAt: unknown) {
  const state = await getState(id)
  const job = queue.jobs.get(id)
  if (job?.finishing) await job.finished
  if (!state || state.id !== id || !parseRecordId(id) || state.preview ||
      (state.stage !== 'done' && state.stage !== 'degraded') || queue.jobs.has(id)) {
    throw new Error('只能校对已完成的正式译本。')
  }
  if (typeof updatedAt !== 'string' || updatedAt !== state.updatedAt) {
    throw new Error('译本已更新，请刷新后重新核对。')
  }
  const rows = await getSegments(id)
  if (!Array.isArray(rows) || !rows.length || rows.length !== state.segmentTotal) {
    throw new Error('缓存译文缺失或不完整，已保留原文件。')
  }
  return { state, rows }
}

export async function getReviewText(id: string, updatedAt: unknown, segmentId: number) {
  const { rows } = await reviewData(id, updatedAt)
  const row = rows.find(r => r.id === segmentId)
  if (!row) throw new Error('未找到指定段落。')
  return editInfo(row)
}

/** This check never reads API settings, queues work or updates a file. The
 * paid path independently rechecks the exact revision and source positions. */
export async function retryPlan(id: string, updatedAt: unknown): Promise<RetryPlan> {
  const { state, rows } = await reviewData(id, updatedAt)
  const dir = srcDirOf(id)
  const main = await findCachedMain(dir)
  if (!main) throw new Error('未找到论文源码，无法检查待补译段落。')
  const { sources } = await readSources(dir)
  requireChapters([...new Set(rows.map(row => row.file))], sources)
  const byFile = prepareSegments(sources, rows, { ...state.meta }, main.rel)
  const scanned = documentOrder(main.rel, sources, [...byFile.values()].flat())
  const delta = matchLocalScan(rows, scanned, sources, false, legacyInput(state, main.rel))
  if (!delta) throw new Error('源码或已有译文发生变化，无法直接补译。请核对原稿后免费重新编译。')
  const old = new Map(rows.map(r => {
    const prior = afterTableRule(r, sources.get(r.file) ?? '') ?? r
    return [prior.file + ':' + prior.start, prior]
  }))
  let preserved = repairCachedCalls(rows, scanned), localized = 0, remaining = 0
  for (const row of scanned) {
    const prior = old.get(row.file + ':' + row.start)
    if (row.status === 'pending') remaining++
    if (strayCodeText(row) || (prior && prior.status !== 'done' && !row.zhPayload &&
        row.status === 'done' && (codeLabel(row.origLatex ?? '') || row.kind === 'cell' && modelSettingLabel(row.origLatex ?? '')))) preserved++
    if (row.zhPayload && !prior?.zhPayload) localized++
  }
  const refresh = !!(preserved || localized || delta.added || delta.removed ||
    remaining !== (state.fallbackCount ?? 0) || rows.some((r, i) => !sameSource(r, scanned[i]) ||
      (r.status === 'done' && scanned[i].status === 'pending')))
  const latest = await getState(id)
  if (latest?.updatedAt !== state.updatedAt || latest.stage !== state.stage ||
      queue.restoringId === id || queue.jobs.has(id)) {
    throw new Error('译本已更新，请刷新后重新核对。')
  }
  return { updatedAt: state.updatedAt, refresh, preserved, localized, added: delta.added, remaining }
}

export async function reviewPaper(id: string, updatedAt: unknown, edits: unknown, validateOnly: boolean | 'draft') {
  return submit(id, async () => {
    const { state, rows } = await reviewData(id, updatedAt)
    if (validateOnly === 'draft') return { checked: checkedDraft(rows, edits) }
    const changes = correctedRows(rows, edits)
    if (validateOnly) return { checked: changes.map(r => ({ id: r.id, zh: r.zhText })) }
    const review = { digest: segmentDigest(id, rows), changes }
    return { state: await schedule(state, 'recompile', review) }
  })
}

// Consent to retry a displayed set of failures does not cover new source
// material, stale offsets or a lost cache. Check before changing the record
// and again when a queued job reaches the translation step.
function checkResume(check: ResumeCheck, cached: Segment[], scanned: Segment[]) {
  const mismatch = () => new Error('源码或段落匹配关系已变化，已停止补译。请先免费重新编译，核对待补译段落。')
  if (check.rows !== cached.length) throw mismatch()
  if (!check.rows) return
  if (cached.length !== scanned.length) throw mismatch()
  let pending = 0
  for (const [i, row] of scanned.entries()) {
    const old = cached[i]
    if (!sameSource(old, row)) throw mismatch()
    if (row.status !== 'pending') continue
    if (old.zhPayload || !(old.status === 'fallback' || old.status === 'failed' ||
        (check.interrupted && old.status === 'pending'))) throw mismatch()
    pending++
  }
  if (check.fill !== undefined && (pending > check.fill || (!check.interrupted && pending !== check.fill))) throw mismatch()
}

function legacyInput(state: PaperState, main: string) {
  return (state.scanRevision ?? 0) < PATH_SCAN_REVISION ? main : undefined
}

function applyReview(id: string, review: ReviewPlan, cached: Segment[], scanned: Segment[],
  sources: Map<string, string>, legacyMain?: string) {
  // The queue may be busy for a long time. Pin the entire set of input
  // files, including newly detected captions that had no old segment ID.
  const digest = createHash('sha256')
  for (const name of [...sources.keys()].sort()) digest.update(JSON.stringify([name, sources.get(name)]))
  const sourceDigest = digest.digest('hex')
  review.sources ??= sourceDigest
  if (review.digest !== segmentDigest(id, cached) || review.sources !== sourceDigest ||
      !matchLocalScan(cached, scanned, sources, false, legacyMain)) {
    throw new Error('源码或译文缓存已变化。请先免费重新编译，再校对新版本。')
  }
  const current = new Map(scanned.map(row => [row.file + ':' + row.start, row]))
  for (const edit of review.changes) {
    const field = afterTableRule(edit, sources.get(edit.file) ?? '')
    let change = field ?? edit
    const row = current.get(change.file + ':' + change.start)
    if (!row || !sameSource(change, row, true)) throw new Error('找不到与校对内容匹配的段落，已停止写入。')
    if (field) {
      // The old correction also carried the rule tokens. Validate again
      // against the visible cell so its replacement cannot duplicate them.
      change = correctedRows([row], [{ id: row.id, text: field.zhPayload }])[0]
    }
    delete row.localLabel
    Object.assign(row, { zhPayload: change.zhPayload, zhText: change.zhText, zhLatex: change.zhLatex,
      status: 'done', reviewed: true, error: undefined })
  }
}

function sentenceStore(state: SavedState) {
  return openSentenceProgress(paperDirOf(state.id), state.id, state.sentenceEpoch ?? state.createdAt, state.translation!.model)
}

// A paid reply can consist of good sentences without a single finished
// paragraph. Honor only the matching edition, model and source rows.
async function hasSavedSentences(state: SavedState, rows: Segment[]) {
  if (!state.translation || state.preview || !rows.length || rows.length !== state.segmentTotal) return false
  const progress = await sentenceStore(state)
  return rows.some(row => !row.zhPayload && progress.has(row))
}

async function schedule(state: SavedState, action: 'reset' | 'resume' | 'recompile', review?: ReviewPlan, settingsRevision?: string) {
  return modify(state, () => scheduleLocked(state, action, review, settingsRevision))
}

async function scheduleLocked(state: SavedState, action: 'reset' | 'resume' | 'recompile', review?: ReviewPlan, settingsRevision?: string) {
  const id = state.id
  if (!validRecord(state)) throw new Error('论文任务或版本与缓存不一致，已停止。')
  const compileOnly = action === 'recompile'
  if (review && (!compileOnly || state.preview)) throw new Error('校对只能在正式译本上离线运行。')
  const previous = state.stage === 'done' || state.stage === 'degraded'
  const partialCompile = compileOnly && !state.preview && !state.compileOnly && !previous
  const original = review || partialCompile || ((action === 'reset' || state.preview) && state.stage !== 'queued')
    ? structuredClone(state) : undefined
  const resuming = !state.preview && action === 'resume'
  if (resuming && state.compileOnly && !previous) throw new Error('上次离线编译未完成，请使用免费重新编译。')
  if (resuming && previous && !state.fallbackCount) throw new Error('没有待补译的段落。如需更新 PDF，请免费重新编译。')
  const activeSettings = !state.preview && !compileOnly ? await getSettings() : undefined
  const stale = '翻译设置已更改，本次未发送翻译请求。请刷新页面，确认当前模型和账户后再提交。'
  if (activeSettings && settingsRevision !== undefined && activeSettings.revision !== settingsRevision) throw new Error(stale)
  const settings = activeSettings ? parseSettings({ ...activeSettings }) : state.preview ? undefined : state.translation
  // Pin only an in-memory fingerprint. Neither it nor the key belongs in
  // PaperState, progress events, snapshots or any other persisted record.
  let keyDigest: string | undefined
  if (!compileOnly && settings?.provider === 'deepseek') {
    const key = await getDeepSeekKey()
    // A key or model can change while Windows is decrypting the key.
    // Catch this before taking a snapshot or altering an existing paper.
    if ((await getSettings()).revision !== activeSettings?.revision) throw new Error(stale)
    checkKey(key)
    keyDigest = createHash('sha256').update(key).digest('hex')
  }
  await ensureDir(paperDirOf(id))
  const rows = state.preview ? [] : await getSegments(id)
  if (compileOnly && !state.preview && !state.segmentDone && !rows.some(hasTranslation)) {
    throw new Error('还没有缓存译文，无法离线重新编译。')
  }
  if (partialCompile && !rows.some(row => row.kind !== 'cell' && row.zhPayload)) {
    throw new Error('还没有可排版的中文译文。请先继续翻译。')
  }
  const hasProgress = state.segmentDone || state.fallbackCount || state.usage?.requests
  if (!state.preview && (previous || compileOnly || (resuming && (hasProgress || state.segmentTotal))) &&
      (!Array.isArray(rows) || !rows.length || rows.length !== state.segmentTotal)) {
    throw new Error('缓存译文缺失或不完整，已保留原记录并停止操作，避免重复计费。')
  }
  // The first scan is published before its counters. Conversely, a reset
  // clears the counters before clearing the old rows. Only a pristine scan
  // is safe in this window, even when both models have the same name.
  const firstScan = resuming && !state.segmentTotal && rows.length > 0
  // A completed row can reach disk before segmentDone or usage is updated.
  if (resuming && !firstScan && state.translation &&
      (settings?.model !== state.translation.model || settings.provider !== state.translation.provider)) {
    // The first paid reply may have completed only part of one paragraph.
    if (state.segmentDone || rows.some(row => row.zhPayload) || await hasSavedSentences(state, rows)) {
      throw new Error('当前模型与原任务不同。请切回原模型继续，或使用当前模型重新翻译全文。')
    }
  }
  const resume = resuming ? {
    rows: rows.length, digest: segmentDigest(id, rows), fill: state.fallbackCount || undefined, interrupted: !previous,
  } : undefined
  // Legacy text-only exports have no TeX chapters. An explicit full
  // reset can still download those papers after securing their backup.
  const requiredSources = [...new Set(rows.map(row => row.file).filter(shouldTranslateFile))]
  if (requiredSources.length || resume?.rows || review || (compileOnly && !state.preview)) {
    const dir = srcDirOf(id)
    const main = await findCachedMain(dir)
    if (!main) throw new Error(compileOnly ? '没有找到本地论文源码，无法离线重新编译。' :
      '已有译文，但缺少原始源码。操作已停止，避免重新下载后重复计费。')
    const { sources } = await readSources(dir)
    requireChapters(requiredSources, sources)
    await checkedOriginal(state, dir, sources.get(main.rel))
    if (resume || review || partialCompile) {
      const byFile = prepareSegments(sources, firstScan ? [] : rows, { ...state.meta }, main.rel)
      const scanned = documentOrder(main.rel, sources, [...byFile.values()].flat())
      if (partialCompile && !canAssembleTranslation(scanned)) {
        throw new Error('还没有可排版的中文正文。已保留原进度，请先继续翻译。')
      }
      if (firstScan && resume?.digest !== segmentDigest(id, scanned)) {
        throw new Error('任务重置或首次切段时中断，已有缓存与初始段落不符。已保留原文件，请恢复旧译本或重新翻译。')
      }
      if (resume) checkResume(resume, rows, scanned)
      if (review) applyReview(id, review, rows, scanned, sources, legacyInput(state, main.rel))
    }
  }
  let retired: string[] = []
  if (!state.preview && previous && !state.previousAvailable) {
    await writeSnapshot(state, rows)
    state.previousAvailable = true
  } else if ((action === 'reset' || partialCompile) && !state.preview && (
    rows.some(row => row.zhPayload && (row.reviewed || row.attempts || row.kind !== 'cell')) ||
    // Explicit retranslation still works if a sentence file was damaged.
    // Keep that edition reachable along with its original usage record.
    await hasSavedSentences(state, rows).catch(() => true))) {
    // Do not replace an older backup or an interrupted paid checkpoint.
    // Empty retries leave the latest useful translation at the head.
    const checkpoint = await resetCheckpoint(state, rows)
    state.resetBackup = checkpoint.key
    retired = checkpoint.retired
    state.previousAvailable = true
  }
  const fresh = action === 'reset' || state.preview
  if (fresh) {
    state.segmentDone = state.segmentTotal = 0
    if (!state.preview) state.sentenceEpoch = randomUUID().replaceAll('-', '')
    delete state.meta.titleZh
    delete state.meta.abstractZh
    delete state.usage
  }
  Object.assign(state, {
    translation: settings, stage: 'queued', compileOnly, compileRounds: 0,
    error: undefined, pdfPath: undefined, layout: undefined, warnings: [], notes: [], fallbackCount: resume?.fill ?? 0, pdfFallbackCount: 0,
  })
  const checkPdfDuplicate = !state.preview && !compileOnly && !state.previousAvailable && !hasProgress
  const job: Job = { state, controller: new AbortController(), resume, review, keyDigest, glossary: activeSettings?.glossary, checkPdfDuplicate, requiredSources }
  queue.jobs.set(id, job)
  let committed = false
  try {
    // The state file is the crash recovery point. The queued event must
    // wait for the row file too, so it can never announce unsaved edits.
    state.updatedAt = nextRevision(state.updatedAt)
    if (original) queue.publication = { id, revision: state.updatedAt }
    await writeJson(statePath(id), original ? { ...state, publishingFrom: original.updatedAt } : state)
    committed = true
    if (review && original) {
      // A queued compile can wait behind a long paper. Acknowledge "保存"
      // only after the edits are durable, even if the app exits mid-queue.
      // Keep the old snapshot untouched and revalidate again when dequeued.
      const changes = new Map(review.changes.map(row => [row.id, row]))
      const corrected = rows.map(row => changes.get(row.id) ?? row)
      review.digest = segmentDigest(id, corrected)
      try {
        await writeJson(segmentsPath(id), corrected)
      } catch {
        throw new Error('校对未保存，原文和译文仍在。请检查磁盘空间或文件占用。')
      }
    }
    if (fresh) await writeJson(segmentsPath(id), [])
  } catch (error) {
    queue.jobs.delete(id)
    if (original) {
      // A failed atomic row replacement leaves the original rows in place.
      // Keep the linked checkpoint if publishing the rollback also fails.
      if (committed) {
        try {
          await writeJson(statePath(id), original)
        } catch {
          delete queue.publication
          const interrupted = await getState(id)
          if (interrupted) emit(interrupted)
          throw new Error('未能完成写入，已保留原有段落和恢复记录。请检查磁盘空间后刷新。')
        }
        emit(original)
      }
      if (state.resetBackup && state.resetBackup !== original.resetBackup) await clearSnapshot(id, state.resetBackup)
    } else if (committed) {
      const interrupted = await getState(id)
      if (interrupted) emit(interrupted)
    }
    throw error
  }
  delete queue.publication
  emit(state)
  // Only the queued state and the empty row set together commit a reset.
  for (const key of retired) await clearSnapshot(id, key)
  const start = async () => {
    try {
      await runPipeline(job)
    } catch {
      // 只有连失败状态都无法写盘时才会到达这里，仍需放行下一个任务。
      state.stage = 'failed'
      state.error = { code: 'STORAGE', message: '写入任务状态失败，请检查缓存目录与可用空间。' }
      job.terminal = state
    } finally {
      await job.release?.()
      queue.jobs.delete(id)
      if (job.terminal) emit(job.terminal)
    }
  }
  job.finished = queue.tail = queue.tail.then(start, start)
  return { ...state }
}

async function runPipeline({ state, controller, resume, review, keyDigest, glossary, checkPdfDuplicate, requiredSources }: Job): Promise<void> {
  const id = state.id
  const signal = controller.signal
  const srcDir = srcDirOf(id)
  const buildDir = buildDirOf(id)
  const parsed = parseRecordId(id)
  const version = state.meta.version ?? parsed?.version
  let recent: RecentTranslations | undefined
  let releasePdf: (() => Promise<void>) | undefined

  const update = async (patch: Partial<PaperState>) => {
    Object.assign(state, patch)
    await saveState(state, undefined, recent)
  }

  try {
    // ---- 1. 下载 ----
    const cachedMain = await findCachedMain(srcDir)
    let reused: { meta?: PaperState['meta'] } | undefined
    if (!cachedMain) {
      if (requiredSources.length || resume?.rows) throw new Error('排队期间原始源码丢失，已停止处理以避免重复计费。')
      if (state.compileOnly && !state.preview) throw new Error('未找到缓存的论文源码。')
      await update({ stage: 'downloading' })
      const originalId = paperId(parsed!.id, version)
      const otherId = recordId(originalId, !state.preview, !!state.preservePages)
      reused = await reuseSource(otherId, srcDir)
      if (!reused) await downloadSource(parsed!.id, version, srcDir, !!state.preservePages)
    }
    // An unversioned local source may predate the latest arXiv entry. Use
    // its own English metadata or let the scanner read it from the source.
    const meta = state.compileOnly || state.preview || (state.meta.title && state.meta.abstract)
      ? state.meta : !version && (cachedMain || reused)
        ? reused?.meta ?? state.meta : await fetchMetadata(paperId(parsed!.id, version))
    if (meta.title) state.meta.title = meta.title
    if (meta.abstract) state.meta.abstract = meta.abstract
    if (meta.authors?.length) state.meta.authors = meta.authors
    if (meta.primaryClass) state.meta.primaryClass = meta.primaryClass
    if (meta.publishedAt) state.meta.publishedAt = meta.publishedAt

    // ---- 2. 定位主文件 ----
    await update({ stage: 'parsing' })
    const main = cachedMain ?? await findMainTex(srcDir)
    state.meta.docClass = main.docClass

    // ---- 3. 切段 ----
    await update({ stage: 'segmenting' })
    const { files, sources } = await readSources(srcDir)
    requireChapters(requiredSources, sources)
    const original = await checkedOriginal(state, srcDir, sources.get(main.rel))
    state.pdfSource = original?.stats
    if (original && !state.preservePages) {
      const notice = '已自动采用原页对照，保留原版 PDF 的图表和公式，中文段落另页排版。'
      state.notes ??= []
      if (!state.notes.includes(notice)) state.notes.push(notice)
    }
    const cached = state.preview ? [] : await getSegments(id)
    const byFile = prepareSegments(sources, cached, state.meta, main.rel)
    const all = documentOrder(main.rel, sources, [...byFile.values()].flat())
    if (review) {
      applyReview(id, review, cached, all, sources, legacyInput(state, main.rel))
      state.notes?.push(`本次使用了 ${review.changes.length} 处本地校对，未调用翻译接口。`)
    }
    const title = all.find(row => row.kind === 'title' && !row.runningTitle && row.reviewed)
    if (title?.zhText) state.meta.titleZh = translatedTitle(title)
    const summary = all.filter(row => row.kind === 'abstract')
    if (summary.some(r => r.reviewed)) {
      state.meta.abstractZh = summary.every(r => r.zhPayload && r.zhText)
        ? summary.map(r => r.zhText).join('\n\n') : undefined
    }
    if (resume) {
      try {
        if (resume.digest !== segmentDigest(id, cached)) throw new Error('排队时译文缓存发生变化，已停止续译，请先免费重新编译。')
        checkResume(resume, cached, all)
      } catch (error) {
        state.compileOnly = true
        throw error
      }
    }
    const fixedCalls = state.compileOnly && !state.preview && !review ? repairCachedCalls(cached, all) : 0
    if (fixedCalls) state.notes?.push('已对照原文修正 ' + fixedCalls + ' 段中的代码调用或重复专名，人工校对保持不变。')
    const artifacts = all.filter(strayCodeText)
    for (const row of artifacts) {
      delete row.zhPayload
      row.zhLatex = row.origLatex
      row.zhText = row.enText
      delete row.error
    }
    if (artifacts.length) state.notes?.push('已清除 ' + artifacts.length + ' 处模型设置或代码标识符中的误译，保留原始拼写。')
    const identifiers = all.filter(row => !row.zhPayload && row.status === 'done' && codeLabel(row.origLatex ?? '')).length
    if (identifiers) state.notes?.push(identifiers + ' 处独立代码标识符保留原名，不调用翻译接口。')
    // Source-first may have resolved to the same PDF only after download.
    // Recheck both directions when the earlier queued job has left the worker.
    if (original && !state.preview && !state.compileOnly) {
      releasePdf = await acquirePdfWriter(paperId(parsed!.id, version), original.digest, new TranslationError('PAUSED',
        '另一个窗口正在翻译同一版本的原始 PDF。本次未重复提交，请先在原窗口查看进度。'))
    }
    if (checkPdfDuplicate && original && !cached.some(hasTranslation)) {
      const otherId = recordId(paperId(parsed!.id, version), false, !state.preservePages)
      const other = await translatedPdf(otherId, path.join(srcDir, 'original.pdf'), original.digest)
      if (other) {
        const partial = other.fallbackCount || (other.stage !== 'done' && other.stage !== 'degraded')
        throw new TranslationError('PDF_ALREADY_TRANSLATED',
          '同一版本的原始 PDF 已有' + (partial ? '部分译文' : '译本') + '，本次未重复调用翻译接口。请打开已有译本查看或继续翻译。')
      }
    }
    // Recheck before changing the counters. A paused first run still has no
    // saved segments. Use this exact credential for the whole active job.
    const key = state.preview || state.compileOnly ? undefined : await getDeepSeekKey()
    if (key !== undefined && (!keyDigest || createHash('sha256').update(key).digest('hex') !== keyDigest)) {
      throw new TranslationError('PAUSED', '排队期间 DeepSeek 密钥已更换或移除。任务已暂停，请确认当前账户后手动继续。')
    }
    if (!all.length) throw new Error('这篇论文里没有找到可翻译的正文段落。')

    // 重新编译严格离线。只有通过校验的旧译文才会写入新源码。
    if (state.preview) {
      // Do not use a model, even if the same ID already has a translation or a key is configured.
      fillLayoutSample(all, 'normal')
      state.segmentDone = state.segmentTotal = all.length
    } else if (state.compileOnly) {
      if (!all.some(s => s.zhPayload && s.kind !== 'cell')) throw new Error('没有匹配当前源码的译文，请重新翻译。')
      for (const seg of all) {
        if (seg.status !== 'pending') continue
        seg.status = 'fallback'
        seg.zhLatex = seg.origLatex
        seg.zhText = seg.enText
        seg.error ??= '无可用的缓存译文'
      }
    } else {
      // 先写入段落，再更新进度。暂停时等待所有并发请求退出，并同步保存最后一个断点。
      const settings = state.translation!
      const complete = deepSeekCompletion(key!, settings.model, usage => {
        const total = state.usage ??= { requests: 0, promptTokens: 0, completionTokens: 0 }
        const nextPrompt = total.promptTokens + usage.promptTokens
        const nextCompletion = total.completionTokens + usage.completionTokens
        const recorded = Number.isSafeInteger(total.requests + 1)
        if (recorded) total.requests++
        if (recorded && Number.isSafeInteger(nextPrompt + nextCompletion)) {
          total.promptTokens = nextPrompt
          total.completionTokens = nextCompletion
        } else {
          // A valid response still belongs to the user. Its accounting
          // metadata must not invalidate the paper or trigger a new request.
          const notice = '部分用量统计超出可记录范围，已保留译文。实际用量请以 DeepSeek 账单为准。'
          if (!state.warnings.includes(notice)) state.warnings.push(notice)
        }
      })
      const context = { title: state.meta.title, abstract: state.meta.abstract, glossary }
      const sentences = await sentenceStore(state)
      await writeJson(segmentsPath(id), all)
      // The counters in a failed job must describe the last durable rows.
      // In particular a failed first scan leaves the empty checkpoint valid.
      state.segmentTotal = all.length
      state.segmentDone = all.filter(s => s.status === 'done').length
      await update({ stage: 'translating' })
      const writer = progressWriter(id, all, async (done, changes) => {
        state.segmentDone = done
        recent = changes
        await saveState(state, undefined, changes)
      }, async snapshot => {
        await writeJson(segmentsPath(id), snapshot)
        recent = undefined
      })
      try {
        await translateSegments(all, {
          complete, concurrency: settings.concurrency, context, signal,
          onProgress: writer.update,
          sentenceProgress: {
            ...sentences,
            async save(seg, scope, values) {
              await sentences.save(seg, scope, values)
              await writer.checkpointUsage()
            },
          },
        })
        signal.throwIfAborted()
        const titleSeg = all.find(s => s.kind === 'title' && !s.runningTitle && s.status === 'done' && s.zhPayload)
        if (titleSeg?.zhText) state.meta.titleZh = translatedTitle(titleSeg)
        if (resume?.fill === undefined && !state.meta.titleZh && state.meta.title &&
            !all.some(s => s.kind === 'title' && !s.runningTitle)) {
          const title: Segment = {
            id: -1, file: '', start: 0, end: 0, line: 1, kind: 'title', payload: state.meta.title,
            tokens: [], status: 'pending', attempts: 0,
          }
          const t = await translateOne(title, { abstract: state.meta.abstract, glossary }, complete, signal)
          if (t.ok && t.raw) state.meta.titleZh = t.raw
        }
      } finally {
        await writer.finish()
      }
      signal.throwIfAborted()
    }

    const fallbackCount = all.filter(s => s.status === 'fallback' || s.status === 'failed').length
    if (!state.compileOnly) state.fallbackCount = fallbackCount
    if (!state.preview && !canAssembleTranslation(all)) {
      throw new TranslationError('NO_TRANSLATION', '未能生成有效的中文正文，请检查翻译服务后重试。')
    }
    if (state.compileOnly) {
      if (!state.preview && all.length !== state.segmentTotal) {
        // Keep the previous counters valid until the atomic row swap succeeds.
        // The following state update removes the on-disk receipt.
        await writeJson(statePath(id), { ...state, pendingScan: segmentDigest(id, all) })
      }
      await writeJson(segmentsPath(id), all)
      state.segmentDone = state.segmentTotal = all.length
      state.fallbackCount = fallbackCount
    }
    if (fallbackCount) state.warnings.push(`${fallbackCount} 段未通过翻译校验或缺少译文，已保留英文原文。`)
    if (!state.preview) state.scanRevision = SCAN_REVISION

    // ---- 5. 组装 + 原生 pdfLaTeX 排版 ----
    await update({ stage: 'assembling' })
    const engines = installedEngines()
    const noCompiler = async () => {
      state.warnings.push('未找到 hjfy-pdflatex 或配套格式文件。请重新打开完整窗口版，源码版请先准备排版组件' +
        (state.preview ? '并重新试排。' : '并点击重新编译，无需重新翻译。当前可逐段阅读或导出文本。'))
      await update({ stage: 'degraded', error: undefined, pdfPath: undefined, compileRounds: 0 })
    }
    // With no compiler, keep the cached references and avoid duplicating
    // the image tree. A preview still produces its marked TeX specimen.
    if (!engines.length && !state.preview) {
      await noCompiler()
      return
    }
    // 翻译结束前保留旧编译目录，API 失败时原有引用编号仍可用。
    await rmrf(buildDir)
    // Keep engine binaries, format dumps and configuration out of the
    // paper's working directory, including nested source packages.
    await copyDir(srcDir, buildDir, name => !/\.(?:exe|dll|com|scr|vbs|cmd|ps1|bat|fmt|pif|cpl|so|dylib)$/i.test(name) &&
      !/^texmf\.cnf$/i.test(name))
    for (const file of files.filter(f => /\.(sty|cls)$/i.test(f))) {
      const target = path.join(buildDir, file)
      const original = decodeTex(await fs.readFile(target))
      const localized = localizeStyle(original)
      if (localized !== original) await fs.writeFile(target, localized, 'utf8')
    }

    const root = joinSplitMain(main.rel, sources.get(main.rel) ?? '', name => sources.get(name))
    const amsInMain = usesAmsMath(root)
    const mixedPanels = mixedSubfigures(root)
    const graphics = await prepareEps(buildDir, files, signal)
    if (graphics.converted) {
      state.notes ??= []
      state.notes.push('已在本地将 ' + graphics.converted + ' 幅 PostScript 插图转换为矢量 PDF。')
    }
    const resolveGraphics = graphicResolver(graphics.files, main.rel, root)
    const correctBoxes = pdfBoxResolver(buildDir, graphics.files, main.rel, signal)
    const buildMacros = collectMacroSpecs(sources.values())
    const highlight = buildMacros.get('hl')?.mode === 'highlight' && all.some(row =>
      row.status === 'done' && row.tokens.some(t => t.raw === '\\hl{') && row.zhLatex && /\p{Script=Han}/u.test(row.zhLatex))
    let unsupported: string | undefined
    const adjustments = new Set<(source: string) => string>()
    const assemble = (rel: string) => {
      const source = sources.get(rel)
      if (source !== undefined) return assembleWithMap(source, byFile.get(rel) ?? [], highlight).text
    }
    const writeBuild = async () => {
      let recovered = 0, resized = 0
      // 遍历所有 tex 文件（不只是有段落的）：纯 preamble 的子文件也含
      // \usepackage 和 \pdfminorversion，不清洗就会编译失败
      for (const rel of sources.keys()) {
        const entry = assemble(rel)!
        const assembled = rel === main.rel ? joinSplitMain(rel, entry, assemble) : entry
        const fixed = resolveGraphics(explicitDisplays(assembled, buildMacros))
        const { text, count } = await correctBoxes(fixed.text)
        recovered += fixed.count
        resized += count
        let finalText = text
        if (rel === main.rel) {
          const inj = injectChinese(text)
          finalText = state.preview ? markLayoutSample(inj.tex) : inj.tex
          if (highlight) finalText = withChineseHighlight(finalText)
          if (original) finalText = balanceReaderPages(finalText)
          if (!inj.injected) unsupported = '未能加载中文排版支持'
          for (const n of inj.notes) {
            state.notes ??= []
            if (!state.notes.includes(n)) state.notes.push(n)
          }
          state.meta.docClass = main.docClass
        } else {
          // 子文件里也常有 \usepackage 和 \pdfminorversion，必须一并清洗
          const sand = sanitizePreamble(text, amsInMain, mixedPanels || mixedSubfigures(text))
          finalText = sand.tex
          for (const n of sand.notes) {
            state.notes ??= []
            if (!state.notes.includes(n)) state.notes.push(n)
          }
        }
        for (const adjust of adjustments) finalText = adjust(finalText)
        await fs.writeFile(path.join(buildDir, rel), finalText, 'utf8')
      }
      if (resized) {
        const message = '已按 PDF 原图尺寸修正 ' + resized + ' 处过大的图片边框，保留裁切设置。'
        state.notes ??= []
        if (!state.notes.includes(message)) state.notes.push(message)
      }
      if (recovered) {
        const message = '已根据源码包修正 ' + recovered + ' 处图片路径的大小写或 EPS 转 PDF 后的文件名。'
        state.notes ??= []
        if (!state.notes.includes(message)) state.notes.push(message)
      }
    }

    await writeBuild()
    if (!engines.length) {
      await noCompiler()
      return
    }
    if (unsupported) {
      state.warnings.push(unsupported)
      await writeJson(segmentsPath(id), all)
      await update({ stage: 'degraded', pdfPath: undefined })
      return
    }

    // 编译前先做全文结构体检，只记录不自动回滚 —— 编译器的判断更权威，
    // 这里的作用是编译真失败时能给出更有指向性的线索。
    for (const [rel] of byFile) {
      try {
        const text = await fs.readFile(path.join(buildDir, rel), 'utf8')
        const issues = validateDocument(text)
        if (issues.length) {
          state.notes ??= []
          const first = issues[0]
          state.notes.push(
            `${rel} 结构体检：${issues.length} 处疑似问题（首个在第 ${first.line} 行：${first.message}）`,
          )
        }
      } catch {
        /* 读不到就跳过 */
      }
    }

    // ---- 6. 编译（仅在同一引擎内修复）----
    await update({ stage: 'compiling', compileRounds: 0 })
    const compileNow = (probeOnly = false) =>
      compilePaper({ cwd: buildDir, mainFile: main.rel, sourceFiles: files, probeOnly })
    let result = await compileNow()
    // One missing optional dependency can hide the next one. Only patch
    // a dependency named by the compiler, at most once per transformation.
    while (!result.ok) {
      const latin = missingDependency(result.errors) === 'babel-latin'
      if (!latin && !niceMatrixVersionError(result.log)) break
      const omit = latin ? omitSecondaryLatin : omitNiceMatrixDeclaration
      if (adjustments.has(omit)) break
      signal.throwIfAborted()
      const styles = new Map<string, string>()
      for (const file of files.filter(f => /\.(?:sty|cls|def|clo|cfg|bbl|tikz|pgf|inc)$/i.test(f))) {
        styles.set(file, await fs.readFile(path.join(buildDir, file), 'utf8'))
      }
      const canOmit = latin ? canOmitSecondaryLatin : canOmitNiceMatrix
      if (!canOmit([...sources.values(), ...styles.values()])) break
      adjustments.add(omit)
      for (const [file, original] of styles) {
        const patched = omit(original)
        if (patched !== original) await fs.writeFile(path.join(buildDir, file), patched, 'utf8')
      }
      await writeBuild()
      state.notes ??= []
      state.notes.push(latin
        ? '本机缺少拉丁语支持，已在编译副本中跳过未使用的 babel 拉丁语选项，保留英语。'
        : '本机 LaTeX 与 nicematrix 版本不兼容，已在编译副本中跳过未使用的宏包。')
      result = await compileNow()
    }
    // Only content errors can benefit from segment-level repair. A missing
    // dependency, an unavailable format or a failed driver must never cost a
    // translated paragraph, and does not justify another model call.
    if (!result.ok && !blockedRepair(result) && !niceMatrixVersionError(result.log)) {
      let firstPass = result.rounds === 1
      result = await repairTranslations(all, async probeOnly => {
        signal.throwIfAborted()
        state.compileRounds++
        await saveState(state)
        await writeBuild()
        const attempt = await compileNow(probeOnly && firstPass)
        if (!attempt.ok && attempt.rounds !== 1) firstPass = false
        return attempt
      })
      if (!result.ok) await writeBuild()
    }
    if (result.ok) {
      state.notes ??= []
      state.notes.push('已用 hjfy-pdflatex 在本机完成中文排版。')
    }
    const rolled = all.filter(s => s.status === 'fallback' && s.zhPayload).length
    state.pdfFallbackCount = rolled
    if (rolled) state.warnings.push(rolled + ' 段译文未能排入 PDF，已保留原文。' +
      (state.preview ? '请检查样张。' : '可在逐段对照中校对译文，或免费重新编译。'))
    if (result.ok && result.pdfPath) {
      await update({ stage: 'checking' })
      if (result.bibliographyWarning) state.warnings.push(result.bibliographyWarning)
      const layout = layoutDiagnostics(result.log)
      state.notes?.push(...layout.notes)
      const notePages = !state.preview && !state.preservePages ? [] as number[] : undefined
      state.layout = await auditPdf(result.pdfPath, result.log, notePages)
      if (notePages?.length) {
        const pages = notePages.slice(0, 8).join('、') + (notePages.length > 8 ? ' 等' : '')
        state.warnings.push('第 ' + pages + ' 页疑似有保留英文的图表说明或声明。请对照 PDF 核查，未自动调用翻译接口。')
      }
      state.warnings.push(...referenceWarnings(result.log))
      const snapshot = state.previousAvailable ? await readSnapshot(state).catch(() => null) : null
      const previous = snapshot?.previous
      if (state.previousAvailable && !previous) state.warnings.push('旧译本备份未通过完整性检查，已保留备份文件。')
      // A new paragraph or a literal heading can replace a translated row
      // without changing the total number of rows or the fallback count.
      const changedSource = snapshot && (snapshot.rows.length !== all.length ||
        snapshot.rows.some((old, i) => !sameSource(old, all[i])))
      const changedReview = snapshot?.rows.some((old, i) => (old.reviewed || all[i]?.reviewed) && old.zhPayload !== all[i]?.zhPayload)
      if (changedSource) {
        const delta = matchLocalScan(snapshot.rows, all, sources, true, legacyInput(snapshot.previous, main.rel))
        if (!delta) state.warnings.push('部分原文段落的内容、顺序或位置已变化，已保留旧译本。请核对正文是否完整。')
        else if (delta.added) state.warnings.push('当前版本比保留的旧译本多识别了 ' + delta.added + ' 段标题、说明或表格文字。可在逐段对照中核对。')
      }
      const keepPrevious = !!state.previousAvailable && (!!state.resetBackup || !previous || state.layout.status !== 'pass' ||
        !!changedSource || !!changedReview || artifacts.length > 0 || fixedCalls > 0 || rolled > 0 || fallbackCount > (previous.fallbackCount ?? 0))
      await copyFileAtomic(result.pdfPath, pdfPathOf(id))
      await writeJson(segmentsPath(id), all)
      // A failed commit must leave the in-memory recovery flag intact
      // for the failure handler, even if the new PDF passed all checks.
      await saveState({ ...state, stage: 'done', pdfPath: 'paper.pdf', previousAvailable: keepPrevious })
      if (previous && !keepPrevious) await clearSnapshot(id)
      return
    }

    // 编译不成功 → 降级：双语对照仍可用
    const firstErr = result.errors[0]
    const packageName = missingDependency(result.errors)
    state.warnings.push(
      incompatibleStyle(packageName ?? '')
        ? '此模板需要其他引擎，当前仅用 hjfy-pdflatex。已有译文可在逐段对照中阅读，也可以免费试排原页对照。'
        : packageName
        ? '本机缺少或无法加载 ' + packageName + '。请将所缺文件放入自定义 TEXMF 目录或补齐本地宏包再免费重编。'
        : niceMatrixVersionError(result.log)
        ? '中文 PDF 生成失败。此模板依赖 nicematrix，请更新 LaTeX 内核与宏包并刷新格式文件，再点击重新编译。无需重新翻译。'
        : firstErr
        ? `中文 PDF 生成失败：${firstErr.message.slice(0, 120)}`
        : '中文 PDF 生成失败，已保留双语对照',
    )
    await writeJson(segmentsPath(id), all)
    await update({ stage: 'degraded', error: undefined })
  } catch (e) {
    const error = signal.aborted ? signal.reason : e
    const code = error instanceof TranslationError ? error.code : 'PIPELINE'
    const message = error instanceof Error ? error.message : '处理失败，请重试。'
    await update({
      stage: code === 'PAUSED' ? 'paused' : 'failed',
      error: { code, message },
    })
  } finally {
    await releasePdf?.()
  }
}

const pdfSourceMarker = '% arxiv-reader-pdf-v1'

async function checkedOriginal(state: PaperState, dir: string, main?: string) {
  const converted = main?.startsWith(pdfSourceMarker)
  const original = converted ? await pdfSourceInfo(dir) : undefined
  if ((converted || state.preservePages || state.pdfSource) && (!original || (state.pdfSource &&
      (original.stats.pages !== state.pdfSource.pages || original.stats.textPages !== state.pdfSource.textPages)))) {
    throw new Error('原页对照数据缺失或与原始 PDF 不符，已在翻译前停止。请核对原稿和缓存。')
  }
  return original
}

async function pdfSourceInfo(dir: string) {
  const file = path.join(dir, 'original.pdf')
  const pdf = await fs.lstat(file).catch(() => undefined)
  if (!pdf?.isFile() || !pdf.size) return
  type PdfInfo = NonNullable<PaperState['pdfSource']> & { pdfSha256?: string }
  const stats = await readJson<PdfInfo | undefined>(path.join(dir, 'pdf-source.json'), undefined)
  if (stats && Number.isSafeInteger(stats.pages) && stats.pages > 0 &&
      Number.isSafeInteger(stats.textPages) && stats.textPages > 0 && stats.textPages <= stats.pages) {
    const digest = await pdfDigest(file, true).catch(() => undefined)
    if (!digest || (stats.pdfSha256 !== undefined && digest !== stats.pdfSha256)) return
    return { digest, stats: { pages: stats.pages, textPages: stats.textPages,
      ...(stats.orientation === 'preview' || stats.orientation === 'unknown' ? { orientation: stats.orientation } : {}) } }
  }
}

// A layout trial can use an old source-only cache without a state file.
// Paid work must be able to verify the trial's ID, revision and format first.
async function reuseSource(from: string, target: string) {
  const expected = parseRecordId(from)!
  let record: PaperState | null
  try { record = await getState(from) } catch { return }
  if (!record && expected.preview) return
  const src = srcDirOf(from)
  if (!await findCachedMain(src)) return
  const staging = await fs.mkdtemp(target + '-copy-')
  try {
    // A previous source-first attempt may have kept the legacy TeX
    // because the official PDF could not be converted on this machine.
    if (!await copyCachedSource(src, staging, true)) return
    const main = await findMainTex(staging)
    if (expected.preservePages || record?.pdfSource) {
      const text = decodeTex(await fs.readFile(path.join(staging, main.rel)))
      if (!text.startsWith(pdfSourceMarker)) return
      const info = await pdfSourceInfo(staging)
      if (!info || (record?.pdfSource && (record.pdfSource.pages !== info.stats.pages ||
          record.pdfSource.textPages !== info.stats.textPages))) return
    }
    await installSource(staging, target)
    return { meta: record?.meta }
  } finally {
    await rmrf(staging)
  }
}
