import { checkLocalRequest } from '@/lib/local-api'
import { isRunning } from '@/lib/labels'
import { parseRecordId, paperId } from '@/lib/paper-id'
import { getExportSegments, getState } from '@/lib/pipeline'
import { readerSegments } from '@/lib/reader'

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
  if (expected && state?.updatedAt !== expected) return stale()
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
    const latest = await getState(id)
    if (latest?.updatedAt !== state.updatedAt || latest.stage !== state.stage) return stale()
  }
  catch { return new Response('本地译文无法读取，已保留原文件。', { status: 409 }) }
  if (!rows.length) return new Response('尚未生成可导出的正文。', { status: 404 })
  const onlyZh = params.get('mode') === 'zh'
  const arxiv = paperId(state.meta.id, state.meta.version)
  const title = rows.find(s => s.kind === 'title')
  const en = state.meta.title || title?.en
  const zh = (title?.reviewed && title.zh) || state.meta.titleZh || title?.zh
  const warning = notes.length ? '【部分导出】' + notes.join('') : null
  const lines = [warning, zh, !onlyZh || !zh ? en : null, 'https://arxiv.org/abs/' + arxiv, '']
  for (const row of rows) {
    if (row === title) continue
    const tag = row.equation ? '   ' + row.equation : ''
    if (!onlyZh) lines.push(row.en + tag)
    if (row.zh && (onlyZh || row.zh !== row.en)) lines.push(row.zh + tag)
    else if (onlyZh) lines.push(row.en + tag)
    lines.push('')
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
