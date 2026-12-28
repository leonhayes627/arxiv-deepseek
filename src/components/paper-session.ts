import { isRunning, STAGE_LABEL } from '@/lib/labels'
import { paperId, parseArxivId, recordId } from '@/lib/paper-id'
import type { EditInfo } from '@/lib/corrections'
import type { PaperAction } from '@/lib/pipeline'
import type { PaperState, RetryPlan } from '@/lib/types'

// Focus and visibility changes can trigger overlapping reads. Abort the
// previous one and also check its signal after JSON decoding has finished.
export function latestRequest() {
  let pending: AbortController | undefined
  const cancel = () => { pending?.abort(); pending = undefined }
  return {
    cancel,
    get active() { return !!pending },
    begin() {
      cancel()
      pending = new AbortController()
      return pending.signal
    },
  }
}

function snapshot(next: PaperState | undefined, id: string): next is PaperState {
  return next?.id === id && !!next.meta && Object.hasOwn(STAGE_LABEL, next.stage) &&
    Array.isArray(next.warnings) && Number.isFinite(Date.parse(next.updatedAt))
}

export function localErrorText(message: unknown, fallback: string) {
  return typeof message === 'string' && message.trim() ? message : fallback
}

// Older scans can omit the descriptive counters. Never use an incomplete
// decision or a conflicting count to offer a paid retry for this edition.
export function readRetryPlan(plan: Partial<RetryPlan> | null | undefined, revision: string, failures: number): RetryPlan | undefined {
  if (plan?.updatedAt !== revision || typeof plan.refresh !== 'boolean') return
  const { refresh, remaining, preserved = 0, localized = 0, added = 0 } = plan
  if (typeof remaining !== 'number' ||
      ![remaining, preserved, localized, added].every(n => Number.isSafeInteger(n) && n >= 0)) return
  if (!refresh && (remaining !== failures || preserved || localized || added)) return
  return { updatedAt: revision, refresh, remaining, preserved, localized, added }
}

export function confirmedReview(next: PaperState | undefined, id: string, revision: string): next is PaperState {
  return snapshot(next, id) && !next.preview && Date.parse(next.updatedAt) > Date.parse(revision)
}

// The local build may advance while its queued reply is in transit. A
// later terminal version could instead be a restore by another window.
export function reviewSuperseded(receipt: PaperState, current?: PaperState) {
  return snapshot(current, receipt.id) && !isRunning(current.stage) &&
    Date.parse(current.updatedAt) > Date.parse(receipt.updatedAt)
}

export function confirmedAction(next: PaperState | undefined, previous: PaperState, action: PaperAction): next is PaperState {
  return snapshot(next, previous.id) && !!next.preview === !!previous.preview &&
    (action === 'pause' || Date.parse(next.updatedAt) > Date.parse(previous.updatedAt))
}

// Another writer may still roll back to this exact revision. Only the
// short publication lock can disappear without invalidating a draft.
export function sameRevisionWrite(state: PaperState | undefined, paper: string, updatedAt: string) {
  return snapshot(state, paper) && !state.preview && state.updatedAt === updatedAt &&
    state.stage === 'paused' && state.error?.code === 'ACTIVE_ELSEWHERE'
}

export function validEditInfo(data: Partial<EditInfo> | undefined): data is EditInfo {
  return !!data && typeof data.original === 'string' && typeof data.translation === 'string' &&
    typeof data.sourceTag === 'string' && /^[a-f0-9]{64}$/.test(data.sourceTag) &&
    Array.isArray(data.tokens) && data.tokens.every(t => typeof t?.kind === 'string' && typeof t.value === 'string')
}

// Edge can make a second Escape non-cancelable. If the user kept a
// draft or a request is still pending, undo only that native close.
export function keepDialogOpen(dialog: HTMLDialogElement, owner: { current: HTMLDialogElement | null }) {
  const focus = dialog.ownerDocument.activeElement
  const top = dialog.scrollTop
  dialog.addEventListener('close', () => {
    if (owner.current !== dialog || !dialog.isConnected || dialog.open) return
    dialog.showModal()
    if (focus && dialog.contains(focus) && 'focus' in focus && typeof focus.focus === 'function') {
      focus.focus({ preventScroll: true })
    }
    dialog.scrollTop = top
  }, { once: true })
}

// History traversal in the app router does not dispatch beforeunload.
// Cancel it before popstate so Back does not silently discard a draft.
export function guardDraftHistory(navigation: EventTarget | undefined, allow: () => boolean) {
  const check = (event: Event) => {
    const target = event as Event & {
      navigationType?: string; hashChange?: boolean; destination?: { sameDocument?: boolean }
    }
    if (target.navigationType !== 'traverse' || !target.destination?.sameDocument || target.hashChange ||
        !event.cancelable || event.defaultPrevented) return
    if (!allow()) event.preventDefault()
  }
  navigation?.addEventListener('navigate', check)
  return () => navigation?.removeEventListener('navigate', check)
}

export function acceptPaper(current: PaperState, next: PaperState) {
  // Some older records omit milliseconds or use an explicit UTC offset.
  if (!snapshot(next, current.id)) return current
  const order = Date.parse(next.updatedAt) - Date.parse(current.updatedAt)
  if (order < 0) return current
  // After a restart the server reports a previously running job as paused
  // without rewriting the cached revision. A late event must not undo that.
  if (order === 0 && !isRunning(current.stage) && isRunning(next.stage)) return current
  return next
}

export function paperActivity(state: PaperState) {
  if (state.stage === 'paused' && state.error?.code === 'ACTIVE_ELSEWHERE') return 'external'
  return isRunning(state.stage) ? 'running' : 'idle'
}

/** One bounded status read after a lost reply or a version conflict. */
export async function readPaper(id: string, signal: AbortSignal) {
  if (signal.aborted) return
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const timer = setTimeout(cancel, 10000)
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const response = await fetch('/api/papers/' + encodeURIComponent(id), {
      cache: 'no-store', signal: controller.signal,
    })
    const data = response.ok && await response.json()
    if (!controller.signal.aborted && snapshot(data?.state, id)) return data.state as PaperState
  } catch { /* The local service may still be restarting. */ }
  finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}

// The local service can finish writing even if a response is interrupted.
// Track whether it acknowledged the request without assuming which edits won.
export class PaperReplyError extends Error {
  constructor(readonly status?: number, readonly timeout = false) {
    super(timeout ? '本地请求等待超时。' : '未能读取本地服务的完整响应。')
  }
}

export function uncertainAction(action: PaperAction | 'submit' | 'lookup' | 'preview' | 'review', error: unknown) {
  const status = error instanceof PaperReplyError ? error.status : undefined
  const receipt = status === undefined ? '未能确认本地服务是否收到请求。'
    : status >= 200 && status < 300 ? '本地服务已响应，但未能核实完整结果。' : '本地服务未返回可确认的结果。'
  if (action === 'review') return receipt + '程序没有重复提交。请先导出草稿，再核对校对内容是否已保存。'
  const note = action === 'pause' ? '请核对暂停状态。若仍在翻译，可能继续产生 DeepSeek API 费用。'
    : action === 'restore' ? '请先核对当前译文和备份，避免重复恢复。'
    : action === 'recompile' ? '请先核对本地重新编译进度。'
    : action === 'preview' ? '请先核对免费试排记录。'
    : action === 'lookup' ? '请先核对本机已有译本。'
    : '翻译可能已开始并产生 DeepSeek API 费用。请先核对翻译记录，避免重复提交。'
  return receipt + note + '程序没有自动重试。'
}

/** One attempt. The timeout includes a truncated or stalled response body.
 * Keep the caller's signal usable for a read-only status check afterwards. */
export async function postPaper(url: string, signal: AbortSignal, body?: string, headers?: Record<string, string>) {
  if (signal.aborted) throw new DOMException('操作已取消。', 'AbortError')
  const transport = new AbortController()
  const cancel = () => transport.abort()
  signal.addEventListener('abort', cancel, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  let status: number | undefined
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new PaperReplyError(status, true))
        transport.abort()
      }, 90000)
    })
    const request = async () => {
      const response = await fetch(url, {
        method: 'POST', body, signal: transport.signal,
        headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
      })
      status = response.status
      if (response.status >= 500) throw new PaperReplyError(status)
      return { response, data: await response.json() }
    }
    return await Promise.race([request(), deadline])
  } catch (error) {
    if (signal.aborted || error instanceof PaperReplyError) throw error
    throw new PaperReplyError(status)
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}

export async function requestPaper(body: { input: string; preview: boolean; preservePages: boolean },
  signal: AbortSignal, headers: Record<string, string>): Promise<string> {
  if (signal.aborted) throw new Error('操作已取消。')
  const parsed = parseArxivId(body.input)
  if (!parsed) throw new Error('请输入有效的 arXiv 编号或链接。')
  const arxiv = paperId(parsed.id, parsed.version)
  const id = recordId(arxiv, body.preview, body.preservePages)
  let response: Response
  let data: { id?: string; error?: string }
  try {
    const result = await postPaper('/api/papers', signal, JSON.stringify(body), body.preview ? undefined : headers)
    response = result.response
    data = result.data
    // A verified existing PDF can route to the other layout of the same
    // paper. Never use a different version or a preview as a formal edition.
    const reused = (!body.preview || body.preservePages) && data?.id === recordId(arxiv, body.preview, !body.preservePages)
    if (!data || (response.ok && data.id !== id && !reused)) throw new PaperReplyError(response.status)
  } catch (error) {
    // A lost response can follow a successful enqueue. Only open an exact
    // local match, never retry the POST or switch modes on our own.
    if (!signal.aborted && await readPaper(id, signal)) return id
    if (signal.aborted) throw new Error('操作已取消。')
    const paid = new Headers(headers).get('X-Arxiv-Settings-Revision')
    throw new Error(uncertainAction(body.preview ? 'preview' : paid ? 'submit' : 'lookup', error))
  }
  if (!response.ok) throw new Error(localErrorText(data.error, '提交失败，请检查本机服务。'))
  return data.id!
}

export type PaperReadIssue = 'missing' | 'unreadable' | 'older'

/** The only automatic retries here are GETs. Losing the progress connection
 * must never cause a second submission or a second paid translation. */
export function followPaper(id: string, activity: ReturnType<typeof paperActivity>, accept: (next: PaperState) => void,
  unavailable: (offline: boolean, issue?: PaperReadIssue) => void, displayed?: () => PaperState) {
  const api = '/api/papers/' + encodeURIComponent(id)
  let closed = false
  let pending: AbortController | undefined
  let stream: EventSource | undefined
  let poll: ReturnType<typeof setInterval> | undefined
  let lastEvent = Date.now()
  let focusQueued = false
  let delivered: PaperState | undefined

  // An action may have returned a newer revision, or two messages may
  // arrive between renders. Account for both before closing a live stream.
  function current() {
    const shown = displayed?.()
    return shown && (!delivered || acceptPaper(delivered, shown) === shown) ? shown : delivered
  }

  function finishRead(request: AbortController) {
    if (pending !== request) return
    pending = undefined
    if (focusQueued && !closed) {
      focusQueued = false
      void refresh()
    }
  }

  function discardRead() {
    focusQueued = false
    const request = pending
    pending = undefined
    request?.abort()
  }

  function receive(next: PaperState) {
    if (closed || !snapshot(next, id)) return false
    const known = current()
    if (known && acceptPaper(known, next) !== next) return 'stale'
    delivered = next
    unavailable(false)
    accept(next)
    if (!isRunning(next.stage)) stream?.close()
    return true
  }

  async function refresh() {
    if (closed || pending) return
    const request = pending = new AbortController()
    const started = current()
    // A historic PDF may need up to a minute of local text inspection.
    // Leave time for it, but do not let a stalled response body block
    // every subsequent focus event or explicit reconnect.
    const timeout = setTimeout(() => {
      if (closed || pending !== request) return
      request.abort()
      unavailable(true)
      finishRead(request)
    }, activity === 'idle' ? 90000 : 15000)
    request.signal.addEventListener('abort', () => clearTimeout(timeout), { once: true })
    try {
      const response = await fetch(activity === 'idle' ? api + '?checkLayout=1' : api, { cache: 'no-store', signal: request.signal })
      const data = response.ok && await response.json()
      if (closed || pending !== request || request.signal.aborted) return
      const result = receive(data?.state)
      // An old reply captured before a successful save says nothing about
      // the new copy. Only flag a library change on a fresh status check.
      if (result === true || started !== current()) return
      if (result === 'stale') {
        if (started && Date.parse(data.state.updatedAt) < Date.parse(started.updatedAt)) unavailable(true, 'older')
      } else {
        unavailable(true, response.status === 404 ? 'missing' : response.status === 409 ? 'unreadable' : undefined)
      }
    } catch {
      if (!closed && pending === request) unavailable(true)
    } finally {
      clearTimeout(timeout)
      finishRead(request)
    }
  }

  if (activity === 'running') {
    try {
      stream = new EventSource(api + '/events')
      stream.onmessage = event => {
        if (closed) return
        try {
          const result = receive(JSON.parse(event.data))
          if (result === 'stale') return
          if (result) {
            lastEvent = Date.now()
            discardRead()
            return
          }
        } catch { /* A malformed event is not a paper revision. */ }
        void refresh()
      }
      stream.onerror = () => { void refresh() }
    } catch {
      // Some embedded browsers cannot open event streams. Keep the paper
      // and any unsaved work visible while polling the same local endpoint.
      void refresh()
    }
  } else void refresh()
  // The event stream belongs to one process. A second window sharing
  // the library observes the other process through read-only snapshots.
  if (activity !== 'idle') {
    poll = setInterval(() => {
      if (!stream || Date.now() - lastEvent >= 12000) void refresh()
    }, 6000)
  }

  return {
    refresh,
    discardRead,
    focus() {
      if (closed) return
      // A slow layout check may have captured the old version before a
      // second window saved. Idle pages have no stream or periodic poll.
      // Coalesce focus/visibility events into one trailing status GET.
      if (pending && activity === 'idle') focusQueued = true
      else void refresh()
    },
    close() {
      closed = true
      discardRead()
      stream?.close()
      clearInterval(poll)
    },
  }
}
