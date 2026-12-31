import { getState, paperAction, retryPlan } from '@/lib/pipeline'
import { checkLocalRequest, isBrowserRequest, requestedSettingsRevision } from '@/lib/local-api'
import { parseRecordId } from '@/lib/paper-id'
import { checkLegacyText } from '@/lib/latex/pdf-audit'
import { pdfPath } from '@/lib/paths'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Context = { params: Promise<{ id: string }> }

export async function GET(req: Request, ctx: Context) {
  const denied = checkLocalRequest(req)
  if (denied) return denied
  const { id } = await ctx.params
  const revision = new URL(req.url).searchParams.get('retryPlan')
  if (revision !== null) {
    try {
      return Response.json({ plan: await retryPlan(id, revision) }, { headers: { 'Cache-Control': 'no-store' } })
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : '无法检查当前译本。' }, { status: 409 })
    }
  }
  let state
  try { state = await getState(id) }
  catch { return Response.json({ error: '本地记录无法读取，请返回论文列表。' }, { status: 409 }) }
  if (state?.stage === 'done' && state.pdfPath && state.layout && state.layout.textPages === undefined &&
      new URL(req.url).searchParams.get('checkLayout') === '1') {
    const layout = await checkLegacyText(pdfPath(id), state.updatedAt, state.layout)
    const latest = await getState(id).catch(() => undefined)
    if (!latest) return Response.json({ error: '记录已变更，请刷新页面。' }, { status: 409 })
    state = latest.updatedAt === state.updatedAt && latest.stage === 'done' ? { ...latest, layout } : latest
  }
  if (!state) return Response.json({ error: '未找到该论文' }, { status: 404 })
  return Response.json({ state }, { headers: { 'Cache-Control': 'no-store' } })
}

export async function POST(req: Request, ctx: Context) {
  const denied = checkLocalRequest(req)
  if (denied) return denied
  const { id } = await ctx.params
  const params = new URL(req.url).searchParams
  const action = params.get('action')
  if (action !== 'reset' && action !== 'resume' && action !== 'recompile' && action !== 'pause' && action !== 'restore') {
    return Response.json({ error: '未知操作' }, { status: 400 })
  }
  try {
    const updatedAt = params.get('updatedAt') ?? undefined
    if (!updatedAt && (action === 'reset' || action === 'resume') &&
        isBrowserRequest(req) && !parseRecordId(id)?.preview) {
      return Response.json({ error: '缺少论文版本信息，请刷新页面后再确认翻译。' }, { status: 409 })
    }
    // A text-only exception applies to this paused revision and this request
    // alone. The queue compares the revision again inside the writer lock.
    const output = params.get('output')
    if (output !== null) {
      if (output !== 'text' || params.getAll('output').length !== 1 || action !== 'resume' ||
          params.getAll('action').length !== 1 || params.getAll('updatedAt').length !== 1 || !updatedAt) {
        return Response.json({ error: '请选择有效的翻译方式并重新确认。' }, { status: 400 })
      }
      const previous = await getState(id)
      if (!previous || previous.preview || previous.compileOnly || previous.updatedAt !== updatedAt ||
          previous.stage !== 'paused' || previous.error?.code !== 'LAYOUT_PREFLIGHT') {
        return Response.json({ error: '排版预检记录已变化，请刷新后再操作。' }, { status: 409 })
      }
    }
    const state = await paperAction(id, action, updatedAt, requestedSettingsRevision(req), output ?? 'pdf')
    return Response.json({ state })
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : '操作失败' }, { status: 409 })
  }
}
