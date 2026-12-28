import { stat } from 'node:fs/promises'
import { openPublishedFile } from '@/lib/fsx'
import { Readable } from 'node:stream'
import { pdfPath } from '@/lib/paths'
import { duringPaperRead, getState } from '@/lib/pipeline'
import { checkLocalRequest } from '@/lib/local-api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = checkLocalRequest(req)
  if (denied) return denied
  const { id } = await ctx.params
  return duringPaperRead(id, interrupted => readPdf(req, id, interrupted))
}

async function readPdf(req: Request, id: string, interrupted: () => boolean) {
  const stale = () => new Response('译本已更新，请返回论文页重新打开 PDF。', {
    status: 409, headers: { 'Cache-Control': 'no-store' },
  })
  if (interrupted()) return stale()
  let state
  try { state = await getState(id) }
  catch { return new Response('本地记录无法读取，已保留原文件。', { status: 409 }) }
  const params = new URL(req.url).searchParams
  const revision = params.get('v')
  if (interrupted() || state?.error?.code === 'ACTIVE_ELSEWHERE' || state?.error?.code === 'RESTORE_INTERRUPTED' ||
      (revision !== null && state && revision !== state.updatedAt)) return stale()
  if (state?.stage !== 'done' || !state.pdfPath) return new Response('尚未生成中文 PDF', { status: 404 })
  // Range requests from an older viewer can outlive a recompile or restore.
  // Pin a single file handle for both the size check and the response body.
  const file = pdfPath(id)
  const handle = await openPublishedFile(file).catch(() => null)
  if (!handle) return new Response('文件暂时无法打开，请确认 PDF 存在或重新编译。', { status: 404 })
  const opened = await handle.stat({ bigint: true }).catch(() => null)
  const size = Number(opened?.size)
  const latest = await getState(id).catch(() => null)
  // Another process may already have rolled the state back to the same
  // timestamp. Confirm that this exact PDF survived the transaction.
  const published = await stat(file, { bigint: true }).catch(() => null)
  if (interrupted() || !opened || !published || opened.dev !== published.dev || opened.ino !== published.ino ||
      !size || latest?.stage !== 'done' || latest.updatedAt !== state.updatedAt) {
    await handle.close()
    return stale()
  }

  const tag = '"' + encodeURIComponent(state.updatedAt) + '-' + size + '"'
  const ifRange = req.headers.get('if-range')
  const range = !ifRange || ifRange === tag ? req.headers.get('range') : null
  let start = 0
  let end = size - 1
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (match?.[1]) {
      start = Number(match[1])
      if (match[2]) end = Math.min(end, Number(match[2]))
    } else if (match?.[2]) start = Math.max(0, size - Number(match[2]))
    else start = size
    if (start > end) {
      await handle.close()
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } })
    }
  }
  const type = params.get('download') === '1' ? 'attachment' : 'inline'
  const headers = new Headers({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `${type}; filename="${id.replace(/[^a-zA-Z0-9.-]+/g, '-')}-${state?.preview ? 'sample' : 'zh'}.pdf"`,
    'Content-Length': String(end - start + 1),
    'Accept-Ranges': 'bytes',
    'ETag': tag,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
  })
  if (range) headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
  const stream = handle.createReadStream({ start, end, autoClose: true })
  return new Response(Readable.toWeb(stream) as ReadableStream, { status: range ? 206 : 200, headers })
}
