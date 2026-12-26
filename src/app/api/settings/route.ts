import { changeSettings, getSettings, SettingsChanged } from '@/lib/settings'
import { checkLocalRequest, isBrowserRequest, readBody } from '@/lib/local-api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const headers = { 'Cache-Control': 'no-store' }

export async function GET(req: Request) {
  return checkLocalRequest(req) ?? Response.json(await getSettings(), { headers })
}

export async function POST(req: Request) {
  const denied = checkLocalRequest(req)
  if (denied) return denied
  try {
    const body = await readBody(req)
    if (body.revision === undefined && isBrowserRequest(req) &&
        (body.action === 'save' || body.action === 'forget' || body.action === 'glossary')) {
      return Response.json({ error: '缺少设置版本信息，原设置未更改。请刷新页面后重新确认。', current: await getSettings() },
        { status: 409, headers })
    }
    return Response.json(await changeSettings(body, req.signal), { headers })
  } catch (e) {
    if (e instanceof SettingsChanged) {
      return Response.json({ error: e.message, current: await getSettings() }, { status: 409, headers })
    }
    const message = e instanceof Error && !('errno' in e) ? e.message : '保存失败，请检查缓存目录的读写权限。'
    return Response.json({ error: message }, { status: 400, headers })
  }
}
