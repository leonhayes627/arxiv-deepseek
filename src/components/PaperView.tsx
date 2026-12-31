'use client'

import Link from 'next/link'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PaperAction } from '@/lib/pipeline'
import type { PaperState, RetryPlan } from '@/lib/types'
import { authorNames, badgeClass, needsReview, progressPercent, shouldInspectScan, STAGE_DESC, STAGE_LABEL, STAGE_ORDER } from '@/lib/labels'
import { modelLabel } from '@/lib/models'
import { paperId, paperUrl, recordId } from '@/lib/paper-id'
import { settingsHeaders, useSettings } from './TranslationSettings'
import LayoutCheck from './LayoutCheck'
import Icon from './Icon'
import MathText from './MathText'
import { clearPrintMath, fitReaderMath, printRow, readerPrintRequest, readerTitles } from './reader-print'
import { acceptPaper, confirmedAction, followPaper, latestRequest, localErrorText, paperActivity, type PaperReadIssue, PaperReplyError,
  postPaper, readPaper, readRetryPlan, requestPaper, sameRevisionWrite, uncertainAction } from './paper-session'
import { useSlowRead } from './useSlowRead'
import { chapterScrollDistance, hasSavedText, readerPosition, readerRows, restoreReaderPosition, statusText,
  type ReaderFilter, type ReaderPosition, type ReaderSegment } from './reader-state'
import CorrectionDialog, { type ReviewSession } from './CorrectionDialog'

export function PendingReaderText({ row, onlyZh }: { row: ReaderSegment; onlyZh: boolean }) {
  return <>
    {onlyZh && <span lang="en">
      <MathText text={row.en} />
      {row.equation && <span className="equation-number">{row.equation}</span>}
    </span>}
    <span className="progress-note">（尚未翻译）</span>
  </>
}

export default function PaperView({ initial }: { initial: PaperState }) {
  const { settings, openSettings, submissionError } = useSettings()
  const [state, setState] = useState(initial)
  const { id, stage, meta, usage } = state
  const api = '/api/papers/' + encodeURIComponent(id)
  const [loaded, setLoaded] = useState<{ revision: string; rows: ReaderSegment[] }>()
  const [mode, setMode] = useState<'pdf' | 'parallel' | 'zh'>('pdf')
  const [busy, setBusy] = useState('')
  const [actionRequest] = useState(latestRequest)
  const [connection, setConnection] = useState<PaperReadIssue | 'offline'>()
  const obsolete = !!connection && connection !== 'offline'
  const [pausing, setPausing] = useState(false)
  const [pauseNotice, setPauseNotice] = useState('')
  const progress = useRef<ReturnType<typeof followPaper> | null>(null)
  const [error, setError] = useState('')
  const [segmentError, setSegmentError] = useState(false)
  const [loading, setLoading] = useState(false)
  const [retry, setRetry] = useState(0)
  const [planRetry, setPlanRetry] = useState(0)
  const [filter, setFilter] = useState<ReaderFilter>('all')
  const [review, setReview] = useState<ReviewSession>()
  const [retryPreview, setRetryPreview] = useState<{ revision: string; plan?: RetryPlan; error?: string }>()
  const [printJob] = useState(readerPrintRequest)
  const toolbar = useRef<HTMLElement>(null)
  const view = useRef({ state, loaded, mode })
  const bookmark = useRef<{ revision: string; position: ReaderPosition | 'first' } | null>(null)
  const lockedPosition = useRef<ReaderPosition | null>(null)
  const beforeFilter = useRef<{ revision: string; position: ReaderPosition } | null>(null)
  const activity = paperActivity(state)
  const running = activity === 'running'
  const elsewhere = activity === 'external'
  const hasPdf = stage === 'done' && !!state.pdfPath
  const showPdf = mode === 'pdf' && hasPdf
  const interrupted = stage === 'failed' || stage === 'paused'
  const restoreOnly = interrupted && state.error?.code === 'RESTORE_INTERRUPTED'
  const duplicatePdf = interrupted && state.error?.code === 'PDF_ALREADY_TRANSLATED'
  const canSkipLayout = stage === 'paused' && state.error?.code === 'LAYOUT_PREFLIGHT'
  const layoutBlocked = canSkipLayout || (stage === 'paused' && state.error?.code === 'PREFLIGHT_INPUT')
  const canPause = stage === 'translating' || stage === 'preflight'
  const showSegments = !elsewhere && !restoreOnly && !state.preview && !showPdf && !!state.segmentTotal
  const savedRevision = running ? '' : state.updatedAt
  const inspectScan = shouldInspectScan(state)
  const checkRetry = !!state.fallbackCount && inspectScan
  const checked = inspectScan && retryPreview?.revision === savedRevision ? retryPreview : undefined
  const slowPlan = useSlowRead(inspectScan && !checked && !!savedRevision, savedRevision + '/' + planRetry)
  const slowRows = useSlowRead(showSegments && loading, savedRevision + '/' + retry)
  const plan = checked?.plan
  const newlyFound = !checkRetry && plan?.remaining && plan.refresh ? plan.remaining : 0
  // Never attach a fresh revision to an old list of segment IDs, including
  // during the render before the effect for a new revision starts.
  const segments = !elsewhere && !restoreOnly && loaded?.revision === savedRevision ? loaded.rows : []
  const missingSource = !!segments[0]?.missingSource
  const arxiv = paperId(meta.id, meta.version)
  const { en: englishTitle, zh: translatedTitle } = readerTitles(meta, segments)

  useEffect(() => {
    if (!showSegments) return
    window.addEventListener('beforeprint', fitReaderMath)
    window.addEventListener('afterprint', clearPrintMath)
    return () => {
      window.removeEventListener('beforeprint', fitReaderMath)
      window.removeEventListener('afterprint', clearPrintMath)
      clearPrintMath()
    }
  }, [showSegments])
  useLayoutEffect(() => printJob.cancel, [printJob, id, savedRevision, mode, filter, loaded, busy, review, obsolete])
  useLayoutEffect(() => { view.current = { state, loaded, mode } }, [state, loaded, mode])

  // A slow focus refresh can finish after a newer progress event or action.
  const accept = useCallback((next: PaperState) => {
    // Finishing, resuming or changing owners can remove the entire reader
    // before the next set of rows becomes available. Keep the paragraph
    // in memory until the same paper is readable in this window again.
    const last = view.current
    const from = paperActivity(last.state)
    const to = paperActivity(next)
    if (from !== to && acceptPaper(last.state, next) === next) {
      const position = from === 'external' ? lockedPosition.current
        : last.loaded && readerPosition(toolbar.current, last.loaded.rows)
      lockedPosition.current = to === 'external' ? position ?? null : null
      if (position && to !== 'external') {
        bookmark.current = { position, revision: to === 'running' ? '' : next.updatedAt }
        if (last.mode === 'pdf') setMode('parallel')
      }
    }
    setState(current => acceptPaper(current, next))
  }, [])

  useEffect(() => actionRequest.cancel, [actionRequest])
  useEffect(() => setFilter('all'), [savedRevision])
  useEffect(() => {
    if (stage !== 'translating' && stage !== 'preflight') {
      setPausing(false)
      setPauseNotice('')
      return
    }
    if (!pausing) return
    // A lost reply is different from an acknowledged pause. Suppress
    // accidental double clicks, but let the user retry the former promptly.
    if (pauseNotice) {
      const timer = setTimeout(() => setPausing(false), 1000)
      return () => clearTimeout(timer)
    }
    // The pause endpoint can acknowledge cancellation before the worker
    // finishes saving. Don't submit again while the last batch settles.
    const timer = setTimeout(() => {
      setPausing(false)
      setPauseNotice('暂停请求已提交，尚未确认任务停止。请查看最新进度，翻译期间仍可能产生费用。')
      void progress.current?.refresh()
    }, 15000)
    return () => clearTimeout(timer)
  }, [stage, pausing, pauseNotice])

  const reconcile = useCallback(async (signal: AbortSignal) => {
    if (signal.aborted) return
    // A focus check started before submission can still contain the same
    // paused revision. It cannot resolve an interrupted submission.
    progress.current?.discardRead()
    const before = view.current.state
    const latest = await readPaper(id, signal)
    if (signal.aborted) return
    if (latest) accept(latest)
    if (before === view.current.state) {
      if (!latest) setConnection(previous => previous ?? 'offline')
      else if (Date.parse(latest.updatedAt) < Date.parse(before.updatedAt)) setConnection('older')
      else if (acceptPaper(before, latest) === latest) setConnection(undefined)
    }
    return latest
  }, [id, accept])

  useEffect(() => {
    if (!inspectScan || !savedRevision || obsolete) return
    const controller = new AbortController()
    async function check() {
      try {
        const result = await fetch(api + '?retryPlan=' + encodeURIComponent(savedRevision),
          { cache: 'no-store', signal: controller.signal })
        const data = await result.json()
        if (controller.signal.aborted) return
        const plan = result.ok && !data?.error && readRetryPlan(data?.plan, savedRevision, state.fallbackCount ?? 0)
        if (!plan) {
          setRetryPreview({ revision: savedRevision, error: localErrorText(data?.error, '请刷新后重新检查待补译段落。') })
          if (result.status === 409) void reconcile(controller.signal)
          return
        }
        setRetryPreview({ revision: savedRevision, plan })
      } catch {
        if (!controller.signal.aborted) setRetryPreview({ revision: savedRevision, error: '本地检查未完成，请重试。' })
      }
    }
    void check()
    return () => controller.abort()
  }, [api, inspectScan, savedRevision, state.fallbackCount, planRetry, reconcile, obsolete])

  useEffect(() => {
    if (new URLSearchParams(location.search).get('static') === '1') return
    const monitor = progress.current = followPaper(id, activity, accept, (down, issue) => {
      // Another failed read can't make a known version mismatch safe again.
      setConnection(previous => down ? issue ?? previous ?? 'offline' : undefined)
    }, () => view.current.state)
    const visible = () => { if (!document.hidden) monitor.focus() }
    window.addEventListener('focus', visible)
    window.addEventListener('online', visible)
    document.addEventListener('visibilitychange', visible)
    return () => {
      window.removeEventListener('focus', visible)
      window.removeEventListener('online', visible)
      document.removeEventListener('visibilitychange', visible)
      progress.current = null
      monitor.close()
    }
  }, [id, activity, accept])

  useEffect(() => {
    if (obsolete || !showSegments || (running && !['translating', 'assembling', 'compiling', 'checking'].includes(stage))) {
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
            (Date.parse(data.state.updatedAt) > Date.parse(savedRevision) || sameRevisionWrite(data.state, id, savedRevision))) {
          setLoaded(undefined)
          accept(data.state)
          return
        }
        if (!res.ok || !Array.isArray(data.segments) || (savedRevision && data.updatedAt !== savedRevision)) throw new Error()
        // Live placeholders above the viewport grow as translations arrive.
        // Capture after the read, so scrolling during a slow GET wins.
        const previous = view.current.loaded
        if (running && previous?.revision === '' && !bookmark.current) {
          const position = readerPosition(toolbar.current, previous.rows)
          if (position) bookmark.current = { position, revision: savedRevision }
        }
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
  }, [id, api, showSegments, stage, running, retry, savedRevision, accept, obsolete])

  async function act(action: PaperAction, textOnly = false) {
    if (textOnly && (!canSkipLayout || action !== 'resume')) return
    if (busy || obsolete || elsewhere || actionRequest.active || (restoreOnly && action !== 'restore')) return
    if (action === 'pause' ? pausing : connection) return
    if (state.preview && action !== 'recompile') return
    if (['resume', 'reset'].includes(action) && settings.provider === 'deepseek' && !settings.keySource) {
      openSettings()
      return
    }
    if (action === 'reset' && !window.confirm(`使用 ${modelLabel(settings)} 重新翻译全文？已有段落将重新请求，会产生 API 费用。`)) return
    if (action === 'restore' && !window.confirm('恢复已保存的备份译本？它可能早于最近一次校对。当前译文、校对和 PDF 将被替换。')) return
    if (action === 'resume') {
      const notice = textOnly
        ? '跳过本次 PDF 排版，仅翻译未完成的文字？这会产生 DeepSeek API 费用。已有译文会保留，修复排版后可以免费重编。'
        : layoutBlocked
        ? '先免费重试排版预检。通过后将按当前 DeepSeek 设置继续翻译并计费，未通过则再次暂停。继续吗？'
        : duplicatePdf
        ? '将先检查已有的同版译文。如果它已被移除，将按当前 DeepSeek 设置开始翻译并产生费用。继续吗？'
        : !interrupted && state.fallbackCount
        ? `仅补译未通过校验的 ${state.fallbackCount} 段，保留其他译文。补译会产生 DeepSeek API 费用，继续吗？`
        : '继续翻译将按 DeepSeek 的实际用量计费。已保存的译文会保留，上次已发送但未保存的段落可能重复计费。继续吗？'
      if (!window.confirm(notice)) return
    }
    setBusy(action)
    setPauseNotice('')
    setError('')
    const signal = actionRequest.begin()
    try {
      const query = new URLSearchParams({ action, updatedAt: state.updatedAt })
      if (textOnly) query.set('output', 'text')
      const headers = action === 'reset' || action === 'resume' ? settingsHeaders(settings) : undefined
      const { response: res, data } = await postPaper(api + '?' + query, signal, undefined, headers)
      if (signal.aborted) return
      if (!res.ok) {
        if (res.status === 409) await reconcile(signal)
        const reason = localErrorText(data?.error, '操作失败。')
        const message = action === 'reset' || action === 'resume' ? await submissionError(reason, signal) : reason
        if (!signal.aborted) setError(message)
        return
      }
      if (!confirmedAction(data?.state, state, action)) throw new PaperReplyError(res.status)
      accept(data.state)
      if (action === 'pause') {
        if (['preflight', 'translating'].includes(data.state.stage) &&
            ['preflight', 'translating'].includes(view.current.state.stage)) setPausing(true)
      } else {
        setFilter('all')
        setMode('pdf')
        setLoaded(undefined)
        setRetry(n => n + 1)
      }
    } catch (error) {
      const latest = await reconcile(signal)
      // Another writer may have changed the stage or published a temporary
      // lock. This is not proof that this particular action succeeded.
      if (!signal.aborted) {
        if (action !== 'pause') setError(uncertainAction(action, error))
        else if ((!latest || ['preflight', 'translating'].includes(latest.stage)) &&
            ['preflight', 'translating'].includes(view.current.state.stage)) {
          if (!(error instanceof PaperReplyError && error.timeout)) setPausing(true)
          setPauseNotice(uncertainAction(action, error))
        }
      }
    } finally {
      if (!signal.aborted) {
        actionRequest.cancel()
        setBusy('')
      }
    }
  }

  async function startEdition(preview: boolean) {
    if (busy || connection || elsewhere || restoreOnly || actionRequest.active || (!preview && !state.preview)) return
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
      const reason = e instanceof Error ? e.message : '提交失败。'
      const message = preview ? reason : await submissionError(reason, signal)
      if (signal.aborted) return
      setError(message)
      actionRequest.cancel()
      setBusy('')
    }
  }

  const idx = STAGE_ORDER.indexOf(stage)
  const { rows, missing, pdfOnly } = readerRows(segments, filter, running)
  const hasText = hasSavedText(state, segments)
  const canResume = !missingSource && interrupted && !restoreOnly && !elsewhere && !state.compileOnly && !duplicatePdf
  const onlyZh = mode === 'zh'
  const canReview = !obsolete && !missingSource && !state.preview && !running && !interrupted && !busy && !segmentError &&
    loaded?.revision === state.updatedAt && rows.some(s => s.id >= 0 && s.status !== 'pending')
  const concerns = rows.filter(s => s.id >= 0 && s.status !== 'pending' && s.review)

  function changeMode(next: typeof mode) {
    if (next === mode) return
    if (!showPdf) {
      const position = readerPosition(toolbar.current, segments)
      bookmark.current = position ? { position, revision: savedRevision } : null
    }
    setMode(next)
  }

  function changeFilter(next: ReaderFilter) {
    if (filter === 'all') {
      const position = readerPosition(toolbar.current, segments)
      beforeFilter.current = position ? { position, revision: savedRevision } : null
    }
    bookmark.current = next === 'all' && beforeFilter.current?.revision === savedRevision
      ? beforeFilter.current : { position: 'first', revision: savedRevision }
    setFilter(next)
  }

  useLayoutEffect(() => {
    const saved = bookmark.current
    if (!saved) return
    if (saved.revision !== savedRevision) {
      bookmark.current = null
      return
    }
    if (!toolbar.current || !showSegments || loaded?.revision !== savedRevision) return
    bookmark.current = null
    restoreReaderPosition(toolbar.current, rows, saved.position)
  }, [filter, loaded, mode, rows, savedRevision, showSegments])

  function startReview(segment?: number) {
    if (!canReview || !loaded) return
    const editable = segments.filter(s => s.id >= 0 && s.status !== 'pending').map(s => ({
      id: s.id, en: s.en, zh: s.zh, problem: s.review || s.reason ||
        ((s.status === 'fallback' || s.status === 'failed') ? '该段尚未通过翻译校验。' : undefined),
    }))
    if (!editable.length) return
    const preferred = segment ?? concerns[0]?.id ??
      (filter === 'all' ? undefined : rows.find(s => s.id >= 0 && s.status !== 'pending')?.id)
    const selected = editable.findIndex(s => preferred === undefined ? !!s.problem : s.id === preferred)
    setReview({ rows: editable, selected: Math.max(0, selected), updatedAt: loaded.revision })
  }

  return (
    <main className="shell">
      <div className="paper-head">
        <Link href="/" className="back"><Icon name="back" size={16} />翻译记录</Link>
        <h1 className="paper-title"><MathText text={translatedTitle || englishTitle || arxiv} /></h1>
        {translatedTitle && englishTitle && translatedTitle.trim() !== englishTitle.trim() &&
          <p className="paper-title-zh" lang="en"><MathText text={englishTitle} /></p>}
        <div className="meta-line">
          <a href={'https://arxiv.org/abs/' + arxiv} target="_blank" rel="noreferrer">arXiv:{arxiv}</a>
          {!!meta.authors?.length && <span>{authorNames(meta.authors)}</span>}
          {meta.primaryClass && <span>{meta.primaryClass}</span>}
          {state.translation && <span title={state.translation.model}>{modelLabel(state.translation)}</span>}
          {usage && <span title={`输入 ${usage.promptTokens}，输出 ${usage.completionTokens}`}>
            模型已回复 {usage.requests} 次 · {(usage.promptTokens + usage.completionTokens).toLocaleString('zh-CN')} tokens
          </span>}
          <span className={connection || needsReview(state) || newlyFound ? 'badge warn' : badgeClass(stage)}>
            {connection ? '状态待核实' : newlyFound ? '新发现 ' + newlyFound + ' 段待核对' : statusText(state)}
          </span>
        </div>

        <div className="actions">
          {!connection && hasPdf && <a className="btn" href={api + '/pdf?download=1&v=' + encodeURIComponent(state.updatedAt)} download><Icon name="download" size={16} />{state.preview ? '下载试排样张' : '下载中文 PDF'}</a>}
          {elsewhere && <button className="btn btn-ghost" onClick={() => void progress.current?.refresh()}>刷新状态</button>}
          {!connection && state.preview && activity === 'idle' && <>
            <button className="btn btn-ghost" disabled={!!busy} onClick={() => void act('recompile')}>重新试排</button>
            <button className="btn btn-ghost" disabled={!!busy} onClick={() => void startEdition(false)}>正式翻译</button>
          </>}
          {!connection && !missingSource && activity === 'idle' && !restoreOnly && !state.pdfSource && !state.preservePages &&
            (state.preview || interrupted || stage === 'degraded' || state.layout?.status === 'review') &&
            <button className="btn btn-ghost" disabled={!!busy} onClick={() => void startEdition(true)}
              title="保留每一页原稿，使用占位文字免费试排对照页">免费试排原页对照</button>}
          {!connection && !state.preview && canResume && <button className="btn" disabled={!!busy} onClick={() => void act('resume')}>
            {layoutBlocked ? '重新预检并翻译' : hasText ? '继续翻译' : '重试'}</button>}
          {!connection && canSkipLayout && canResume && !state.preview &&
            <button className="btn btn-ghost" disabled={!!busy} onClick={() => void act('resume', true)}
              title="本次跳过 PDF 编译，修复后可免费重编">仅翻译文字（计费）</button>}
          <a className="btn btn-ghost" href={'https://arxiv.org/pdf/' + arxiv} target="_blank" rel="noreferrer">
            英文原版 PDF <Icon name="external" size={15} />
          </a>
          {!obsolete && canPause && <button className="btn btn-ghost" disabled={!!busy || pausing} onClick={() => void act('pause')}>
            <Icon name="pause" size={15} />{pauseNotice ? '重试暂停' : pausing ? '正在暂停…' : stage === 'preflight' ? '暂停预检' : '暂停翻译'}</button>}
          {!connection && duplicatePdf && <>
            <Link className="btn" href={paperUrl(recordId(arxiv, false, !state.preservePages))}>打开已有译本</Link>
            {!missingSource && <button className="btn btn-ghost" disabled={!!busy} onClick={() => void act('resume')}
              title="仅在已有译本被移除后重新翻译，可能产生 API 费用">重新检查并继续</button>}
          </>}
          {!connection && !missingSource && !state.preview && activity === 'idle' && !duplicatePdf && !restoreOnly && <>
            {interrupted && <button className="btn btn-ghost" onClick={openSettings}>翻译设置</button>}
            {checkRetry && !plan?.refresh && !checked?.error && <button className="btn btn-ghost" disabled={!!busy || !plan}
              onClick={() => void act('resume')}>{plan ? '补译 ' + state.fallbackCount + ' 段' : '正在检查待补译段落'}</button>}
            {(!interrupted || state.compileOnly || hasText) && !!state.segmentTotal &&
              <button className="btn btn-ghost" onClick={() => void act('recompile')} disabled={!!busy}
                title="仅使用本地译文，不请求翻译模型">{plan?.refresh ? '免费修复并重新编译'
                  : interrupted && !state.compileOnly ? '免费重编已有译文' : '重新编译'}</button>}
            {!layoutBlocked && <button className="btn btn-ghost" onClick={() => void act('reset')} disabled={!!busy}
              title={`使用 ${modelLabel(settings)} 重新翻译全文`}>重新翻译</button>}
          </>}
          {!connection && !state.preview && activity === 'idle' && !duplicatePdf && state.previousAvailable &&
            <button className="btn btn-ghost" onClick={() => void act('restore')} disabled={!!busy}>恢复上次译本</button>}
          {busy && <span className="spin" aria-label="处理中" />}
        </div>
        {error && <div role="alert" className="notice err">{error}</div>}
        {canPause && pauseNotice && <div role="alert" className="notice err">{pauseNotice}</div>}
        {!obsolete && missingSource && <div className="notice" role="status">
          部分章节源码缺失，当前使用已保存的译文。仍可阅读、打印和导出，独立公式和引用编号可能不完整。
        </div>}
        {connection && <div role="status" className="notice">
          {connection === 'missing' ? '当前论文库中找不到这篇记录。请返回翻译记录核对。'
            : connection === 'unreadable' ? '暂时无法核实本地记录，请稍后重新连接。'
            : connection === 'older' ? '本地记录比当前页面的版本更早，请核对论文库。'
            : '暂时无法读取论文状态，请重新连接后再提交或下载。'}
          {obsolete && '本页保留上次读取的信息，暂不可修改或下载。'}
          {activity !== 'idle' && '正在重新连接，本页不会重复提交翻译。'}{' '}
          {!elsewhere && <button className="text-btn" onClick={() => void progress.current?.refresh()}>重新连接</button>}
          {connection === 'older' && <button className="text-btn" onClick={() => window.location.reload()}>重新载入本地版本</button>}
        </div>}
        {state.preview && <div className="notice" role="status">免费试排使用中文占位文字，仅供检查图表、公式和分页。未调用 DeepSeek，样张和正式译本分开保存。</div>}
        {state.pdfSource && <div className="notice">
          原稿共 {state.pdfSource.pages} 页，其中 {state.pdfSource.textPages} 页可提取正文。对照版保留完整原页，公式、图表和未识别的内容请查看原页。
          {state.pdfSource.orientation === 'preview' && ' 已用本地缩略图核对页面方向。'}
          {state.pdfSource.orientation === 'unknown' && <strong> 未能验证原页方向，旋转页面可能缺少部分译文，请对照原页核对。</strong>}
        </div>}
        {!obsolete && running && <>
          <div className="stages">
            {STAGE_ORDER.map((s, i) => {
              if (s === 'preflight' && (state.preview || state.compileOnly)) return null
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
        {!obsolete && interrupted && <div className={'notice' + (stage === 'failed' ? ' err' : '')} role="status">
          {state.error?.message || '任务中断。'}{!!state.segmentTotal && ` 已处理 ${state.segmentDone} / ${state.segmentTotal} 段。`}
        </div>}
        {!obsolete && (stage === 'degraded' || !!state.warnings.length || checkRetry || plan?.refresh || !!checked?.error || slowPlan) && <div className="notice">
          {stage === 'degraded' && <div>{state.preview ? '样张未能生成，未产生翻译费用。' : '中文 PDF 未生成，可逐段对照阅读或导出文本。'}</div>}
          {state.warnings.map((w, i) => <div key={i}>{w}</div>)}
          {!missingSource && plan?.refresh && <div className="repair-plan" role="status">
            {!!newlyFound && '这份旧译本还有未识别的内容。'}
            {!!plan.preserved && '可离线处理 ' + plan.preserved + ' 处代码标识符或重复专名。'}
            {!!plan.localized && '可在本地翻译 ' + plan.localized + ' 个短标签。'}
            {!!plan.added && '新识别出 ' + plan.added + ' 段文字。'}
            {plan.remaining ? '预计重编后还需核对 ' + plan.remaining + ' 段。' : '预计无需付费补译。'}
            请先点「免费修复并重新编译」，不会调用 DeepSeek。
          </div>}
          {(checked?.error || slowPlan) && <div className="repair-plan" role={slowPlan ? 'status' : 'alert'}>
            {checked?.error || '仍在本地检查待补译段落，可以继续等待。'}{' '}
            <button className="text-btn" onClick={() => { setRetryPreview(undefined); setPlanRetry(n => n + 1) }}>重新检查</button>
          </div>}
          {checkRetry && !(filter === 'untranslated' && showSegments) && <button className="text-btn" onClick={() => {
            setMode('parallel'); changeFilter('untranslated')
          }}>查看未译段落和原因</button>}
        </div>}
        {!connection && hasPdf && state.layout && <LayoutCheck report={state.layout} pdf={api + '/pdf?v=' + encodeURIComponent(state.updatedAt)} />}
        {!!state.notes?.length && <details>
          <summary>编译处理说明（{state.notes.length} 项）</summary>
          {state.notes.map((n, i) => <div key={i}>{n}</div>)}
        </details>}
      </div>

      {!state.preview && (hasPdf || showSegments) && (!obsolete || !!segments.length) && (
        <nav ref={toolbar} className="reading-controls" aria-label="阅读方式">
          {!obsolete && hasPdf && <button aria-pressed={showPdf} onClick={() => changeMode('pdf')}>中文 PDF</button>}
          <button aria-pressed={!showPdf && !onlyZh} onClick={() => changeMode('parallel')}>逐段对照</button>
          <button aria-pressed={onlyZh} onClick={() => changeMode('zh')}>中文正文</button>
          {connection && <button onClick={() => void progress.current?.refresh()}>状态待核实 · 重连</button>}
          {!connection && showPdf && <a className="export-text" href={api + '/pdf?v=' + encodeURIComponent(state.updatedAt)}
            target="_blank" rel="noreferrer"><Icon name="external" size={15} />独立阅读</a>}
          {!showPdf && !!segments.length && <>
            {canReview && <button onClick={() => startReview()}
              title="校对任意段落，保存后在本机重新编译，不调用翻译接口">校对译文{concerns.length ? ' · ' + concerns.length + ' 处疑点' : ''}</button>}
            {rows.some(s => s.kind === 'heading') && <select aria-label="跳转章节" value="" onChange={e => {
              const target = document.getElementById('seg-' + e.currentTarget.value)
              const controls = e.currentTarget.closest('nav')
              if (!target || !controls) return
              const top = chapterScrollDistance(parseFloat(getComputedStyle(controls).top) || 0,
                controls.getBoundingClientRect().height, window.innerHeight, target.getBoundingClientRect(),
                target.previousElementSibling?.getBoundingClientRect())
              window.scrollBy({ top })
            }}>
              <option value="">跳转章节</option>
              {rows.filter(s => s.kind === 'heading').map(s => <option key={s.id} value={s.id}>{s.zh || s.en}</option>)}
            </select>}
            {(missing > 0 || filter === 'untranslated') && <button aria-pressed={filter === 'untranslated'}
              onClick={() => changeFilter(filter === 'untranslated' ? 'all' : 'untranslated')}>
              仅看未译段落 ({missing})</button>}
            {(pdfOnly > 0 || filter === 'pdf') && <button aria-pressed={filter === 'pdf'}
              onClick={() => changeFilter(filter === 'pdf' ? 'all' : 'pdf')}
              title="阅读器已有译文，仅 PDF 保留英文，无需付费补译">PDF 保留原文 ({pdfOnly})</button>}
            {!running && !obsolete && <>
              <button className="print-reader" disabled={!rows.length} onClick={() => void printJob.start(document.fonts.ready, () => window.print())}
                title="打印当前阅读内容。在打印窗口选择另存为 PDF 即可保存。">打印 / 存 PDF</button>
              {!connection && <a className="export-text" href={api + '/text?mode=' + (onlyZh ? 'zh' : 'parallel') +
                '&updatedAt=' + encodeURIComponent(savedRevision)} download>
                <Icon name="download" size={15} />导出{filter !== 'all' && '全部'}{onlyZh ? '中文' : '双语'}</a>}
            </>}
          </>}
        </nav>
      )}
      {obsolete && (showPdf || !segments.length) ? null : showPdf ? (
        <object key={state.updatedAt} className="paper-preview" data={api + '/pdf?v=' + encodeURIComponent(state.updatedAt) + '#view=FitH'}
          type="application/pdf" aria-label={state.preview ? '试排样张' : '中文论文 PDF'}>
          {!connection && <a href={api + '/pdf?v=' + encodeURIComponent(state.updatedAt)}>打开中文 PDF</a>}
        </object>
      ) : state.preview || elsewhere || restoreOnly ? null : <>
        {segmentError && <p className="notice err">加载对照数据失败。<button className="text-btn" onClick={() => setRetry(n => n + 1)}>重试</button></p>}
        {slowRows && !segmentError && <p className="notice" role="status">仍在读取段落。可继续等待，或
          <button className="text-btn" onClick={() => setRetry(n => n + 1)}>重新加载对照</button>。
        </p>}
        {!rows.length && (loading || running) && <div aria-label="加载段落">
          {['70%', '92%', '85%', '60%'].map(width => <div className="skeleton" key={width} style={{ width }} />)}
        </div>}
        {!rows.length && !loading && !running && !segmentError && (!interrupted || filter !== 'all') &&
          <div className="empty">{filter === 'all' ? '暂无可显示的段落。' : <>没有符合筛选条件的段落。
            <button className="text-btn" onClick={() => changeFilter('all')}>显示全部段落</button></>}</div>}
        {!!rows.length && <div className={`reader${onlyZh ? ' only-zh' : ''}`}>
          <div className="print-title">{onlyZh ? '中文正文' : '逐段中英对照'}
            {filter === 'untranslated' ? ' · 仅未译段落' : filter === 'pdf' ? ' · 仅 PDF 中保留原文的段落' : ''} · arXiv {arxiv}
            {!!meta.authors?.length && <> · {authorNames(meta.authors, Infinity)}</>}
            {missingSource && <div>部分章节源码缺失，使用已保存的译文。独立公式和引用编号可能不完整。</div>}
          </div>
          {rows.map((s, index) => {
            const cls = s.kind === 'title' || s.kind === 'heading' ? 'h' : s.kind === 'caption' ? 'caption' : ''
            const heading = index === 0 && filter === 'all' ? { en: englishTitle, zh: translatedTitle } : undefined
            return <div className="reader-row" key={s.id} data-print={printRow(s, onlyZh, heading)} data-verbatim={s.verbatim || undefined}>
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
                  {!running && !s.pdfFallback && (s.status === 'fallback' || s.status === 'failed') && s.reason &&
                    <span className="review-note">{s.reason}</span>}
                  {canReview && s.review && <span className="review-note">{s.review}</span>}
                  {canReview && (s.review || s.status === 'fallback' || s.status === 'failed') && s.id >= 0 &&
                    <button className="text-btn correct-link" onClick={() => startReview(s.id)}>校对此段</button>}
                </> : running ? <span className="skeleton" style={{ display: 'block', width: '80%' }} /> :
                  <PendingReaderText row={s} onlyZh={onlyZh} />}
              </div>
            </div>
          })}
        </div>}
      </>}
      {review && <CorrectionDialog api={api} session={review} current={state}
        stale={obsolete || elsewhere || missingSource || review.updatedAt !== state.updatedAt} onRevision={accept}
        restoreAvailable={!!state.previousAvailable} onClose={() => setReview(undefined)}
        onSaved={next => {
          setReview(undefined)
          setLoaded(undefined)
          setMode('pdf')
          setError('')
          setFilter('all')
          setRetry(n => n + 1)
          accept(next)
          window.scrollTo({ top: 0 })
        }} />}
    </main>
  )
}
