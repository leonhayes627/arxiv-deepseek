import { NextResponse } from 'next/server'
import { getReviewText, getSegments, getState, reviewPaper } from '@/lib/pipeline'
import { checkLocalRequest, readBody } from '@/lib/local-api'
import { CorrectionError } from '@/lib/corrections'
import { reviewRequestLimit } from '@/lib/correction-draft'
import { readerSegments } from '@/lib/reader'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Context = { params: Promise<{ id: string }> }
const noCache = { headers: { 'Cache-Control': 'no-store' } }

async function staleRevision(id: string, expected: unknown) {
  const state = await getState(id).catch(() => null)
  if (state?.error?.code === 'ACTIVE_ELSEWHERE' || state?.error?.code === 'RESTORE_INTERRUPTED' ||
      (typeof expected === 'string' && expected && state?.updatedAt !== expected)) {
    return NextResponse.json({ code: 'STALE_REVIEW', error: '译本已更新，请重新核对。', state },
      { ...noCache, status: 409 })
  }
}

export async function GET(req: Request, ctx: Context) {
  const denied = checkLocalRequest(req)
  if (denied) return denied
  const { id } = await ctx.params
  const params = new URL(req.url).searchParams
  const updatedAt = params.get('updatedAt')
  try {
    const edit = params.get('edit')
    if (edit !== null) {
      if (!/^\d{1,9}$/.test(edit)) throw new Error('无效的段落编号。')
      const info = await getReviewText(id, updatedAt, Number(edit))
      return await staleRevision(id, updatedAt) ?? NextResponse.json(info, noCache)
    }
    if (id.startsWith('preview-')) return NextResponse.json({ segments: [] }, noCache)
    // Rendering references and equations may span a recompile in another tab.
    // A revision is only valid if it matches on both sides of that work.
    const conflict = await staleRevision(id, updatedAt)
    if (conflict) return conflict
    const segments = await readerSegments(id, await getSegments(id))
    return await staleRevision(id, updatedAt) ?? NextResponse.json({ segments, updatedAt: updatedAt || undefined }, noCache)
  } catch (e) {
    return await staleRevision(id, updatedAt) ??
      NextResponse.json({ error: e instanceof Error ? e.message : '无法读取译文。' }, { ...noCache, status: 409 })
  }
}

export async function POST(req: Request, ctx: Context) {
  const denied = checkLocalRequest(req)
  if (denied) return denied
  const { id } = await ctx.params
  let updatedAt: unknown
  try {
    const { action, updatedAt: revision, edits } = await readBody(req, reviewRequestLimit)
    updatedAt = revision
    if (action !== 'apply' && action !== 'check' && action !== 'draft') throw new Error('无效的校对操作。')
    return NextResponse.json(await reviewPaper(id, updatedAt, edits, action === 'draft' ? 'draft' : action === 'check'), noCache)
  } catch (e) {
    if (e instanceof CorrectionError) return NextResponse.json({ error: e.message, invalidId: e.invalidId }, { status: 400 })
    return await staleRevision(id, updatedAt) ??
      NextResponse.json({ error: e instanceof Error ? e.message : '校对失败，原译文已保留。' }, { ...noCache, status: 409 })
  }
}
