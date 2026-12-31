'use client'

import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState, useTransition } from 'react'
import { paperUrl, parseArxivId } from '@/lib/paper-id'
import type { LayoutSelfTest } from '@/lib/types'
import { settingsHeaders, useSettings } from './TranslationSettings'
import { latestRequest, requestPaper } from './paper-session'
import Icon from './Icon'

const EXAMPLES = ['2501.14787', '1706.03762', '1512.03385']
const MAX_INPUT = 1024
const TOO_LONG = '粘贴内容超过 1024 个字符。请重新粘贴完整的 arXiv 编号或短链接，并核对版本号。'

// Edge can deliver the Enter character after compositionend but before
// keyup. Let the IME consume the key without authorizing a form submit.
export function paperEntryKeys() {
  let composing = false
  let choosing = false
  return {
    onCompositionStart() { composing = true },
    onCompositionEnd() { composing = false; choosing = true },
    onKeyUp() { choosing = false },
    onBlur() { composing = choosing = false },
    keyDown(event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>) {
      choosing = composing || event.isComposing || event.keyCode === 229
      return choosing
    },
    canSubmit() { return !composing && !choosing },
  }
}

export async function checkLocalLayout(signal: AbortSignal): Promise<LayoutSelfTest> {
  const response = await fetch('/api/layout-test', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal,
  })
  const data = response.ok && await response.json()
  if (!['pass', 'limited', 'error'].includes(data?.status) ||
      typeof data.message !== 'string' || !data.message.trim()) throw new Error()
  return { status: data.status, message: data.message }
}

export default function NewPaperForm() {
  const router = useRouter()
  const { settings, submissionError } = useSettings()
  const input = useRef<HTMLInputElement>(null)
  const [value, setValue] = useState('')
  const [preservePages, setPreservePages] = useState(false)
  const [busy, setBusy] = useState<'preview' | 'translate' | null>(null)
  const [navigating, startNavigation] = useTransition()
  const [submission] = useState(latestRequest)
  const [inspection] = useState(latestRequest)
  const blocked = !!busy || navigating
  const [keys] = useState(paperEntryKeys)
  const [error, setError] = useState('')
  const [test, setTest] = useState<LayoutSelfTest | 'running'>()
  useEffect(() => submission.cancel, [submission])
  useEffect(() => inspection.cancel, [inspection])

  async function checkLayout() {
    if (test === 'running' || inspection.active) return
    const signal = inspection.begin()
    setTest('running')
    // Leave time for first-run TeX initialization and the PDF audit.
    const timer = setTimeout(() => {
      if (signal.aborted) return
      inspection.cancel()
      setTest({ status: 'error', message: '等待自检结果超时，请检查本机服务后重新自检。' })
    }, 300_000)
    try {
      const result = await checkLocalLayout(signal)
      if (!signal.aborted) setTest(result)
    } catch {
      if (!signal.aborted) setTest({ status: 'error', message: '自检未完成，请检查本机服务是否仍在运行。' })
    } finally {
      clearTimeout(timer)
      if (!signal.aborted) inspection.cancel()
    }
  }

  async function submit(preview = false, fromInput = false) {
    if (blocked || submission.active) return
    if (!parseArxivId(value)) {
      setError(value.length > MAX_INPUT ? TOO_LONG : '请输入有效的 arXiv 编号或链接，例如 2501.14787v2 或 https://arxiv.org/abs/2501.14787。')
      input.current?.focus()
      return
    }
    if (!preview && fromInput && settings.keySource &&
        !window.confirm('回车将开始正式翻译，新译本按 DeepSeek 用量计费。仅检查排版可取消后点击“免费试排”。继续吗？')) return
    setBusy(preview ? 'preview' : 'translate')
    setError('')
    // Leaving this page cancels navigation, not the already accepted job.
    const signal = submission.begin()
    try {
      const id = await requestPaper({ input: value.trim(), preview, preservePages }, signal, settingsHeaders(settings))
      if (signal.aborted) return
      startNavigation(() => router.push(paperUrl(id)))
    } catch (e) {
      if (signal.aborted) return
      const reason = e instanceof Error ? e.message : '提交失败，请检查本地服务。'
      const message = preview ? reason : await submissionError(reason, signal)
      if (!signal.aborted) setError(message)
    } finally {
      if (!signal.aborted) {
        submission.cancel()
        setBusy(null)
      }
    }
  }

  return (
    <form className="submit-paper" onSubmit={e => {
      e.preventDefault()
      if (keys.canSubmit()) void submit(false, true)
    }}>
      <div className="layout-choice">
        <div role="group" aria-label="排版方式">
          <button type="button" aria-pressed={!preservePages} disabled={blocked} onClick={() => setPreservePages(false)}>源码优先</button>
          <button type="button" aria-pressed={preservePages} disabled={blocked} onClick={() => setPreservePages(true)}>保留原页</button>
        </div>
        <span>{preservePages ? '完整保留原 PDF，逐页附上可提取正文的译文。此模式的正式译本会单独保存和计费。'
          : '沿用论文模板，缺少可用源码时自动改用原页对照。'}</span>
        <button type="button" className="self-test" title="在本机试编译一页中文样张，无需密钥，不调用 DeepSeek"
          disabled={test === 'running' || blocked} onClick={() => void checkLayout()}>
          {test === 'running' ? <><span className="spin" />自检中…</> : <><Icon name="tool" size={16} />排版自检</>}
        </button>
      </div>
      {test && <div role="status" className={'test-result ' + (test === 'running' ? 'testing' : test.status)}>
        {test === 'running' ? '正在本机试编译中文、公式和图表，不调用翻译服务。' : <>
          {test.status === 'pass' && <Icon name="check" size={17} />}
          <span style={{ overflowWrap: 'anywhere' }}>{test.message}</span>
          <button type="button" className="test-close" onClick={() => setTest(undefined)} aria-label="收起自检结果">
            <Icon name="close" size={16} />
          </button>
        </>}
      </div>}
      <div className="input-card">
        <label className="paper-input">
          <Icon name="link" size={21} />
          {/* Edge drops a cut surrogate pair. Reserve two UTF-16 units so a
              pasted version or second ID cannot truncate to a valid prefix. */}
          <input ref={input} value={value} disabled={blocked} onChange={e => {
            setValue(e.target.value)
            setError(e.target.value.length > MAX_INPUT ? TOO_LONG : '')
          }}
            onCompositionStart={keys.onCompositionStart} onCompositionEnd={keys.onCompositionEnd}
            onKeyUp={keys.onKeyUp} onBlur={keys.onBlur}
            onKeyDown={e => {
              if (keys.keyDown(e.nativeEvent) || e.key !== 'Enter') return
              e.preventDefault()
              if (!e.repeat) void submit(false, true)
            }}
            placeholder="粘贴 arXiv 链接或输入论文编号" aria-label="arXiv 链接或编号" maxLength={MAX_INPUT + 2}
            spellCheck={false} autoComplete="off" />
        </label>
        {/* A native submit button also gets a click on implicit Enter.
            Only direct activation of these buttons can bypass the prompt. */}
        <div className="submit-actions" onKeyDown={e => { if (e.repeat && e.key === 'Enter') e.preventDefault() }}>
          <button type="button" className="btn btn-ghost" disabled={blocked} onClick={e => { if (e.detail < 2) void submit(true) }}
            title="用中文占位文字生成排版样张，无需密钥，不调用 DeepSeek">
            {busy === 'preview' ? <><span className="spin" />试排中</> : '免费试排'}
          </button>
          <button type="button" className="btn" disabled={blocked} onClick={e => { if (e.detail < 2) void submit() }}>
            {busy === 'translate' ? <><span className="spin" />提交中</> : <>开始翻译 <Icon name="arrow" /></>}
          </button>
        </div>
      </div>
      <div className="examples">
        <span>试试</span>
        {EXAMPLES.map(ex => <button type="button" key={ex} className="chip" disabled={blocked}
          onClick={() => { setValue(ex); setError(''); input.current?.focus() }}>{ex}</button>)}
        <span className="billing">开始翻译会先免费预检排版，通过后按 DeepSeek 用量计费</span>
      </div>
      {error && <div role="alert" className="notice err" style={{ overflowWrap: 'anywhere' }}>{error}</div>}
    </form>
  )
}
