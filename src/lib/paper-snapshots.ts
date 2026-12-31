import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { copyFileAtomic, readJson, renameWithRetry, rmrf, writeJson } from './fsx'
import { sameSource } from './latex/cache-match'
import { queue } from './paper-jobs'
import { readableRecord, validRecord, type SavedState } from './paper-state'
import { hasSavedSentences, nextRevision, readSavedSegments, saveState, validSegments } from './paper-store'
import { backupPath, backupPdfPath, backupSegmentsPath, paperDir as paperDirOf, pdfPath as pdfPathOf, segmentsPath, statePath } from './paths'
import { segmentDigest } from './translation-progress'
import type { Segment } from './types'

type RestoreUndo = { target?: string; replaced: string }
type Snapshot = SavedState & { integrity?: { segments: string; pdf?: string }; restoreUndo?: RestoreUndo }

class InvalidPdf extends Error {}

export async function pdfDigest(file: string, original = false) {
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

function snapshotPaths(id: string, key?: string) {
  if (key === undefined) return [backupPath(id), backupSegmentsPath(id), backupPdfPath(id)]
  if (typeof key !== 'string' || !/^[a-f0-9]{32}$/.test(key)) throw new Error('旧译本备份编号无效。')
  const stem = path.join(paperDirOf(id), 'reset-' + key)
  return [stem + '.json', stem + '-segments.json', stem + '.pdf']
}

// The previous state is the commit record for the segment and PDF copies.
// Older snapshots lack digests, but must still match the task and be complete.
export async function readSnapshot({ id, resetBackup }: SavedState) {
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

export async function clearSnapshot(id: string, key?: string) {
  await Promise.all(snapshotPaths(id, key)
    .map(file => fs.rm(file, { force: true }).catch(() => {})))
}

export async function writeSnapshot(state: SavedState, rows: Segment[], key?: string, restoreUndo?: RestoreUndo) {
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
export async function resetCheckpoint(state: SavedState, rows: Segment[]) {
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
export async function restoreSnapshot(current: SavedState) {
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
