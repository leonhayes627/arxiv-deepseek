'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { badgeClass, needsReview, paperStatus } from '@/lib/labels'
import type { PaperState } from '@/lib/types'
import { paperId, paperUrl } from '@/lib/paper-id'
import { modelLabel } from '@/lib/models'
import Icon from './Icon'
import { latestRequest, paperActivity } from './paper-session'

function group(p: PaperState) {
  if (paperActivity(p) !== 'idle') return 'running'
  if (p.stage === 'failed' || p.stage === 'paused' || needsReview(p)) return 'unfinished'
  return p.preview ? 'preview' : p.stage
}

export default function PaperHistory({ initial }: { initial: PaperState[] }) {
  const [papers, setPapers] = useState(initial)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('')
  const active = papers.some(p => paperActivity(p) !== 'idle')
  useEffect(() => {
    const requests = latestRequest()
    let timer: ReturnType<typeof setTimeout> | undefined
    async function refresh() {
      clearTimeout(timer)
      if (document.hidden) return
      const signal = requests.begin()
      // If a stalled connection never settles, replace it with a fresh
      // read. Otherwise leave four seconds between completed polls.
      if (active) timer = setTimeout(refresh, 15000)
      try {
        const r = await fetch('/api/papers', { signal, cache: 'no-store' })
        const data = r.ok && await r.json()
        if (!signal.aborted && Array.isArray(data?.papers)) setPapers(data.papers)
      } catch { /* 网络恢复后刷新 */ }
      finally {
        if (active && !signal.aborted) {
          clearTimeout(timer)
          timer = setTimeout(refresh, 4000)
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
  }, [active])
  const needle = query.trim().toLowerCase()
  const shown = papers.filter(p =>
    (!filter || (filter === 'preview' ? !!p.preview : group(p) === filter)) &&
    (!needle || [p.id, p.meta.titleZh, p.meta.title, ...p.meta.authors ?? []].join(' ').toLowerCase().includes(needle)))

  return (
    <section className="history">
      <div className="history-bar">
        <h2>翻译记录 <span className="count">{shown.length}</span></h2>
        <div className="history-tools">
          <label className="search">
            <Icon name="search" size={16} />
            <input type="search" placeholder="搜索标题、作者或编号" aria-label="搜索翻译记录" value={query}
              onChange={e => setQuery(e.target.value)} />
          </label>
          <label className="filter">
            <Icon name="filter" size={16} />
            <select aria-label="按状态筛选" value={filter} onChange={e => setFilter(e.target.value)}>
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
      {shown.length === 0 ? <div className="empty">
        {papers.length ? <>没有符合条件的记录。<button className="text-btn" onClick={() => { setQuery(''); setFilter('') }}>清空筛选</button></>
          : '暂无翻译记录。输入 arXiv 编号即可创建第一篇译本。'}
      </div> : (
        <div className="list">
          {shown.map(p => (
            <article key={p.id} className="row">
              <Link href={paperUrl(p.id)} className="row-link">
                <span className="row-icon"><Icon name="file" size={20} /></span>
                <div className="row-main">
                  <div className="row-title" title={p.meta.title}>{p.preview && '【试排】'}{p.meta.titleZh || p.meta.title || paperId(p.meta.id, p.meta.version)}</div>
                  <div className="row-sub">
                    <span>{paperId(p.meta.id, p.meta.version)}</span>
                    {(p.preservePages || p.pdfSource) && <span>原页对照</span>}
                    {p.meta.primaryClass && <span>{p.meta.primaryClass}</span>}
                    {!!p.segmentTotal && <span>{p.segmentTotal} 段</span>}
                    {p.translation && <span>{modelLabel(p.translation)}</span>}
                  </div>
                </div>
                <time dateTime={p.updatedAt} className="row-date">{p.updatedAt.slice(0, 10)}</time>
                <span className={needsReview(p) ? 'badge warn' : badgeClass(p.stage)}>
                  {paperActivity(p) === 'external' ? '其他窗口处理中' : paperStatus(p)}
                </span>
                <Icon name="chevron" size={16} />
              </Link>
              {p.stage === 'done' && p.pdfPath && <a className="icon-btn quick-download"
                aria-label={'下载 ' + paperId(p.meta.id, p.meta.version) + (p.preview ? ' 试排样张' : ' 中文 PDF')}
                title={p.preview ? '下载试排样张' : '下载中文 PDF'}
                href={`/api/papers/${encodeURIComponent(p.id)}/pdf?download=1&v=${encodeURIComponent(p.updatedAt)}`} download><Icon name="download" size={17} /></a>}
            </article>
          ))}
        </div>
      )}
    </section>
  )
}
