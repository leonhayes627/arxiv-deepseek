import { decodeTex, missingChapter } from './latex/source'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { copyCachedSource, downloadSource, fetchMetadata, findCachedMain, findMainTex, incompatibleStyle, installSource, parseArxivId, shouldTranslateFile, unpackCachedCover } from './arxiv'
import { installedEngines, missingDependency } from './latex/compile'
import { prepareLayout, type LayoutInput } from './latex/paper-layout'
import { cleanBuildCopies } from './latex/build-cleanup'
import { checkBeforeTranslation, layoutKey, LayoutBlocked, rememberLayout } from './latex/preflight'
import { auditPdf } from './latex/pdf-audit'
import { referenceWarnings } from './latex/layout-log'
import { layoutDiagnostics } from './latex/float-layout'
import { niceMatrixVersionError } from './latex/optional-package'
import { prepareSegments, translatedTitle } from './latex/segments'
import { codeLabel, modelSettingLabel, strayCodeText } from './latex/identifiers'
import { sameSource, matchLocalScan, repairCachedCalls } from './latex/cache-match'
import { afterTableRule } from './latex/table-arguments'
import { fillLayoutSample } from './latex/sample'
import { documentOrder } from './latex/document'
import { translateOne, translateSegments } from './translate'
import { checkedDraft, correctedRows, editInfo } from './corrections'
import { checkKey, deepSeekCompletion, TranslationError } from './deepseek'
import { emit, queue, startQueuedJob, submit, type Job, type Output, type ResumeCheck, type ReviewPlan } from './paper-jobs'
import { clearSnapshot, pdfDigest, readSnapshot, resetCheckpoint, restoreSnapshot, writeSnapshot } from './paper-snapshots'
import {
  getSegments, getState, hasSavedSentences, nextRevision, recoverInterruptedProgress, saveState, sentenceStore,
} from './paper-store'
import { canPauseTranslation } from './labels'
import { validRecord, type SavedState } from './paper-state'
import { getSettings, getDeepSeekKey, parseSettings } from './settings'
import { acquirePdfWriter, acquireWriter } from './library-writer'
import { progressWriter, segmentDigest, type RecentTranslations } from './translation-progress'
import { paperId, parseRecordId, recordId } from './paper-id'
import { copyFileAtomic, ensureDir, listFiles, readJson, rmrf, writeJson } from './fsx'
import {
  backupPath, backupPdfPath, backupSegmentsPath,
  buildDir as buildDirOf,
  paperDir as paperDirOf,
  pdfPath as pdfPathOf,
  segmentsPath,
  activeSourceDir, srcDir as srcDirOf, wrappedPdfDir,
  statePath,
} from './paths'
import { PATH_SCAN_REVISION, SCAN_REVISION, type PaperState, type RetryPlan, type Segment } from './types'

export { activeJobCount, subscribe } from './paper-jobs'
export { duringPaperRead, getSegments, getState, listPaperHistory, listPapers } from './paper-store'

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
    if (job) {
      // Publish a runnable job only after it owns the writer. An immediate
      // pause from a queued event can now finish and release it safely.
      job.release = release
      startQueuedJob(job, runPipeline)
    } else await release()
  }
}

// A restore can replace rows and then roll them back without changing the
// saved revision. Never export an intermediate copy in that window.
export function getExportSegments(id: string) {
  return submit(id, () => getSegments(id))
}

export async function enqueue(input: string, preview = false, preservePages = false, settingsRevision?: string, output: Output = 'pdf') {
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
          const other = await translatedPdf(otherId, path.join(await activeSourceDir(id), 'original.pdf'))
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
      if (!files.includes(path.basename(srcDirOf(id))) && !files.includes(path.basename(wrappedPdfDir(id)))) {
        const trial = await getState(recordId(arxiv, true, preservePages)).catch(() => null)
        if (preservePages || trial?.pdfSource) {
          const original = trial?.pdfSource ? path.join(await activeSourceDir(trial.id), 'original.pdf') : undefined
          const other = await translatedPdf(otherId, original)
          if (other) return { id: other.id, state: other }
        }
      }
    }
    return { id, state: await schedule(newState(id), 'reset', undefined, settingsRevision, output) }
  })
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
    const info = await pdfSourceInfo(await activeSourceDir(id))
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

export type PaperAction = 'reset' | 'resume' | 'recompile' | 'pause' | 'restore'

// 本机命令行在独立进程运行，直接等队列完成落盘和快照清理。
// 这样下一份样张不会和上一份争用 state.json 或临时 PDF。
export async function recompileCachedPaper(id: string) {
  await paperAction(id, 'recompile')
  await queue.tail
  return getState(id)
}

export async function paperAction(id: string, action: PaperAction, expectedUpdatedAt?: string, settingsRevision?: string, output: Output = 'pdf') {
  // Pause signals the current worker only. Waiting for an unrelated export
  // or snapshot could allow more paid requests, or target a later run.
  if (action === 'pause') {
    const job = queue.jobs.get(id)
    if (!job || job.finishing || !canPauseTranslation(job.state)) throw new Error('当前任务已结束或已进入排版阶段。')
    const { stage, updatedAt } = job.state
    // A stale tab can be behind the current progress, but may not interrupt
    // a newer run after a pause, recovery or explicit reset.
    const observed = Date.parse(expectedUpdatedAt ?? '')
    const early = stage !== 'translating' && stage !== 'preflight'
    // Legacy pause calls did not always carry a timestamp. Honor those for
    // active translation, while checking real revisions across job boundaries.
    if ((early && (!job.queuedAt || (expectedUpdatedAt !== undefined && !Number.isFinite(observed)))) ||
        (job.queuedAt && (observed < Date.parse(job.queuedAt) || observed > Date.parse(updatedAt)))) {
      throw new Error('任务版本已变化，请刷新后再暂停。')
    }
    const message = stage === 'translating' ? '翻译已暂停，已完成的段落会保留。'
      : stage === 'preflight' ? '已暂停免费排版预检，本次未调用 DeepSeek。'
        : stage === 'queued' ? '已暂停排队，本次未调用 DeepSeek。' : '已暂停准备工作，本次未调用 DeepSeek。'
    job.controller.abort(new TranslationError('PAUSED', message))
    if (job.finishWaiting) await job.finishWaiting()
    return job.terminal ?? job.state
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
    return schedule(state, action, undefined, settingsRevision, output)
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
  const dir = await activeSourceDir(id)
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

async function schedule(state: SavedState, action: 'reset' | 'resume' | 'recompile', review?: ReviewPlan, settingsRevision?: string, output: Output = 'pdf') {
  return modify(state, () => scheduleLocked(state, action, review, settingsRevision, output))
}

async function scheduleLocked(state: SavedState, action: 'reset' | 'resume' | 'recompile', review: ReviewPlan | undefined, settingsRevision: string | undefined, output: Output) {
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
    const dir = await activeSourceDir(id)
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
  const job: Job = {
    state, output, controller: new AbortController(), resume, review, keyDigest,
    settingsRevision: activeSettings?.revision, glossary: activeSettings?.glossary, checkPdfDuplicate, requiredSources,
  }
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
  // Only the queued state and the empty row set together commit a reset.
  for (const key of retired) await clearSnapshot(id, key)
  return { ...state }
}

async function runPipeline(job: Job): Promise<void> {
  const { state, output, controller, resume, review, keyDigest, glossary, checkPdfDuplicate, requiredSources } = job
  const id = state.id
  const signal = controller.signal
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
    signal.throwIfAborted()
    // ---- 1. 下载 ----
    let srcDir = await activeSourceDir(id)
    let cachedMain = await findCachedMain(srcDir)
    if (cachedMain && !state.preservePages && !state.pdfSource && !state.previousAvailable &&
        !requiredSources.length && !resume?.rows && !state.segmentTotal && !state.usage?.requests &&
        (state.preview || checkPdfDuplicate) && srcDir === srcDirOf(id) &&
        await unpackCachedCover(srcDir, cachedMain, wrappedPdfDir(id))) {
      srcDir = await activeSourceDir(id)
      cachedMain = await findMainTex(srcDir)
    }
    let reused: { meta?: PaperState['meta'] } | undefined
    if (!cachedMain) {
      if (requiredSources.length || resume?.rows) throw new Error('排队期间原始源码丢失，已停止处理以避免重复计费。')
      if (state.compileOnly && !state.preview) throw new Error('未找到缓存的论文源码。')
      await update({ stage: 'downloading' })
      const originalId = paperId(parsed!.id, version)
      const otherId = recordId(originalId, !state.preview, !!state.preservePages)
      signal.throwIfAborted()
      reused = await reuseSource(otherId, srcDir)
      if (!reused) await downloadSource(parsed!.id, version, srcDir, !!state.preservePages, undefined, signal)
    }
    // An unversioned local source may predate the latest arXiv entry. Use
    // its own English metadata or let the scanner read it from the source.
    const meta = state.compileOnly || state.preview || (state.meta.title && state.meta.abstract)
      ? state.meta : !version && (cachedMain || reused)
        ? reused?.meta ?? state.meta : await fetchMetadata(paperId(parsed!.id, version), signal)
    signal.throwIfAborted()
    if (meta.title) state.meta.title = meta.title
    if (meta.abstract) state.meta.abstract = meta.abstract
    if (meta.authors?.length) state.meta.authors = meta.authors
    if (meta.primaryClass) state.meta.primaryClass = meta.primaryClass
    if (meta.publishedAt) state.meta.publishedAt = meta.publishedAt

    // ---- 2. 定位主文件 ----
    await update({ stage: 'parsing' })
    signal.throwIfAborted()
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
    signal.throwIfAborted()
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
    if (!all.length) throw new Error('这篇论文里没有找到可翻译的正文段落。')
    const layoutInput: LayoutInput = { srcDir, main, files, sources, byFile, all, signal, originalPages: !!original }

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
      signal.throwIfAborted()
      if (output === 'pdf') {
        await update({ stage: 'preflight' })
        await checkBeforeTranslation(layoutInput, state.notes ??= [])
      }
      // Recheck the pinned credential AFTER the local check. Pausing, changing
      // the key or closing the app during compilation must not start a request.
      signal.throwIfAborted()
      const key = await getDeepSeekKey()
      signal.throwIfAborted()
      if (!keyDigest || createHash('sha256').update(key).digest('hex') !== keyDigest) {
        throw new TranslationError('PAUSED', '排队或预检期间 DeepSeek 密钥已更换或移除。任务已暂停，请确认当前账户后手动继续。')
      }
      if (job.settingsRevision !== (await getSettings()).revision) {
        throw new TranslationError('PAUSED', '排队或预检期间翻译设置已更改，本次未调用 DeepSeek。请确认当前模型和术语后继续。')
      }
      signal.throwIfAborted()
      // 先写入段落，再更新进度。暂停时等待所有并发请求退出，并同步保存最后一个断点。
      const settings = state.translation!
      const complete = deepSeekCompletion(key, settings.model, usage => {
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
      signal.throwIfAborted()
      await writeJson(segmentsPath(id), all)
      // The counters in a failed job must describe the last durable rows.
      // In particular a failed first scan leaves the empty checkpoint valid.
      state.segmentTotal = all.length
      state.segmentDone = all.filter(s => s.status === 'done').length
      signal.throwIfAborted()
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
    if (output === 'text' && !state.preview && !state.compileOnly) {
      state.notes?.push('本次仅翻译文字。修复排版问题后，可免费重新编译生成 PDF。')
      await update({ stage: 'degraded', error: undefined, pdfPath: undefined, compileRounds: 0 })
      return
    }
    const sampleKey = state.preview && engines.length ? await layoutKey(layoutInput).catch(() => undefined) : undefined
    // 翻译结束前保留旧编译目录，API 失败时原有引用编号仍可用。
    await rmrf(buildDir)
    // Do not merge a build into a stale directory left by a file lock.
    await fs.mkdir(buildDir)
    const layout = await prepareLayout(layoutInput, buildDir, state.notes ??= [], !!state.preview)
    if (!engines.length) {
      await noCompiler()
      return
    }
    if (layout.unsupported) {
      state.warnings.push(layout.unsupported)
      await writeJson(segmentsPath(id), all)
      await update({ stage: 'degraded', pdfPath: undefined })
      return
    }

    await layout.inspect()
    await update({ stage: 'compiling', compileRounds: 0 })
    const result = await layout.compile({ onRepair: async () => {
      state.compileRounds++
      await saveState(state)
    } })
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
      if (sampleKey && !rolled && !fallbackCount && !state.compileRounds) rememberLayout(sampleKey)
      if (previous && !keepPrevious) await clearSnapshot(id)
      // A locked copy must never turn a successful publication into a failure.
      await cleanBuildCopies(srcDir, buildDir, files, result.pdfPath).catch(() => {})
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
    const code = error instanceof LayoutBlocked ? (error.textAllowed ? 'LAYOUT_PREFLIGHT' : 'PREFLIGHT_INPUT')
      : error instanceof TranslationError ? error.code : 'PIPELINE'
    const message = error instanceof Error ? error.message : '处理失败，请重试。'
    await update({
      stage: code === 'PAUSED' || error instanceof LayoutBlocked ? 'paused' : 'failed',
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
  const src = await activeSourceDir(from)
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
