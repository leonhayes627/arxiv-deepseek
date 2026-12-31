import type { SavedState } from './paper-state'
import type { PaperState, Segment } from './types'

type Listener = (state: PaperState) => void
export type ResumeCheck = { rows: number; digest: string; fill?: number; interrupted: boolean }
export type ReviewPlan = { digest: string; sources?: string; changes: Segment[] }
export type Output = 'pdf' | 'text'
export type Job = {
  output: Output
  state: SavedState; controller: AbortController; resume?: ResumeCheck; review?: ReviewPlan
  keyDigest?: string; settingsRevision?: string; glossary?: string; checkPdfDuplicate: boolean; requiredSources: string[]
  release?: () => Promise<void>
  // Only exposed in memory once the pending row set is durable.
  queuedAt?: string
  finishWaiting?: () => Promise<void>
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
export const queue: TaskQueue = g.__ARXIV_TASKS__ ??= {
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

export function emit(state: PaperState) {
  for (const fn of subs.get(state.id) ?? []) {
    try { fn(state) } catch { /* 某个浏览器断开不影响后台任务 */ }
  }
}

// 串行完成 “查重 → 保存 → 加入队列”，避免双击或多个页面同时提交时启动两次。
export function submit<T>(id: string, fn: () => Promise<T>) {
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

// A submission can be acknowledged as soon as the queued record is durable.
// The serialized worker retains the library lock through the final state save.
export function startQueuedJob(job: Job, runPipeline: (job: Job) => Promise<void>) {
  const { state } = job
  const { id } = state
  const run = async () => {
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
  // A paused job need not wait for an unrelated long paper to release its
  // own lock. Its old queue slot must never execute again, including if the
  // user has already resumed the same paper with a new Job object.
  let claimed: Promise<void> | undefined
  const start = () => {
    if (claimed) return claimed
    delete job.finishWaiting
    return job.finished = claimed = run()
  }
  job.queuedAt = state.updatedAt
  job.finishWaiting = () => {
    if (!job.controller.signal.aborted) throw new Error('任务仍在排队。')
    return start()
  }
  queue.tail = queue.tail.then(start, start)
  emit(state)
}
