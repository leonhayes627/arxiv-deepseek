
'use client'

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { EditInfo, TextCorrection } from '@/lib/corrections'
import { draftSizeLimit, importedDraft, readDraft, reviewRequestLimit, writeDraft, type DraftChange } from '@/lib/correction-draft'
import type { PaperState } from '@/lib/types'
import MathText from './MathText'
import Icon from './Icon'
import { confirmedReview, guardDraftHistory, keepDialogOpen, latestRequest, localErrorText, PaperReplyError, postPaper, readPaper,
  reviewSuperseded, sameRevisionWrite, uncertainAction, validEditInfo } from './paper-session'
import { nextMatch, revealOriginal, revealTranslation, searchable } from './reader-search'
import { useSlowRead } from './useSlowRead'

interface ReviewRow { id: number; en: string; zh: string | null; problem?: string }

export interface ReviewSession {
  rows: ReviewRow[]
  selected: number
  updatedAt: string
}

// A file on an unavailable share can stall before the local draft check.
// Blob.text has no abort signal. Discard late bytes after cancel or timeout.
export async function readDraftFile(paper: string, file: Blob, signal: AbortSignal) {
  signal.throwIfAborted()
  if (file.size > draftSizeLimit) throw new Error('草稿文件超过 4 MB，请分批导入。')
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancel!: () => void
  const interrupted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    timer = setTimeout(() => reject(new Error('读取草稿超时，已停止导入。请确认文件已下载到本机且可以打开。')), 60_000)
  })
  async function read() {
    try { return await file.text() }
    catch { throw new Error('无法读取草稿文件。请检查文件是否存在及读取权限。') }
  }
  try {
    const text = await Promise.race([read(), interrupted])
    signal.throwIfAborted()
    return readDraft(paper, text)
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}

export default function CorrectionDialog({ api, session, current, stale, restoreAvailable, onRevision, onClose, onSaved }: {
  api: string
  session: ReviewSession
  current?: PaperState
  stale: boolean
  restoreAvailable: boolean
  onRevision: (state: PaperState) => void
  onClose: () => void
  onSaved: (state: PaperState) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const original = useRef<HTMLDivElement>(null)
  const finder = useRef<HTMLInputElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const importedTags = useRef(new Map<number, string>())
  const paper = decodeURIComponent(api.split('/').at(-1) || 'paper')
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(session.selected)
  const cursor = useRef(session.selected)
  const [hit, setHit] = useState<{ id: number; needle: string }>()
  const [drafts, setDrafts] = useState(new Map<number, string>())
  const [expired, setExpired] = useState(false)
  const locked = stale || expired
  const observed = useRef(current)
  useLayoutEffect(() => { observed.current = current }, [current])
  const originals = useRef(new Map<number, EditInfo>())
  const [info, setInfo] = useState<EditInfo>()
  const [busy, setBusy] = useState(false)
  const [readingFile, setReadingFile] = useState(false)
  const [submission] = useState(latestRequest)
  const [error, setError] = useState('')
  const [checked, setChecked] = useState('')
  const [retry, setRetry] = useState(0)
  const { rows, updatedAt } = session
  const writing = sameRevisionWrite(current, paper, updatedAt)
  const row = rows[index]
  const slow = useSlowRead(!info && !error && !locked, row.id + '/' + retry)
  const discard = '放弃尚未保存的 ' + drafts.size + ' 处校对吗？'
  const text = drafts.get(row.id) ?? info?.translation ?? ''
  const upcoming = rows.findIndex((r, i) => i > index && r.problem && !drafts.has(r.id))
  const nextProblem = upcoming < 0 ? rows.findIndex((r, i) => i < index && r.problem && !drafts.has(r.id)) : upcoming
  // Long papers can contain over a thousand choices. Keep the menu stable
  // while the user types in the same paragraph.
  const changed = [...drafts.keys()].join(',')
  const choices = useMemo(() => {
    const marked = new Set(changed ? changed.split(',').map(Number) : [])
    return rows.map((r, i) => <option key={r.id} value={i}>
      {marked.has(r.id) ? '已修改 · ' : r.problem ? '待核对 · ' : ''}{i + 1} / {rows.length}　{(r.zh || r.en).slice(0, 38)}
    </option>)
  }, [rows, changed])
  const corpus = useMemo(() => rows.map(r => searchable(r.en) + '\n' + searchable(r.zh || '')), [rows])
  const needle = searchable(query)
  const matches = useMemo(() => {
    const found: number[] = []
    if (needle) corpus.forEach((item, i) => { if (item.includes(needle)) found.push(i) })
    return found
  }, [corpus, needle])
  const position = matches.indexOf(index)

  function find(back: boolean) {
    const target = nextMatch(matches, cursor.current, back)
    if (target !== undefined) select(target, needle)
  }

  // The original is available immediately. Wait for this exact saved
  // translation separately without re-scrolling a draft or stealing focus.
  const canLocateTranslation = !!info && !drafts.has(row.id)
  useLayoutEffect(() => {
    if (hit?.id === row.id && original.current) revealOriginal(original.current, row.en, hit.needle)
  }, [hit, row.id, row.en])
  useLayoutEffect(() => {
    if (hit?.id === row.id && canLocateTranslation && input.current && row.zh && searchable(row.zh).includes(hit.needle)) {
      revealTranslation(input.current, hit.needle)
    }
  }, [hit, row.id, row.zh, canLocateTranslation])

  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => { dialog.close() }
  }, [])
  useEffect(() => submission.cancel, [submission])

  useEffect(() => {
    if (!drafts.size) return
    function warn(e: BeforeUnloadEvent) { e.preventDefault(); e.returnValue = true }
    window.addEventListener('beforeunload', warn)
    const navigation = (window as Window & { navigation?: EventTarget }).navigation
    const release = guardDraftHistory(navigation, () => !submission.active && window.confirm(discard))
    return () => {
      release()
      window.removeEventListener('beforeunload', warn)
    }
  }, [drafts.size, discard, submission])

  useEffect(() => {
    if (locked) return
    const controller = new AbortController()
    const params = new URLSearchParams({ edit: String(row.id), updatedAt })
    async function load() {
      try {
        const response = await fetch(api + '/segments?' + params, { cache: 'no-store', signal: controller.signal })
        const data = await response.json()
        if (controller.signal.aborted || cursor.current !== index) return
        if (response.status === 409 && data?.code === 'STALE_REVIEW') {
          if (!sameRevisionWrite(data.state, paper, updatedAt)) setExpired(true)
          if (data.state) onRevision(data.state)
          return
        }
        if (!response.ok) throw new Error(localErrorText(data?.error, '无法读取原始段落。'))
        if (!validEditInfo(data)) throw new Error('段落信息不完整，已保留草稿。')
        const expected = originals.current.get(row.id)?.sourceTag ?? importedTags.current.get(row.id)
        if (expected && expected !== data.sourceTag) {
          setExpired(true)
          return
        }
        originals.current.set(row.id, data)
        setInfo(data)
      } catch (e) {
        if (!controller.signal.aborted && cursor.current === index) setError(e instanceof Error ? e.message : '段落读取失败。')
      }
    }
    void load()
    return () => controller.abort()
  }, [api, paper, row.id, index, updatedAt, retry, locked, onRevision])

  function close() {
    if (readingFile) {
      submission.cancel()
      setReadingFile(false)
      setBusy(false)
      setChecked('已取消读取草稿，原译本未修改。')
      return false
    }
    if (busy || submission.active || (drafts.size && !window.confirm(discard))) return false
    onClose()
    return true
  }
  function moveTo(i: number, match?: string) {
    // Multiple Enter events can arrive in one render. Advance from the
    // last requested position instead of repeatedly choosing the same row.
    setHit(match ? { id: rows[i].id, needle: match } : undefined)
    if (cursor.current === i) return
    cursor.current = i
    // Revisiting a draft must not depend on a successful read of an
    // obsolete revision. Keep its original markers in this dialog only.
    setInfo(originals.current.get(rows[i].id))
    setIndex(i)
  }
  function select(i: number, match?: string) {
    if (busy || !rows[i]) return
    if (i !== cursor.current) {
      setError('')
      setChecked('')
    }
    moveTo(i, match)
  }
  function edit(value: string) {
    if (!info || busy || locked) return
    setError('')
    setChecked('')
    setDrafts(old => {
      const next = new Map(old)
      if (value.trim() === info.translation.trim()) next.delete(row.id)
      else next.set(row.id, value)
      return next
    })
  }
  function insert(n: number) {
    const field = input.current
    if (!field) return
    const start = field.selectionStart
    const marker = '⟦' + n + '⟧'
    edit(text.slice(0, start) + marker + text.slice(field.selectionEnd))
    field.focus()
    requestAnimationFrame(() => {
      if (field === input.current && field === document.activeElement) {
        field.setSelectionRange(start + marker.length, start + marker.length)
      }
    })
  }

  function exportDrafts() {
    const saved = writeDraft(paper, updatedAt, rows.flatMap((item, i) => drafts.has(item.id) ? [{
      id: item.id, position: i + 1, original: item.en, text: drafts.get(item.id)!,
      sourceTag: originals.current.get(item.id)?.sourceTag ?? importedTags.current.get(item.id)!,
    }] : []))
    const file = new Blob([saved], { type: 'text/plain;charset=utf-8' })
    if (file.size > draftSizeLimit) {
      setChecked('')
      setError('完整草稿超过 4 MB，请确认文件已保存后再关闭窗口。再次导入请按完整段落分成多个文件，每份保留前三行和段落前的空行。')
    }
    const url = URL.createObjectURL(file)
    const link = document.createElement('a')
    link.href = url
    link.download = paper.replace(/[^a-zA-Z0-9.-]/g, '-') + '-校对草稿.txt'
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }

  async function save(check: boolean, file?: File) {
    if (busy || submission.active || locked || (file ? drafts.size > 0 : !drafts.size)) return
    const signal = submission.begin()
    setBusy(true)
    setError('')
    setChecked('')
    let awaitingSave = false
    try {
      let imported: DraftChange[] | undefined
      if (file) {
        setReadingFile(true)
        imported = await readDraftFile(paper, file, signal)
        if (signal.aborted) return
        setReadingFile(false)
      }
      const edits: TextCorrection[] = imported ?? [...drafts].map(([id, text]) => ({ id, text, sourceTag:
        originals.current.get(id)?.sourceTag ?? importedTags.current.get(id) }))
      const body = JSON.stringify({ updatedAt, action: file ? 'draft' : check ? 'check' : 'apply', edits })
      if (new TextEncoder().encode(body).byteLength > reviewRequestLimit) {
        throw new Error('修改内容过多，请先导出全部草稿，再按完整段落分批保存。')
      }
      awaitingSave = !check && !file
      const { response, data } = await postPaper(api + '/segments', signal, body)
      if (signal.aborted) return
      if (!response.ok) {
        if (response.status < 500) awaitingSave = false
        if (response.status === 409 && data?.code === 'STALE_REVIEW') {
          if (sameRevisionWrite(data.state, paper, updatedAt)) {
            setError(file ? '本次导入未完成，草稿文件未改动。'
              : check ? '本次检查未完成，校对草稿仍在。' : '未能确认本次保存，草稿已保留。请先核对当前译本。')
          } else setExpired(true)
          if (data.state) onRevision(data.state)
          return
        }
        if (typeof data?.invalidId === 'number') {
          const target = rows.findIndex(r => r.id === data.invalidId)
          if (target >= 0 && target !== index) moveTo(target)
        }
        throw new Error(localErrorText(data?.error, '校对未保存。'))
      }
      if (imported) {
        const available = new Set(rows.map(item => item.id))
        const { items: mapped, same, rebased } = importedDraft(imported, data.checked, available)
        if (!mapped.length) {
          setChecked('草稿中的 ' + same + ' 处译文与本地短标签一致，无需再次保存。')
          return
        }
        importedTags.current = new Map(mapped.map(item => [item.id, item.sourceTag]))
        setDrafts(new Map(mapped.map(item => [item.id, item.text])))
        if (row.id !== mapped[0].id) {
          moveTo(rows.findIndex(r => r.id === mapped[0].id))
        }
        setChecked('已载入 ' + mapped.length + ' 处校对草稿。' +
          (same ? '已跳过 ' + same + ' 处相同译文。' : '') +
          (rebased ? '其中 ' + rebased + ' 处与本地自动翻译的短标签不同。' : '') +
          '原译本尚未修改，请核对后保存。')
      } else if (check) setChecked(`${data.checked.length} 处校对通过格式与数值检查，尚未写入。`)
      else {
        if (!confirmedReview(data?.state, paper, updatedAt)) {
          throw new PaperReplyError(response.status)
        }
        awaitingSave = false
        if (reviewSuperseded(data.state, observed.current)) {
          setExpired(true)
          setError('本次校对提交后，译本又有更新。请核对最新版本是否保留了这些修改。')
          return
        }
        onSaved(data.state)
      }
    } catch (e) {
      if (signal.aborted) return
      if (awaitingSave) {
        // An interrupted response may follow a successful disk commit. A
        // newer revision does not prove that these particular edits won.
        const latest = await readPaper(paper, signal)
        if (signal.aborted) return
        if (latest && (latest.updatedAt !== updatedAt || sameRevisionWrite(latest, paper, updatedAt))) {
          if (latest.updatedAt !== updatedAt) setExpired(true)
          onRevision(latest)
        }
        setError(uncertainAction('review', e))
      } else setError(e instanceof Error ? e.message : '服务暂时无法连接，请重试。')
    } finally {
      if (!signal.aborted) {
        submission.cancel()
        setReadingFile(false)
        setBusy(false)
      }
    }
  }

  return (
    <dialog className="settings corrections" ref={ref} aria-labelledby="correction-heading"
      data-unsaved={drafts.size ? 'true' : undefined}
      onCancel={event => {
        event.preventDefault()
        if (!close() && !event.cancelable) keepDialogOpen(event.currentTarget, ref)
      }}
      onKeyDown={event => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
          event.preventDefault()
          finder.current?.focus()
          finder.current?.select()
          // Focusing an already-visible search box need not scroll its
          // preceding segment selector back into view in a short window.
          ref.current?.scrollTo({ top: 0 })
        }
      }}>
      <div className="dialog-head">
        <h2 id="correction-heading">校对译文</h2>
        <button type="button" className="icon-btn" aria-label="关闭校对" onClick={close} disabled={busy}><Icon name="close" /></button>
      </div>
      <fieldset disabled={busy}>
        <div className="correction-nav">
          <button className="btn btn-ghost btn-small" disabled={index <= 0} onClick={() => select(cursor.current - 1)}>上一段</button>
          <select aria-label="选择校对段落" value={index} onChange={event => select(Number(event.target.value))}>
            {choices}
          </select>
          <button className="btn btn-ghost btn-small" disabled={index === rows.length - 1} onClick={() => select(cursor.current + 1)}>下一段</button>
        </div>
        <div className="correction-find">
          <label className="search">
            <Icon name="search" size={15} />
            <input ref={finder} type="search" aria-label="查找原文或已保存译文" placeholder="查找原文或已保存译文"
              value={query} maxLength={240} onChange={event => { setHit(undefined); setQuery(event.target.value) }}
              onKeyDown={event => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                event.preventDefault()
                find(event.shiftKey)
              }} />
          </label>
          {needle && <>
            <span role="status">{position >= 0 ? (position + 1) + ' / ' + matches.length : matches.length + ' 段'}</span>
            <button type="button" className="icon-btn" aria-label="上一条匹配" disabled={!matches.length}
              onClick={() => find(true)}><Icon name="back" size={16} /></button>
            <button type="button" className="icon-btn" aria-label="下一条匹配" disabled={!matches.length}
              onClick={() => find(false)}><Icon name="arrow" size={16} /></button>
          </>}
        </div>
        {row.problem && <p className="notice">{row.problem}
          {nextProblem >= 0 && <button className="text-btn" onClick={() => select(nextProblem)}>查看下一处</button>}
        </p>}
        <div className="correction-original" key={row.id} ref={original} lang="en" tabIndex={0} aria-label="英文原文"><MathText text={row.en} /></div>
        {!info && !error && !locked && <p role="status">正在读取段落…
          {slow && <>可以继续等待，或<button type="button" className="text-btn"
            onClick={() => setRetry(n => n + 1)}>重新读取此段</button>。</>}
        </p>}
        {(info || drafts.has(row.id)) && <>
          <div className="field-line">
            <label htmlFor="correct-text">{(locked || !info) && drafts.has(row.id) ? '校对草稿（只读）' : '中文译文'}</label>
            {info?.restoreCode === true && !locked && !drafts.has(row.id) &&
              <button type="button" className="text-btn" onClick={() => edit(info.original)}>填入原代码</button>}
            {info && !locked && drafts.has(row.id) && <button className="text-btn" onClick={() => edit(info.translation)}>撤销本段修改</button>}
          </div>
          <textarea key={row.id} ref={input} id="correct-text" rows={6} readOnly={locked || !info} value={text} onChange={event => edit(event.target.value)}
            spellCheck={false} placeholder="在这里输入该段中文译文" />
          {!!info?.tokens.length && <details key={row.id}>
            <summary>查看原文中的 {info.tokens.length} 个标记与含义</summary>
            <p className="marked-original" lang="en">{info.original}</p>
            <div className="correction-tokens">
              {info.tokens.map((token, n) => <button key={n} type="button" disabled={locked} onClick={() => insert(n)}
                title={'在光标处插入 ⟦' + n + '⟧'}>⟦{n}⟧ {token.kind}　{token.value}</button>)}
            </div>
          </details>}
        </>}
        <p className="field-help">使用单段中文，保留原数字、单位和所有编号标记。可修改多段后一起保存。只在本机重新编译，不调用 DeepSeek。
          {restoreAvailable ? '现有的旧版备份会保留。' : '可恢复校对前的译本。'}</p>
        {locked && writing && !expired ? <p className="notice" role="status">
          正在写入本地文件，校对暂为只读。完成后会自动核对版本。
        </p> : locked && <p className="notice err" role="alert">原译本已变化，无法继续保存。
          {drafts.size ? '可切换到已修改段落复制草稿，或导出全部草稿后重新打开校对。' : '请关闭并重新打开校对。'}</p>}
        {!locked && checked && <p className="notice success" role="status">{checked}</p>}
        {error && <p className="notice err" role="alert">{error}
          {!info && !locked && <button className="text-btn" onClick={() => { setError(''); setRetry(n => n + 1) }}>重新读取原始段落</button>}
        </p>}
      </fieldset>
      <div className="dialog-actions">
        <input type="file" accept=".txt,text/plain" hidden ref={picker} aria-label="选择校对草稿"
          onChange={e => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file) void save(true, file)
          }} />
        {readingFile ? <button type="button" className="btn btn-ghost" onClick={close}>取消读取（Esc）</button>
          : drafts.size ? <button type="button" className="btn btn-ghost" onClick={exportDrafts}>导出草稿 TXT</button>
          : <button type="button" className="btn btn-ghost" disabled={busy || locked} onClick={() => picker.current?.click()}>导入草稿 TXT</button>}
        <button type="button" className="btn btn-ghost" disabled={busy || locked || !drafts.size} onClick={() => void save(true)}>检查修改</button>
        <button type="button" className="btn" disabled={busy || locked || !drafts.size} onClick={() => void save(false)}>
          {readingFile ? '读取草稿中…' : busy ? '处理中…' : drafts.size ? `保存 ${drafts.size} 处并免费重编译` : '保存并免费重编译'}
        </button>
      </div>
    </dialog>
  )
}
