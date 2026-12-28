import { createHash } from 'node:crypto'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { sameSource } from './latex/cache-match'
import type { Segment } from './types'

// A state update normally contains only a few finished rows. Every 32 rows
// we consolidate into segments.json. The state is authoritative on both
// sides of that atomic replacement, including after a process interruption.
export interface RecentTranslations {
  base: string
  next?: string
  rows: Segment[]
  checksum: string
}

export function segmentDigest(id: string, rows: Segment[]) {
  return createHash('sha256').update(id).update(JSON.stringify(rows)).digest('hex')
}

function receipt(id: string, base: string, rows: Segment[], next?: string): RecentTranslations {
  const checksum = createHash('sha256').update(JSON.stringify([id, base, next, rows])).digest('hex')
  return { base, rows: rows.slice(), next, checksum }
}

// Never transplant progress across a changed source, a replaced translation
// or a different paper. The original records stay untouched on mismatch.
export function recoveredRows(id: string, stored: Segment[], progress: RecentTranslations) {
  const { base, rows, next, checksum } = progress
  const bad = () => new Error('翻译断点与本地段落不一致，已保留原记录并停止操作，避免重复计费。')
  if (!rows.length || receipt(id, base, rows, next).checksum !== checksum) throw bad()
  const actual = segmentDigest(id, stored)
  if (actual === next) return stored
  if (actual !== base) throw bad()
  const indexes = new Map(stored.map((row, i) => [row.id, i]))
  const merged = stored.slice()
  for (const row of rows) {
    const i = indexes.get(row.id)
    if (i === undefined || merged[i].status !== 'pending' || !sameSource(merged[i], row) ||
        (row.status !== 'done' && row.status !== 'fallback')) throw bad()
    merged[i] = row
  }
  return merged
}

export function readyToConsolidate(id: string, progress: RecentTranslations, merged: Segment[]) {
  return receipt(id, progress.base, progress.rows, segmentDigest(id, merged))
}

export function progressWriter(id: string, initial: Segment[],
  save: (done: number, progress?: RecentTranslations) => Promise<void>,
  replace: (snapshot: Segment[]) => Promise<void>) {
  // Workers update the input array while the previous write is pending.
  // Keep a private view of only the groups that reached this writer.
  const committed = initial.map(row => ({ ...row }))
  const indexes = new Map(initial.map((row, i) => [row.id, i]))
  let base = segmentDigest(id, committed)
  let changed: Segment[] = []
  let finished = committed.filter(row => row.status === 'done').length
  let chain = Promise.resolve()
  let pending: { done: number; rows: Segment[]; saved: Promise<void> } | undefined

  async function publish(full: boolean) {
    const next = full ? segmentDigest(id, committed) : undefined
    await save(finished, receipt(id, base, changed, next))
    if (next) {
      await replace(committed)
      base = next
      changed = []
    }
  }

  async function record(done: number, completed?: readonly Segment[]) {
    if (!completed) {
      // The first progress report is local-only (identifiers, names, etc.).
      // No request has started. Save these once, outside the paid deltas.
      if (done !== finished) {
        initial.forEach((row, i) => { committed[i] = { ...row } })
        await replace(committed)
        base = segmentDigest(id, committed)
        finished = done
        await save(done)
      }
      return
    }
    for (const row of completed) {
      const index = indexes.get(row.id)
      if (index === undefined) throw new Error('无法保存翻译进度，段落编号不一致。')
      committed[index] = row
      changed.push(row)
    }
    finished = done
    await publish(changed.length >= 32 || done === committed.length)
  }
  return {
    update(done: number, _total: number, completed?: readonly Segment[]) {
      if (!completed) return record(done)
      // Combine replies that arrived together or while a previous write
      // was pending. No worker receives its acknowledgment before rename.
      if (pending) {
        pending.done = done
        for (const row of completed) pending.rows.push(row)
        return pending.saved
      }
      const batch = { done, rows: [...completed], saved: Promise.resolve() }
      pending = batch
      batch.saved = chain.then(async () => {
        await nextTurn()
        pending = undefined
        await record(batch.done, batch.rows)
      })
      chain = batch.saved.catch(() => {})
      return batch.saved
    },
    // A reply can contain billable work without completing a whole row.
    // Serialize its usage with row receipts, or a concurrent partial save
    // could undo the last batch in state.json after a process exit.
    checkpointUsage() {
      const saved = chain.then(() => changed.length ? publish(false) : save(finished))
      chain = saved.catch(() => {})
      return saved
    },
    async finish() {
      await chain
      if (changed.length) await publish(true)
    },
  }
}
