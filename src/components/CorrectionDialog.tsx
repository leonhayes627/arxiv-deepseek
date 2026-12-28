
'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import type { EditInfo, TextCorrection } from '@/lib/corrections'
import { draftSizeLimit, readDraft, reviewRequestLimit, writeDraft, type DraftChange } from '@/lib/correction-draft'
import type { PaperState } from '@/lib/types'
import MathText from './MathText'
import Icon from './Icon'
import { latestRequest } from './paper-session'

interface ReviewRow { id: number; en: string; zh: string | null; problem?: string }

const searchable = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()

export interface ReviewSession {
  rows: ReviewRow[]
  selected: number
  updatedAt: string
}

export default function CorrectionDialog({ api, session, stale, restoreAvailable, onRevision, onClose, onSaved }: {
  api: string
  session: ReviewSession
  stale: boolean
  restoreAvailable: boolean
  onRevision: (state: PaperState) => void
  onClose: () => void
  onSaved: (state: PaperState) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const finder = useRef<HTMLInputElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const importedTags = useRef(new Map<number, string>())
  const paper = decodeURIComponent(api.split('/').at(-1) || 'paper')
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(session.selected)
  const [drafts, setDrafts] = useState(new Map<number, string>())
  const [expired, setExpired] = useState(false)
  const locked = stale || expired
  const originals = useRef(new Map<number, EditInfo>())
  const [info, setInfo] = useState<EditInfo>()
  const [busy, setBusy] = useState(false)
  const [submission] = useState(latestRequest)
  const [error, setError] = useState('')
  const [checked, setChecked] = useState('')
  const [retry, setRetry] = useState(0)
  const { rows, updatedAt } = session
  const row = rows[index]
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
    if (!needle) return []
    return corpus.flatMap((item, i) => item.includes(needle) ? [i] : [])
  }, [corpus, needle])
  const position = matches.indexOf(index)

  function find(back: boolean) {
    if (!matches.length) return
    const target = back ? matches.findLast(i => i < index) ?? matches[matches.length - 1]
      : matches.find(i => i > index) ?? matches[0]
    select(target)
  }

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
    return () => window.removeEventListener('beforeunload', warn)
  }, [drafts.size])

  useEffect(() => {
    if (locked) return
    const controller = new AbortController()
    const params = new URLSearchParams({ edit: String(row.id), updatedAt })
    async function load() {
      try {
        const response = await fetch(api + '/segments?' + params, { cache: 'no-store', signal: controller.signal })
        const data = await response.json()
        if (controller.signal.aborted) return
        if (response.status === 409 && data.code === 'STALE_REVIEW') {
          setExpired(true)
          if (data.state) onRevision(data.state)
          return
        }
        if (!response.ok) throw new Error(data.error || '无法读取原始段落。')
        originals.current.set(row.id, data)
        setInfo(data)
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '段落读取失败。')
      }
    }
    void load()
    return () => controller.abort()
  }, [api, row.id, updatedAt, retry, locked, onRevision])

  function close() {
    if (!busy && (!drafts.size || window.confirm(`放弃尚未保存的 ${drafts.size} 处校对吗？`))) onClose()
  }
  function select(i: number) {
    if (busy || i === index || !rows[i]) return
    setError('')
    setChecked('')
    // Revisiting a draft must not depend on a successful read of an
    // obsolete revision. Keep its original markers in this dialog only.
    setInfo(originals.current.get(rows[i].id))
    setIndex(i)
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
    requestAnimationFrame(() => field.setSelectionRange(start + marker.length, start + marker.length))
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
    try {
      let imported: DraftChange[] | undefined
      if (file) {
        if (file.size > draftSizeLimit) throw new Error('草稿文件超过 4 MB，请分批导入。')
        imported = readDraft(paper, await file.text())
        if (signal.aborted) return
      }
      const edits: TextCorrection[] = imported ?? [...drafts].map(([id, text]) => ({ id, text, sourceTag:
        originals.current.get(id)?.sourceTag ?? importedTags.current.get(id) }))
      const body = JSON.stringify({ updatedAt, action: file ? 'draft' : check ? 'check' : 'apply', edits })
      if (new TextEncoder().encode(body).byteLength > reviewRequestLimit) {
        throw new Error('修改内容过多，请先导出全部草稿，再按完整段落分批保存。')
      }
      const response = await fetch(api + '/segments', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body,
      })
      const data = await response.json()
      if (signal.aborted) return
      if (!response.ok) {
        if (response.status === 409 && data.code === 'STALE_REVIEW') {
          setExpired(true)
          if (data.state) onRevision(data.state)
          return
        }
        if (typeof data.invalidId === 'number') {
          const target = rows.findIndex(r => r.id === data.invalidId)
          if (target >= 0 && target !== index) { setInfo(originals.current.get(rows[target].id)); setIndex(target) }
        }
        throw new Error(data.error || '校对未保存。')
      }
      if (imported) {
        const available = new Set(rows.map(item => item.id))
        const mapped = imported.map((item, i) => ({ ...item, id: data.checked?.[i]?.id as number }))
        if (mapped.some(item => !available.has(item.id)) || new Set(mapped.map(item => item.id)).size !== mapped.length) {
          throw new Error('草稿包含未能匹配的段落，请核对译本。')
        }
        importedTags.current = new Map(mapped.map(item => [item.id, item.sourceTag]))
        setDrafts(new Map(mapped.map(item => [item.id, item.text])))
        if (row.id !== mapped[0].id) {
          setInfo(originals.current.get(mapped[0].id))
          setIndex(rows.findIndex(r => r.id === mapped[0].id))
        }
        setChecked('已载入 ' + imported.length + ' 处校对草稿。原译本尚未修改，请核对后保存。')
      } else if (check) setChecked(`${data.checked.length} 处校对通过格式与数值检查，尚未写入。`)
      else onSaved(data.state)
    } catch (e) {
      if (!signal.aborted) setError(e instanceof Error ? e.message : '服务暂时无法连接，请重试。')
    } finally {
      if (!signal.aborted) {
        submission.cancel()
        setBusy(false)
      }
    }
  }

  return (
    <dialog className="settings corrections" ref={ref} aria-labelledby="correction-heading"
      onCancel={event => { event.preventDefault(); close() }}
      onKeyDown={event => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
          event.preventDefault()
          finder.current?.focus()
          finder.current?.select()
        }
      }}>
      <div className="dialog-head">
        <h2 id="correction-heading">校对译文</h2>
        <button type="button" className="icon-btn" aria-label="关闭校对" onClick={close} disabled={busy}><Icon name="close" /></button>
      </div>
      <fieldset disabled={busy}>
        <div className="correction-nav">
          <button className="btn btn-ghost btn-small" disabled={index <= 0} onClick={() => select(index - 1)}>上一段</button>
          <select aria-label="选择校对段落" value={index} onChange={event => select(Number(event.target.value))}>
            {choices}
          </select>
          <button className="btn btn-ghost btn-small" disabled={index === rows.length - 1} onClick={() => select(index + 1)}>下一段</button>
        </div>
        <div className="correction-find">
          <label className="search">
            <Icon name="search" size={15} />
            <input ref={finder} type="search" aria-label="查找原文或已保存译文" placeholder="查找原文或已保存译文"
              value={query} maxLength={240} onChange={event => setQuery(event.target.value)}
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
        <div className="correction-original" key={row.id} lang="en" tabIndex={0} aria-label="英文原文"><MathText text={row.en} /></div>
        {!info && !error && !locked && <p role="status">正在读取段落…</p>}
        {(info || drafts.has(row.id)) && <>
          <div className="field-line">
            <label htmlFor="correct-text">{(locked || !info) && drafts.has(row.id) ? '校对草稿（只读）' : '中文译文'}</label>
            {info && !locked && drafts.has(row.id) && <button className="text-btn" onClick={() => edit(info.translation)}>撤销本段修改</button>}
          </div>
          <textarea ref={input} id="correct-text" rows={6} readOnly={locked || !info} value={text} onChange={event => edit(event.target.value)}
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
        {locked && <p className="notice err" role="alert">原译本已变化，无法继续保存。
          {drafts.size ? '可切换到已修改段落复制草稿，或导出全部草稿后重新打开校对。' : '请关闭并重新打开校对。'}</p>}
        {!locked && checked && <p className="notice success" role="status">{checked}</p>}
        {error && <p className="notice err" role="alert">{error}
          {!info && !locked && <button className="text-btn" onClick={() => { setError(''); setRetry(n => n + 1) }}>重新读取</button>}
        </p>}
      </fieldset>
      <div className="dialog-actions">
        <input type="file" accept=".txt,text/plain" hidden ref={picker} aria-label="选择校对草稿"
          onChange={e => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file) void save(true, file)
          }} />
        {drafts.size ? <button type="button" className="btn btn-ghost" onClick={exportDrafts}>导出草稿 TXT</button>
          : <button type="button" className="btn btn-ghost" disabled={busy || locked} onClick={() => picker.current?.click()}>导入草稿 TXT</button>}
        <button type="button" className="btn btn-ghost" disabled={busy || locked || !drafts.size} onClick={() => void save(true)}>检查修改</button>
        <button type="button" className="btn" disabled={busy || locked || !drafts.size} onClick={() => void save(false)}>
          {busy ? '处理中…' : drafts.size ? `保存 ${drafts.size} 处并免费重编译` : '保存并免费重编译'}
        </button>
      </div>
    </dialog>
  )
}
