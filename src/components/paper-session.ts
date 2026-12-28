import { isRunning, STAGE_LABEL } from '@/lib/labels'
import { paperId, parseArxivId, recordId } from '@/lib/paper-id'
import type { PaperState } from '@/lib/types'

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

export function acceptPaper(current: PaperState, next: PaperState) {
  // Some older records omit milliseconds or use an explicit UTC offset.
  if (!snapshot(next, current.id) || Date.parse(next.updatedAt) < Date.parse(current.updatedAt)) return current
  // After a restart the server reports a previously running job as paused
  // without rewriting the cached revision. A late event must not undo that.
  if (current.updatedAt === next.updatedAt && !isRunning(current.stage) && isRunning(next.stage)) return current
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

export async function requestPaper(body: { input: string; preview: boolean; preservePages: boolean },
  signal: AbortSignal, headers: Record<string, string>): Promise<string> {
  if (signal.aborted) throw new Error('操作已取消。')
  let response: Response
  let data: { id?: string; error?: string }
  try {
    response = await fetch('/api/papers', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(!body.preview && headers) },
      body: JSON.stringify(body),
    })
    data = await response.json()
    if (!data || (response.ok && (typeof data.id !== 'string' || !data.id))) throw new Error()
  } catch {
    // A lost response can follow a successful enqueue. Only open an exact
    // local match, never retry the POST or switch modes on our own.
    const parsed = parseArxivId(body.input)
    if (parsed && !signal.aborted) {
      const id = recordId(paperId(parsed.id, parsed.version), body.preview, body.preservePages)
      if (await readPaper(id, signal)) return id
    }
    throw new Error('未能确认任务是否提交。请先在翻译记录中核对，程序没有自动重试。')
  }
  if (!response.ok) throw new Error(data.error || '提交失败。')
  return data.id!
}

/** The only automatic retries here are GETs. Losing the progress connection
 * must never cause a second submission or a second paid translation. */
export function followPaper(id: string, activity: ReturnType<typeof paperActivity>, accept: (next: PaperState) => void,
  unavailable: (offline: boolean) => void) {
  const api = '/api/papers/' + encodeURIComponent(id)
  let closed = false
  let pending: AbortController | undefined
  let stream: EventSource | undefined
  let poll: ReturnType<typeof setInterval> | undefined
  let lastEvent = Date.now()

  function receive(next: PaperState) {
    if (closed || !snapshot(next, id)) return false
    unavailable(false)
    accept(next)
    if (!isRunning(next.stage)) stream?.close()
    return true
  }

  async function refresh() {
    if (closed || pending) return
    const request = pending = new AbortController()
    const timeout = activity !== 'idle' ? setTimeout(() => request.abort(), 15000) : undefined
    try {
      const response = await fetch(activity === 'idle' ? api + '?checkLayout=1' : api, { cache: 'no-store', signal: request.signal })
      const data = response.ok && await response.json()
      if (!closed && pending === request && (request.signal.aborted || !receive(data?.state))) unavailable(true)
    } catch {
      if (!closed && pending === request) unavailable(true)
    } finally {
      clearTimeout(timeout)
      if (pending === request) pending = undefined
    }
  }

  if (activity === 'running') {
    try {
      stream = new EventSource(api + '/events')
      stream.onmessage = event => {
        if (closed) return
        try {
          if (receive(JSON.parse(event.data))) {
            lastEvent = Date.now()
            pending?.abort()
            pending = undefined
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
    close() {
      closed = true
      pending?.abort()
      stream?.close()
      clearInterval(poll)
    },
  }
}
