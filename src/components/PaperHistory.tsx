'use client'

import Link from 'next/link'
import { useEffect, useMemo, useState } from 'react'
import { badgeClass, needsReview } from '@/lib/labels'
import type { PaperState } from '@/lib/types'
import { paperId, paperUrl } from '@/lib/paper-id'
import { validRecord } from '@/lib/paper-state'
import { modelLabel } from '@/lib/models'
import Icon from './Icon'
import { latestRequest, paperActivity } from './paper-session'
import { HISTORY_PAGE_SIZE, searchHistory, statusText } from './reader-state'

type HistoryView = { papers: PaperState[]; unavailable: boolean; unreadable: number; knownRecords: boolean }

export function refreshedHistory(last: HistoryView, data: {
  papers?: PaperState[]; unavailable?: boolean; unreadable?: number; missing?: boolean
} | null): HistoryView {
  const stale = { ...last, unavailable: true, unreadable: 0 }
  if (!Array.isArray(data?.papers) || (data.unavailable !== undefined && data.unavailable !== false) ||
      (data.unreadable !== undefined && (!Number.isSafeInteger(data.unreadable) || data.unreadable < 0)) ||
      (data.missing !== undefined && typeof data.missing !== 'boolean')) return stale
  for (const p of data.papers) {
    // An in-progress restore can briefly be shown as paused in another window.
    const transient = p?.stage === 'paused' && p.error?.code === 'ACTIVE_ELSEWHERE'
    if (!validRecord(transient ? { ...p, restoringTarget: undefined } : p) ||
        (p.meta.primaryClass !== undefined && typeof p.meta.primaryClass !== 'string')) return stale
  }
  // A first launch may have no directory. Once any record was observed,
  // even an unreadable one, only a confirmed empty listing clears it.
  const unreadable = data.unreadable ?? 0
  if (!data.papers.length && (unreadable || (data.missing && last.knownRecords))) {
    return { ...stale, unreadable, knownRecords: true }
  }
  return { papers: data.papers, unavailable: false, unreadable, knownRecords: data.papers.length > 0 }
}

export default function PaperHistory({ initial, initialUnreadable = 0, initialUnavailable = false }: {
  initial: PaperState[]; initialUnreadable?: number; initialUnavailable?: boolean
}) {
  const [{ papers, unreadable, unavailable }, setHistory] = useState({
    papers: initial, unreadable: initialUnreadable, unavailable: initialUnavailable || (!!initialUnreadable && !initial.length),
    knownRecords: initial.length > 0 || initialUnreadable > 0,
  })
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('')
  const [limit, setLimit] = useState(HISTORY_PAGE_SIZE)
  const [retry, setRetry] = useState(0)
  const active = papers.some(p => paperActivity(p) !== 'idle')
  useEffect(() => {
    const requests = latestRequest()
    const failed = () => setHistory(last => refreshedHistory(last, null))
    let timer: ReturnType<typeof setTimeout> | undefined
    async function refresh() {
      clearTimeout(timer)
      if (document.hidden) return
      const signal = requests.begin()
      // If a stalled connection never settles, replace it with a fresh
      // read. Otherwise leave four seconds between completed polls.
      timer = setTimeout(() => {
        if (signal.aborted) return
        failed()
        if (active) void refresh()
      }, 15000)
      try {
        const r = await fetch('/api/papers?view=summary', { signal, cache: 'no-store' })
        const data = r.ok ? await r.json() : null
        if (signal.aborted) return
        setHistory(last => refreshedHistory(last, data))
      } catch {
        if (!signal.aborted) failed()
      } finally {
        if (!signal.aborted) {
          clearTimeout(timer)
          if (active) timer = setTimeout(refresh, 4000)
        }
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      requests.cancel()
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
      clearTimeout(timer)
    }
  }, [active, retry])
  const shown = useMemo(() => searchHistory(papers, query, filter), [papers, query, filter])

  return (
    <section className="history">
      <div className="history-bar">
        <h2>翻译记录 <span className="count">{shown.length}</span></h2>
        <div className="history-tools">
          <label className="search">
            <Icon name="search" size={16} />
            <input type="search" placeholder="标题、作者、编号或链接" aria-label="搜索翻译记录" value={query}
              onChange={e => { setQuery(e.target.value); setLimit(HISTORY_PAGE_SIZE) }} />
          </label>
          <label className="filter">
            <Icon name="filter" size={16} />
            <select aria-label="按状态筛选" value={filter} onChange={e => { setFilter(e.target.value); setLimit(HISTORY_PAGE_SIZE) }}>
              <option value="">全部状态</option>
              <option value="done">已完成</option>
              <option value="preview">试排样张</option>
              <option value="running">进行中</option>
              <option value="degraded">仅对照</option>
              <option value="unfinished">需处理</option>
            </select>
          </label>
        </div>
      </div>
      {(unavailable || !!unreadable) && <div className="notice" role="status">
        {unreadable ? '有 ' + unreadable + ' 条本地记录无法读取。' : '暂时无法读取最新翻译记录。'}
        {unavailable && shown.length > 0 && '下方为上次读取的记录，暂时无法打开。'}
        请检查论文库及访问权限，核对记录后再提交翻译。{' '}
        <button className="text-btn" onClick={() => setRetry(n => n + 1)}>重新加载</button>
      </div>}
      {unavailable && !papers.length ? null : shown.length === 0 ? <div className="empty">
        {papers.length ? <>没有符合条件的记录。<button className="text-btn" onClick={() => { setQuery(''); setFilter(''); setLimit(HISTORY_PAGE_SIZE) }}>清空筛选</button></>
          : '暂无翻译记录。输入 arXiv 编号即可创建第一篇译本。'}
      </div> : (
        <div className="list">
          {shown.slice(0, limit).map(p => {
            const details = (
              <>
                <span className="row-icon"><Icon name="file" size={20} /></span>
                <div className="row-main">
                  <div className="row-title" title={p.meta.title}>{p.preview && '【试排】'}{p.meta.titleZh || p.meta.title || paperId(p.meta.id, p.meta.version)}</div>
                  <div className="row-sub">
                    <span>{paperId(p.meta.id, p.meta.version)}</span>
                    {(p.preservePages || p.pdfSource) && <span>原页对照</span>}
                    {p.meta.primaryClass && <span>{p.meta.primaryClass}</span>}
                    {!!p.segmentTotal && <span>{p.stage === 'translating' && p.segmentDone + ' / '}{p.segmentTotal} 段</span>}
                    {p.translation && <span>{modelLabel(p.translation)}</span>}
                  </div>
                </div>
                <time dateTime={p.updatedAt} className="row-date">{p.updatedAt.slice(0, 10)}</time>
                <span className={unavailable || needsReview(p) ? 'badge warn' : badgeClass(p.stage)}>
                  {unavailable ? '上次记录' : statusText(p)}
                </span>
                {!unavailable && <Icon name="chevron" size={16} />}
              </>
            )
            return <article key={p.id} className="row">
              {unavailable ? <div className="row-link" aria-disabled="true">{details}</div>
                : <Link href={paperUrl(p.id)} prefetch={false} className="row-link">{details}</Link>}
              {!unavailable && p.stage === 'done' && p.pdfPath && <a className="icon-btn quick-download"
                aria-label={'下载 ' + paperId(p.meta.id, p.meta.version) + (p.preview ? ' 试排样张' : ' 中文 PDF')}
                title={p.preview ? '下载试排样张' : '下载中文 PDF'}
                href={`/api/papers/${encodeURIComponent(p.id)}/pdf?download=1&v=${encodeURIComponent(p.updatedAt)}`} download><Icon name="download" size={17} /></a>}
            </article>
          })}
          {limit < shown.length && <div className="history-more">
            <span aria-live="polite">已显示 {limit} / {shown.length} 篇</span>
            <button type="button" className="text-btn" onClick={() => setLimit(n => n + HISTORY_PAGE_SIZE)}>
              再显示 {Math.min(HISTORY_PAGE_SIZE, shown.length - limit)} 篇
            </button>
          </div>}
        </div>
      )}
    </section>
  )
}
