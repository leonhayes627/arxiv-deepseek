'use client'

import Link from 'next/link'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PaperAction } from '@/lib/pipeline'
import type { PaperState, RetryPlan, Segment } from '@/lib/types'
import { authorNames, badgeClass, needsReview, paperStatus, progressPercent, shouldInspectScan, STAGE_DESC, STAGE_LABEL, STAGE_ORDER } from '@/lib/labels'
import { modelLabel } from '@/lib/models'
import { paperId, paperUrl, recordId } from '@/lib/paper-id'
import { settingsHeaders, useSettings } from './TranslationSettings'
import LayoutCheck from './LayoutCheck'
import Icon from './Icon'
import MathText from './MathText'
import { fitReaderMath } from './reader-print'
import { acceptPaper, followPaper, latestRequest, paperActivity, readPaper, requestPaper } from './paper-session'
import CorrectionDialog, { type ReviewSession } from './CorrectionDialog'

interface SlimSegment {
  id: number
  kind: Segment['kind']
  en: string
  zh: string | null
  status: Segment['status']
  pdfFallback?: boolean
  reason?: string
  equation?: string
  reviewed?: boolean
  review?: string
  verbatim?: boolean
}

export default function PaperView({ initial }: { initial: PaperState }) {
  const { settings, openSettings } = useSettings()
  const [state, setState] = useState(initial)
  const { id, stage, meta, usage } = state
  const api = '/api/papers/' + encodeURIComponent(id)
  const [loaded, setLoaded] = useState<{ revision: string; rows: SlimSegment[] }>()
  const [mode, setMode] = useState<'pdf' | 'parallel' | 'zh'>('pdf')
  const [busy, setBusy] = useState('')
  const [actionRequest] = useState(latestRequest)
  const [offline, setOffline] = useState(false)
  const progress = useRef<ReturnType<typeof followPaper> | null>(null)
  const [error, setError] = useState('')
  const [segmentError, setSegmentError] = useState(false)
  const [loading, setLoading] = useState(false)
  const [retry, setRetry] = useState(0)
  const [fallbackOnly, setFallbackOnly] = useState(false)
  const [review, setReview] = useState<ReviewSession>()
  const [preflight, setPreflight] = useState<{ revision: string; plan?: RetryPlan; error?: string }>()
  const activity = paperActivity(state)
  const running = activity === 'running'
  const elsewhere = activity === 'external'
  const hasPdf = stage === 'done' && !!state.pdfPath
  const showPdf = mode === 'pdf' && hasPdf
  const interrupted = stage === 'failed' || stage === 'paused'
  const duplicatePdf = interrupted && state.error?.code === 'PDF_ALREADY_TRANSLATED'
  const showSegments = !elsewhere && !state.preview && !showPdf && !!state.segmentTotal
  const savedRevision = running ? '' : state.updatedAt
  const inspectScan = shouldInspectScan(state)
  const checkRetry = !!state.fallbackCount && inspectScan
  const checked = inspectScan && preflight?.revision === savedRevision ? preflight : undefined
  const plan = checked?.plan
  const newlyFound = !checkRetry && plan?.remaining && plan.refresh ? plan.remaining : 0
  // Never attach a fresh revision to an old list of segment IDs, including
  // during the render before the effect for a new revision starts.
  const segments = !elsewhere && loaded?.revision === savedRevision ? loaded.rows : []
  const arxiv = paperId(meta.id, meta.version)
  const translatedTitle = meta.titleZh || segments.find(s => s.kind === 'title' && s.zh && s.zh !== s.en)?.zh

  useEffect(() => {
    if (!showSegments) return
    window.addEventListener('beforeprint', fitReaderMath)
    return () => window.removeEventListener('beforeprint', fitReaderMath)
  }, [showSegments])

  // A slow focus refresh can finish after a newer progress event or action.
  const accept = useCallback((next: PaperState) => {
    setState(current => acceptPaper(current, next))
  }, [])

  useEffect(() => actionRequest.cancel, [actionRequest])

  const reconcile = useCallback(async (signal: AbortSignal) => {
    const latest = await readPaper(id, signal)
    if (latest && !signal.aborted) accept(latest)
    return latest
  }, [id, accept])

  useEffect(() => {
    if (!inspectScan || !savedRevision) return
    const controller = new AbortController()
    async function check() {
      try {
        const result = await fetch(api + '?retryPlan=' + encodeURIComponent(savedRevision),
          { cache: 'no-store', signal: controller.signal })
        const data = await result.json()
        if (controller.signal.aborted) return
        if (!result.ok || data.plan?.updatedAt !== savedRevision) {
          setPreflight({ revision: savedRevision, error: data.error || '请刷新后重新检查待补译段落。' })
          if (result.status === 409) void reconcile(controller.signal)
          return
        }
        setPreflight({ revision: savedRevision, plan: data.plan })
      } catch {
        if (!controller.signal.aborted) setPreflight({ revision: savedRevision, error: '本地检查未完成，请重试。' })
      }
    }
    void check()
    return () => controller.abort()
  }, [api, inspectScan, savedRevision, retry, reconcile])

  useEffect(() => {
    if (new URLSearchParams(location.search).get('static') === '1') return
    const monitor = progress.current = followPaper(id, activity, accept, setOffline)
    const visible = () => { if (!document.hidden) void monitor.refresh() }
    window.addEventListener('focus', visible)
    document.addEventListener('visibilitychange', visible)
    return () => {
      window.removeEventListener('focus', visible)
      document.removeEventListener('visibilitychange', visible)
      progress.current = null
      monitor.close()
    }
  }, [id, activity, accept])

  useEffect(() => {
    if (!showSegments || (running && !['translating', 'assembling', 'compiling', 'checking'].includes(stage))) {
      setLoading(false)
      setSegmentError(false)
      return
    }
    const controller = new AbortController()
    let timeout: ReturnType<typeof setTimeout>
    async function load() {
      setLoading(true)
      try {
        const revision = savedRevision ? '?updatedAt=' + encodeURIComponent(savedRevision) : ''
        const res = await fetch(api + '/segments' + revision, { cache: 'no-store', signal: controller.signal })
        const data = await res.json()
        if (controller.signal.aborted) return
        if (res.status === 409 && data.code === 'STALE_REVIEW' && data.state?.id === id &&
            Date.parse(data.state.updatedAt) > Date.parse(savedRevision)) {
          setLoaded(undefined)
          accept(data.state)
          return
        }
        if (!res.ok || !Array.isArray(data.segments) || (savedRevision && data.updatedAt !== savedRevision)) throw new Error()
        setLoaded({ revision: savedRevision, rows: data.segments })
        setSegmentError(false)
      } catch {
        if (!controller.signal.aborted) setSegmentError(true)
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false)
          if (stage === 'translating') timeout = setTimeout(load, 5000)
        }
      }
    }
    void load()
    return () => { clearTimeout(timeout); controller.abort() }
  }, [id, api, showSegments, stage, running, retry, savedRevision, accept])

  async function act(action: PaperAction) {
    if (busy || elsewhere || actionRequest.active) return
    if (state.preview && action !== 'recompile') return
    if (['resume', 'reset'].includes(action) && settings.provider === 'deepseek' && !settings.keySource) {
      openSettings()
      return
    }
    if (action === 'reset' && !window.confirm(`使用 ${modelLabel(settings)} 重新翻译全文？已有段落将重新请求，会产生 API 费用。`)) return
    if (action === 'restore' && !window.confirm('恢复已保存的备份译本？它可能早于最近一次校对。当前译文、校对和 PDF 将被替换。')) return
    if (action === 'resume') {
      const notice = duplicatePdf
        ? '将先检查已有的同版译文。如果它已被移除，将按当前 DeepSeek 设置开始翻译并产生费用。继续吗？'
        : !interrupted && state.fallbackCount
        ? `仅补译未通过校验的 ${state.fallbackCount} 段，保留其他译文。补译会产生 DeepSeek API 费用，继续吗？`
        : '继续翻译将按 DeepSeek 的实际用量计费。已保存的译文会保留，上次已发送但未保存的段落可能重复计费。继续吗？'
      if (!window.confirm(notice)) return
    }
    setBusy(action)
    setError('')
    const signal = actionRequest.begin()
    try {
      const query = new URLSearchParams({ action, updatedAt: state.updatedAt })
      const res = await fetch(api + '?' + query, {
        method: 'POST', headers: action === 'reset' || action === 'resume' ? settingsHeaders(settings) : undefined,
      })
      const data = await res.json()
      if (signal.aborted) return
      if (!res.ok) {
        if (res.status === 409) await reconcile(signal)
        if (!signal.aborted) setError(data.error || '操作失败。')
        return
      }
      if (data.state?.id !== id) throw new Error()
      if (action !== 'pause') {
        accept(data.state)
        setFallbackOnly(false)
        setMode('pdf')
        setLoaded(undefined)
        setRetry(n => n + 1)
      }
    } catch {
      const latest = await reconcile(signal)
      if (!signal.aborted && (!latest || (latest.updatedAt === state.updatedAt && latest.stage === stage))) {
        setError('未能确认操作结果。请先核对论文进度，程序没有自动重试。')
      }
    } finally {
      if (!signal.aborted) {
        actionRequest.cancel()
        setBusy('')
      }
    }
  }

  async function startEdition(preview: boolean) {
    if (busy || elsewhere || actionRequest.active || (!preview && !state.preview)) return
    if (!preview && !settings.keySource) { openSettings(); return }
    if (!preview) {
      const issue = stage === 'failed' || stage === 'degraded' ? '上次试排未能生成 PDF。'
        : state.layout?.status === 'review' ? '上次试排发现需要复核的排版问题。'
        : state.layout?.status === 'partial' ? '上次试排的排版检查未完成。' : ''
      const warning = issue ? issue + '正式译本可能仍有排版问题。可以取消后点击“重新试排”免费重试。\n\n' : ''
      if (!window.confirm(warning + '使用 ' + modelLabel(settings) + ' 正式翻译这篇论文？新版本按实际用量计费，已有同版译本会直接打开。')) return
    }
    setBusy(preview ? 'preview' : 'translate')
    setError('')
    const signal = actionRequest.begin()
    try {
      const target = await requestPaper({ input: arxiv, preview, preservePages: preview || !!state.preservePages },
        signal, settingsHeaders(settings))
      if (signal.aborted) return
      window.location.assign(paperUrl(target))
    } catch (e) {
      if (signal.aborted) return
      setError(e instanceof Error ? e.message : '提交失败。')
      actionRequest.cancel()
      setBusy('')
    }
  }

  const idx = STAGE_ORDER.indexOf(stage)
  const fallback = segments.filter(s => s.status === 'fallback' || s.status === 'failed')
  const rows = fallbackOnly && fallback.length ? fallback : segments
  const canResume = interrupted && !elsewhere && !state.compileOnly && !duplicatePdf
  const onlyZh = mode === 'zh'
  const canReview = !state.preview && !running && !interrupted && !busy && !segmentError && loaded?.revision === state.updatedAt
  const concerns = segments.filter(s => s.review)

  function startReview(segment?: number) {
    if (!canReview || !loaded) return
    const editable = segments.filter(s => s.id >= 0 && s.status !== 'pending').map(s => ({
      id: s.id, en: s.en, zh: s.zh, problem: s.review || s.reason ||
        ((s.status === 'fallback' || s.status === 'failed') ? '该段尚未通过翻译校验。' : undefined),
    }))
    if (!editable.length) return
    const preferred = segment ?? concerns[0]?.id
    const selected = editable.findIndex(s => preferred === undefined ? !!s.problem : s.id === preferred)
    setReview({ rows: editable, selected: Math.max(0, selected), updatedAt: loaded.revision })
  }

  return (
    <main className="shell">
      <div className="paper-head">
        <Link href="/" className="back"><Icon name="back" size={16} />翻译记录</Link>
        <h1 className="paper-title">{translatedTitle || meta.title || arxiv}</h1>
        {translatedTitle && meta.title && <p className="paper-title-zh" lang="en">{meta.title}</p>}
        <div className="meta-line">
          <a href={'https://arxiv.org/abs/' + arxiv} target="_blank" rel="noreferrer">arXiv:{arxiv}</a>
          {!!meta.authors?.length && <span>{authorNames(meta.authors)}</span>}
          {meta.primaryClass && <span>{meta.primaryClass}</span>}
          {state.translation && <span title={state.translation.model}>{modelLabel(state.translation)}</span>}
          {usage && <span title={`输入 ${usage.promptTokens}，输出 ${usage.completionTokens}`}>
            模型已回复 {usage.requests} 次 · {(usage.promptTokens + usage.completionTokens).toLocaleString('zh-CN')} tokens
          </span>}
          <span className={needsReview(state) || newlyFound ? 'badge warn' : badgeClass(stage)}>
            {elsewhere ? '其他窗口处理中' : newlyFound ? '新发现 ' + newlyFound + ' 段待核对' : paperStatus(state)}
          </span>
        </div>

        <div className="actions">
          {hasPdf && <a className="btn" href={api + '/pdf?download=1&v=' + encodeURIComponent(state.updatedAt)} download><Icon name="download" size={16} />{state.preview ? '下载试排样张' : '下载中文 PDF'}</a>}
          {elsewhere && <button className="btn btn-ghost" onClick={() => void progress.current?.refresh()}>刷新状态</button>}
          {state.preview && activity === 'idle' && <>
            <button className="btn btn-ghost" disabled={!!busy} onClick={() => void act('recompile')}>重新试排</button>
            <button className="btn btn-ghost" disabled={!!busy} onClick={() => void startEdition(false)}>正式翻译</button>
          </>}
          {activity === 'idle' && !state.pdfSource && !state.preservePages &&
            (state.preview || interrupted || stage === 'degraded' || state.layout?.status === 'review') &&
            <button className="btn btn-ghost" disabled={!!busy} onClick={() => void startEdition(true)}
              title="保留每一页原稿，使用占位文字免费试排对照页">免费试排原页对照</button>}
          {!state.preview && canResume && <button className="btn" disabled={!!busy} onClick={() => void act('resume')}>
            {state.segmentDone ? '继续翻译' : '重试'}</button>}
          <a className="btn btn-ghost" href={'https://arxiv.org/pdf/' + arxiv} target="_blank" rel="noreferrer">
            英文原版 PDF <Icon name="external" size={15} />
          </a>
          {stage === 'translating' && <button className="btn btn-ghost" disabled={!!busy} onClick={() => void act('pause')}>
            <Icon name="pause" size={15} />暂停翻译</button>}
          {duplicatePdf && <>
            <Link className="btn" href={paperUrl(recordId(arxiv, false, !state.preservePages))}>打开已有译本</Link>
            <button className="btn btn-ghost" disabled={!!busy} onClick={() => void act('resume')}
              title="仅在已有译本被移除后重新翻译，可能产生 API 费用">重新检查并继续</button>
          </>}
          {!state.preview && activity === 'idle' && !duplicatePdf && <>
            {interrupted && <button className="btn btn-ghost" onClick={openSettings}>翻译设置</button>}
            {checkRetry && !plan?.refresh && !checked?.error && <button className="btn btn-ghost" disabled={!!busy || !plan}
              onClick={() => void act('resume')}>{plan ? '补译 ' + state.fallbackCount + ' 段' : '正在检查待补译段落'}</button>}
            {(!interrupted || state.compileOnly || !!state.segmentDone) && !!state.segmentTotal &&
              <button className="btn btn-ghost" onClick={() => void act('recompile')} disabled={!!busy}
                title="仅使用本地译文，不请求翻译模型">{plan?.refresh ? '免费修复并重新编译'
                  : interrupted && !state.compileOnly ? '免费重编已有译文' : '重新编译'}</button>}
            <button className="btn btn-ghost" onClick={() => void act('reset')} disabled={!!busy}
              title={`使用 ${modelLabel(settings)} 重新翻译全文`}>重新翻译</button>
            {state.previousAvailable && <button className="btn btn-ghost" onClick={() => void act('restore')} disabled={!!busy}>
              恢复上次译本</button>}
          </>}
          {busy && <span className="spin" aria-label="处理中" />}
        </div>
        {error && <div role="alert" className="notice err">{error}</div>}
        {offline && <div role="status" className="notice">
          暂时无法读取论文状态。{activity !== 'idle' && '正在重新连接，本页不会重复提交翻译。'}{' '}
          {!elsewhere && <button className="text-btn" onClick={() => void progress.current?.refresh()}>重新连接</button>}
        </div>}
        {state.preview && <div className="notice" role="status">免费试排使用中文占位文字，仅供检查图表、公式和分页。未调用 DeepSeek，样张和正式译本分开保存。</div>}
        {state.pdfSource && <div className="notice">
          原稿共 {state.pdfSource.pages} 页，其中 {state.pdfSource.textPages} 页可提取正文。对照版保留完整原页，公式、图表和未识别的内容请查看原页。
          {state.pdfSource.orientation === 'preview' && ' 已用本地缩略图核对页面方向。'}
          {state.pdfSource.orientation === 'unknown' && <strong> 未能验证原页方向，旋转页面可能缺少部分译文，请对照原页核对。</strong>}
        </div>}
        {running && <>
          <div className="stages">
            {STAGE_ORDER.map((s, i) => {
              const inner = s === 'translating' && state.segmentTotal > 0 ? state.segmentDone / state.segmentTotal * 100
                : i < idx ? 100 : 0
              return (
                <div key={s} className={i < idx ? 'stage done' : i === idx ? 'stage active' : 'stage'} title={STAGE_DESC[s]}>
                  {state.preview && s === 'translating' ? '填充样张' : STAGE_LABEL[s]}<div className="stage-bar" style={{ width: inner + '%' }} />
                </div>
              )
            })}
          </div>
          <p className="progress-note" role="status">
            {stage === 'translating' ? `已处理 ${state.segmentDone} / ${state.segmentTotal} 段` : STAGE_DESC[stage]}
            {` · 总进度 ${progressPercent(state).toFixed(0)}%`}
          </p>
        </>}
        {interrupted && <div className={'notice' + (stage === 'failed' ? ' err' : '')} role="status">
          {state.error?.message || '任务中断。'}{!!state.segmentTotal && ` 已处理 ${state.segmentDone} / ${state.segmentTotal} 段。`}
        </div>}
        {(stage === 'degraded' || !!state.warnings.length || checkRetry || plan?.refresh || !!checked?.error) && <div className="notice">
          {stage === 'degraded' && <div>{state.preview ? '样张未能生成，未产生翻译费用。' : '中文 PDF 未生成，可逐段对照阅读或导出文本。'}</div>}
          {state.warnings.map((w, i) => <div key={i}>{w}</div>)}
          {plan?.refresh && <div className="repair-plan" role="status">
            {!!newlyFound && '这份旧译本还有未识别的内容。'}
            {!!plan.preserved && '可原样保留 ' + plan.preserved + ' 处代码标识符。'}
            {!!plan.localized && '可在本地翻译 ' + plan.localized + ' 个短标签。'}
            {!!plan.added && '新识别出 ' + plan.added + ' 段文字。'}
            {plan.remaining ? '预计重编后还需核对 ' + plan.remaining + ' 段。' : '预计无需付费补译。'}
            请先点「免费修复并重新编译」，不会调用 DeepSeek。
          </div>}
          {checked?.error && <div className="repair-plan" role="alert">{checked.error}{' '}
            <button className="text-btn" onClick={() => { setPreflight(undefined); setRetry(n => n + 1) }}>重新检查</button>
          </div>}
          {checkRetry && !(fallbackOnly && showSegments) && <button className="text-btn" onClick={() => {
            setMode('parallel'); setFallbackOnly(true)
          }}>查看未译段落和原因</button>}
        </div>}
        {hasPdf && state.layout && <LayoutCheck report={state.layout} pdf={api + '/pdf?v=' + encodeURIComponent(state.updatedAt)} />}
        {!!state.notes?.length && <details>
          <summary>编译处理说明（{state.notes.length} 项）</summary>
          {state.notes.map((n, i) => <div key={i}>{n}</div>)}
        </details>}
      </div>

      {!state.preview && (hasPdf || showSegments) && (
        <nav className="reading-controls" aria-label="阅读方式">
          {hasPdf && <button aria-pressed={showPdf} onClick={() => setMode('pdf')}>中文 PDF</button>}
          <button aria-pressed={!showPdf && !onlyZh} onClick={() => setMode('parallel')}>逐段对照</button>
          <button aria-pressed={onlyZh} onClick={() => setMode('zh')}>中文正文</button>
          {showPdf && <a className="export-text" href={api + '/pdf?v=' + encodeURIComponent(state.updatedAt)}
            target="_blank" rel="noreferrer"><Icon name="external" size={15} />独立阅读</a>}
          {!showPdf && !!segments.length && <>
            {canReview && segments.some(s => s.id >= 0) && <button onClick={() => startReview()}
              title="校对任意段落，保存后在本机重新编译，不调用翻译接口">校对译文{concerns.length ? ' · ' + concerns.length + ' 处疑点' : ''}</button>}
            {rows.some(s => s.kind === 'heading') && <select aria-label="跳转章节" value="" onChange={e => {
              if (e.target.value) document.getElementById('seg-' + e.target.value)?.scrollIntoView({ block: 'start' })
            }}>
              <option value="">跳转章节</option>
              {rows.filter(s => s.kind === 'heading').map(s => <option key={s.id} value={s.id}>{s.zh || s.en}</option>)}
            </select>}
            {fallback.length > 0 && <button aria-pressed={fallbackOnly} onClick={() => setFallbackOnly(!fallbackOnly)}>
              仅看回退段落 ({fallback.length})</button>}
            {!running && <>
              <button className="print-reader" onClick={() => void document.fonts.ready.then(() => window.print())}
                title="打印当前阅读内容。在打印窗口选择另存为 PDF 即可保存。">打印 / 存 PDF</button>
              <a className="export-text" href={api + '/text?mode=' + (onlyZh ? 'zh' : 'parallel') +
                '&updatedAt=' + encodeURIComponent(savedRevision)} download>
                <Icon name="download" size={15} />{onlyZh ? '导出中文' : '导出双语'}</a>
            </>}
          </>}
        </nav>
      )}
      {showPdf ? (
        <object key={state.updatedAt} className="paper-preview" data={api + '/pdf?v=' + encodeURIComponent(state.updatedAt) + '#view=FitH'}
          type="application/pdf" aria-label={state.preview ? '试排样张' : '中文论文 PDF'}>
          <a href={api + '/pdf?v=' + encodeURIComponent(state.updatedAt)}>打开中文 PDF</a>
        </object>
      ) : state.preview || elsewhere ? null : <>
        {segmentError && <p className="notice err">加载对照数据失败。<button className="text-btn" onClick={() => setRetry(n => n + 1)}>重试</button></p>}
        {!rows.length && (loading || running) && <div aria-label="加载段落">
          {['70%', '92%', '85%', '60%'].map(width => <div className="skeleton" key={width} style={{ width }} />)}
        </div>}
        {!rows.length && !loading && !running && !interrupted && !segmentError && <div className="empty">暂无可显示的段落。</div>}
        {!!rows.length && <div className={`reader${onlyZh ? ' only-zh' : ''}`}>
          <div className="print-title">{onlyZh ? '中文正文' : '逐段中英对照'}{fallbackOnly && fallback.length > 0 ? ' · 仅未通过校验的段落' : ''} · arXiv {arxiv}</div>
          {rows.map(s => {
            const cls = s.kind === 'title' || s.kind === 'heading' ? 'h' : s.kind === 'caption' ? 'caption' : ''
            return <div className="reader-row" key={s.id}>
              {!onlyZh && <div className={`reader-cell en ${cls}`} lang="en">
                <MathText text={s.en} />
                {s.equation && <span className="equation-number">{s.equation}</span>}
              </div>}
              <div id={'seg-' + s.id} className={`reader-cell zh ${cls}`}>
                {s.zh ? <>
                  <MathText text={s.zh} />
                  {s.equation && <span className="equation-number">{s.equation}</span>}
                  {s.reviewed && <span className="reviewed-tag">已校对</span>}
                  {s.verbatim && <span className="code-tag">代码原名</span>}
                  {(s.status === 'fallback' || s.status === 'failed') && <span className="fallback-tag" title={s.reason}>
                    {s.pdfFallback ? 'PDF 中保留原文' : '原文'}
                  </span>}
                  {canReview && !s.pdfFallback && (s.status === 'fallback' || s.status === 'failed') && s.reason &&
                    <span className="review-note">{s.reason}</span>}
                  {canReview && s.review && <span className="review-note">{s.review}</span>}
                  {canReview && (s.review || s.status === 'fallback' || s.status === 'failed') && s.id >= 0 &&
                    <button className="text-btn correct-link" onClick={() => startReview(s.id)}>校对此段</button>}
                </> : running ? <span className="skeleton" style={{ display: 'block', width: '80%' }} /> :
                  <span className="progress-note">{onlyZh && s.en}（尚未翻译）</span>}
              </div>
            </div>
          })}
        </div>}
      </>}
      {review && <CorrectionDialog api={api} session={review} stale={elsewhere || review.updatedAt !== state.updatedAt} onRevision={accept}
        restoreAvailable={!!state.previousAvailable} onClose={() => setReview(undefined)}
        onSaved={next => {
          setReview(undefined)
          setLoaded(undefined)
          setMode('pdf')
          setError('')
          setFallbackOnly(false)
          setRetry(n => n + 1)
          accept(next)
          window.scrollTo({ top: 0 })
        }} />}
    </main>
  )
}
