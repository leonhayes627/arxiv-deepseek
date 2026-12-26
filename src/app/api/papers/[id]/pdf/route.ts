import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pdfPath } from '@/lib/paths'
import { getState } from '@/lib/pipeline'
import { checkLocalRequest } from '@/lib/local-api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = checkLocalRequest(req)
  if (denied) return denied
  const { id } = await ctx.params
  let state
  try { state = await getState(id) }
  catch { return new Response('本地记录无法读取，已保留原文件。', { status: 409 }) }
  const file = pdfPath(id)
  const size = state?.stage === 'done' && state.pdfPath ? (await stat(file).catch(() => null))?.size : 0
  if (!size) return new Response('尚未生成中文 PDF', { status: 404 })

  const range = req.headers.get('range')
  let start = 0
  let end = size - 1
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (match?.[1]) {
      start = Number(match[1])
      if (match[2]) end = Math.min(end, Number(match[2]))
    } else if (match?.[2]) start = Math.max(0, size - Number(match[2]))
    else start = size
    if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } })
  }
  const type = new URL(req.url).searchParams.get('download') === '1' ? 'attachment' : 'inline'
  const headers = new Headers({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `${type}; filename="${id.replace(/[^a-zA-Z0-9.-]+/g, '-')}-${state?.preview ? 'sample' : 'zh'}.pdf"`,
    'Content-Length': String(end - start + 1),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
  })
  if (range) headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
  const stream = createReadStream(file, { start, end })
  return new Response(Readable.toWeb(stream) as ReadableStream, { status: range ? 206 : 200, headers })
}
