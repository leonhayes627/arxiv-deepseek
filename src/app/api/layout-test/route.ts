import { checkLocalRequest, readBody } from '@/lib/local-api'
import { testLocalLayout } from '@/lib/latex/self-test'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  const denied = checkLocalRequest(req)
  if (denied) return denied
  const data = await readBody(req, 128).catch(() => null)
  if (!data || Object.keys(data).length) return Response.json({ error: '排版自检不接受自定义参数。' }, { status: 400 })
  return Response.json(await testLocalLayout(), { headers: { 'Cache-Control': 'no-store' } })
}
