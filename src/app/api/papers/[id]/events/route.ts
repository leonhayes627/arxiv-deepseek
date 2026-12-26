import { getState, subscribe } from '@/lib/pipeline'
import { checkLocalRequest } from '@/lib/local-api'
import type { PaperState } from '@/lib/types'
import { isRunning } from '@/lib/labels'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = checkLocalRequest(req)
  if (denied) return denied
  const { id } = await ctx.params
  const encoder = new TextEncoder()
  let cleanup: () => void
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false
      let received = false
      const write = (chunk: string) => {
        if (closed) return
        try { controller.enqueue(encoder.encode(chunk)) } catch { cleanup() }
      }
      const send = (state: PaperState) => {
        received = true
        write(`data: ${JSON.stringify(state)}\n\n`)
        if (!isRunning(state.stage)) cleanup()
      }
      const unsub = subscribe(id, send)
      const ping = setInterval(() => write(': ping\n\n'), 15_000)
      cleanup = () => {
        if (closed) return
        closed = true
        clearInterval(ping)
        unsub()
        req.signal.removeEventListener('abort', cleanup)
        try { controller.close() } catch { /* 已取消 */ }
      }
      req.signal.addEventListener('abort', cleanup, { once: true })
      if (req.signal.aborted) return cleanup()
      try {
        const initial = await getState(id)
        if (received || closed) return
        if (initial) send(initial)
        else cleanup()
      } catch {
        // A malformed record must not leave a keep-alive interval running.
        cleanup()
      }
    },
    cancel() { cleanup() },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  })
}
