import fs from 'node:fs/promises'
import path from 'node:path'
import { readJson, writeJson } from './fsx'
import { isRunning } from './labels'
import { writingElsewhere } from './library-writer'
import { emit, queue } from './paper-jobs'
import { historyRecord, readableRecord, validRecord, type SavedState } from './paper-state'
import { CACHE_ROOT, paperDir as paperDirOf, paperKey, segmentsPath, statePath } from './paths'
import { openSentenceProgress } from './sentence-progress'
import { recoveredRows, readyToConsolidate, segmentDigest, type RecentTranslations } from './translation-progress'
import type { PaperState, Segment } from './types'

type DiskState = SavedState & { pendingScan?: string; recentTranslations?: RecentTranslations; publishingFrom?: string }

// updatedAt also identifies a particular set of PDF bytes, text and
// confirmed actions. A quick save, a restore, or a clock change must never
// give different versions the same ID or cause the UI to reject a new one.
export function nextRevision(previous: string, floor = previous) {
  return new Date(Math.max(Date.now(), Date.parse(previous) + 1, Date.parse(floor) + 1)).toISOString()
}

export async function saveState(state: PaperState, floor?: string, recentTranslations?: RecentTranslations) {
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
export async function listPaperHistory(view: 'summary' | 'full' = 'full'): Promise<{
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
  const folders = entries.filter(e => e.isDirectory() && /^[a-f0-9]{12}$/.test(e.name))
  const states: (PaperState | null)[] = new Array(folders.length)
  async function readFolder(e: typeof folders[number]) {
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
      } else if (validRecord(record) && paperKey(record.id) === e.name) {
        const state = await liveState(record)
        return view === 'summary' ? historyRecord(state) : state
      }
    } catch { /* Do not expose paths, raw records or filesystem errors. */ }
    unreadable++
    return null
  }
  // Large libraries are refreshed periodically by every open window.
  // Limit open files, and keep the original order for equal timestamps.
  let cursor = 0
  async function worker() {
    while (cursor < folders.length) {
      const index = cursor++
      states[index] = await readFolder(folders[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(12, folders.length) }, worker))
  const papers = states.filter((s): s is PaperState => !!s)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  return unreadable ? { papers, unreadable } : { papers }
}

export async function listPapers(): Promise<PaperState[]> {
  return (await listPaperHistory()).papers
}

const segmentKinds = new Set<Segment['kind']>(['para', 'heading', 'abstract', 'caption', 'item', 'footnote', 'title', 'cell', 'link', 'keywords'])
const tokenKinds = new Set<Segment['tokens'][number]['kind']>(['math', 'cite', 'ref', 'cmd', 'verb', 'comment', 'align', 'other'])

export function validSegments(rows: Segment[] | null): rows is Segment[] {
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

export async function readSavedSegments(id: string, saved?: DiskState): Promise<Segment[]> {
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
export async function recoverInterruptedProgress(id: string) {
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

export function sentenceStore(state: SavedState) {
  return openSentenceProgress(paperDirOf(state.id), state.id, state.sentenceEpoch ?? state.createdAt, state.translation!.model)
}

// A paid reply can consist of good sentences without a single finished
// paragraph. Honor only the matching edition, model and source rows.
export async function hasSavedSentences(state: SavedState, rows: Segment[]) {
  if (!state.translation || state.preview || !rows.length || rows.length !== state.segmentTotal) return false
  const progress = await sentenceStore(state)
  return rows.some(row => !row.zhPayload && progress.has(row))
}
