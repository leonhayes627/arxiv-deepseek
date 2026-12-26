import { enqueue, listPapers } from '@/lib/pipeline'
import { checkLocalRequest, readBody, requestedSettingsRevision } from '@/lib/local-api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(req: Request) {
  return checkLocalRequest(req) ?? Response.json({ papers: await listPapers() }, { headers: { 'Cache-Control': 'no-store' } })
}

export async function POST(req: Request) {
  const denied = checkLocalRequest(req)
  if (denied) return denied
  try {
    const { input, preview, preservePages } = await readBody(req)
    if (typeof input !== 'string' || !input.trim()) throw new Error('请输入 arXiv 链接或编号。')
    if (preview !== undefined && typeof preview !== 'boolean') throw new Error('请选择有效的处理方式。')
    if (preservePages !== undefined && typeof preservePages !== 'boolean') throw new Error('请选择有效的排版方式。')
    const { id } = await enqueue(input, preview, preservePages, requestedSettingsRevision(req))
    return Response.json({ id })
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : '加入队列失败' }, { status: 400 })
  }
}
