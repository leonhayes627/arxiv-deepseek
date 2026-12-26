import { checkLocalRequest } from '@/lib/local-api'
import { activeJobCount } from '@/lib/pipeline'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** Only the native window needs to identify its own child or check for a busy queue on close. */
export async function GET(request: Request) {
  const denied = checkLocalRequest(request)
  if (denied) return denied
  const id = process.env.ARXIV_DESKTOP_SESSION
  if (!id || request.headers.get('x-arxiv-session') !== id) {
    return new Response(null, { status: 404 })
  }
  return Response.json({ pid: process.pid, jobs: activeJobCount() }, {
    headers: { 'Cache-Control': 'no-store' },
  })
}
