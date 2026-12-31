import { checkLocalRequest } from '@/lib/local-api'
import { authorNames, isRunning } from '@/lib/labels'
import { parseRecordId, paperId } from '@/lib/paper-id'
import { getExportSegments, getState } from '@/lib/pipeline'
import { readerSegments } from '@/lib/reader'
import { displayTitle } from '@/lib/latex/title'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = checkLocalRequest(req)
  if (denied) return denied
  const { id } = await ctx.params
  const record = parseRecordId(id)
  let state
  try { state = record && !record.preview ? await getState(id) : null }
  catch { return new Response('本地记录无法读取，已保留原文件。', { status: 409 }) }
  const params = new URL(req.url).searchParams
  const expected = params.get('updatedAt')
  const stale = () => new Response('译本已更新，请刷新论文页面后重新导出。', { status: 409 })
  if (state?.error?.code === 'ACTIVE_ELSEWHERE' || state?.error?.code === 'RESTORE_INTERRUPTED' ||
      (expected !== null && state?.updatedAt !== expected)) return stale()
  if (!state || state.preview || !state.segmentTotal) return new Response('暂无可导出的译文。', { status: 404 })
  if (isRunning(state.stage)) return new Response('请在任务结束后导出。', { status: 409 })
  let rows
  const notes: string[] = []
  try {
    const saved = await getExportSegments(id)
    if (!saved.length || saved.length > state.segmentTotal) {
      return new Response('本地段落与任务记录不符，请刷新后重试或检查旧译本。', { status: 409 })
    }
    if (saved.length < state.segmentTotal) {
      notes.push('记录共 ' + state.segmentTotal + ' 段，仅找到 ' + saved.length + ' 段，缺失段落未导出。')
    }
    const unfinished = saved.filter(s => !s.runningTitle && (s.status === 'pending' || s.status === 'failed' ||
      (s.status === 'fallback' && !s.zhPayload))).length
    if (unfinished) notes.push('有 ' + unfinished + ' 段尚无译文，已保留原文。')
    rows = await readerSegments(id, saved)
    if (rows[0]?.missingSource) notes.push('部分章节源码缺失，已导出保存的段落。独立公式和引用编号可能不完整。')
    const latest = await getState(id)
    if (latest?.updatedAt !== state.updatedAt || latest.stage !== state.stage || latest.error?.code === 'ACTIVE_ELSEWHERE') return stale()
  }
  catch { return new Response('本地译文无法读取，已保留原文件。', { status: 409 }) }
  if (!rows.length) return new Response('尚未生成可导出的正文。', { status: 404 })
  const onlyZh = params.get('mode') === 'zh'
  const arxiv = paperId(state.meta.id, state.meta.version)
  const title = rows.find(s => s.kind === 'title')
  const en = displayTitle(state.meta.title ?? '') || title?.en
  const zh = (title?.reviewed && title.zh) || state.meta.titleZh?.trim() || title?.zh
  const warning = notes.length ? '【部分导出】' + notes.join('') : null
  const heading = new Set([zh, !onlyZh || !zh ? en : null].filter((s): s is string => !!s))
  const authors = authorNames(state.meta.authors ?? [], Infinity)
  const lines = [warning, ...heading, authors || null, 'https://arxiv.org/abs/' + arxiv, '']
  for (const row of rows) {
    const tag = row.equation ? '   ' + row.equation : ''
    const content = onlyZh ? [row.zh || row.en] : [row.en, ...(row.zh && row.zh !== row.en ? [row.zh] : [])]
    // Series and manuscript titles can differ, or only one language may
    // have been corrected. Suppress only text actually in this export.
    const visible = row === title ? content.filter(s => !heading.has(s + tag)) : content
    if (visible.length) lines.push(...visible.map(s => s + tag), '')
  }
  const stem = id.replace(/[^a-zA-Z0-9.-]+/g, '-')
  const suffix = onlyZh ? '中文' : '双语'
  const name = stem + '-' + suffix + (warning ? '-部分' : '') + '.txt'
  return new Response('\ufeff' + lines.filter(s => s != null).join('\r\n'), {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': 'attachment; filename="' + stem + (onlyZh ? '-zh' : '-bilingual') +
        '.txt"; filename*=UTF-8\'\'' + encodeURIComponent(name),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
