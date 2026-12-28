'use client'

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { DEFAULT_CONCURRENCY, DEEPSEEK_MODELS, modelLabel } from '@/lib/models'
import type { PublicSettings } from '@/lib/types'
import Icon from './Icon'
import { keepDialogOpen, latestRequest, localErrorText, postPaper } from './paper-session'

const Context = createContext<{
  settings: PublicSettings
  openSettings: () => void
  submissionError: (message: string, signal: AbortSignal) => Promise<string>
} | null>(null)
export const useSettings = () => useContext(Context)!

export function settingsHeaders(settings: PublicSettings): Record<string, string> {
  // Missing credentials or a missing revision allow cache hits only.
  // Never invent a revision that could authorize another session's key.
  return { 'X-Arxiv-Settings-Revision': settings.keySource ? settings.revision ?? '' : '' }
}

function validSettings(data: Partial<PublicSettings> | undefined): data is PublicSettings {
  return data?.provider === 'deepseek' && typeof data.revision === 'string' && !!data.revision &&
    typeof data.model === 'string' && !!data.model && Number.isInteger(data.concurrency) &&
    typeof data.canRemember === 'boolean' && (data.keySource === null || data.keySource === 'environment' ||
      data.keySource === 'windows' || data.keySource === 'memory') &&
    (data.glossary === undefined || typeof data.glossary === 'string')
}

export async function readPublicSettings(requests: ReturnType<typeof latestRequest>, accept: (next: PublicSettings) => void) {
  const signal = requests.begin()
  const timeout = setTimeout(() => { if (!signal.aborted) requests.cancel() }, 10000)
  const cancelled = new Promise<undefined>(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true }))
  async function read() {
    const result = await fetch('/api/settings', { cache: 'no-store', signal })
    return result.ok ? result.json() : undefined
  }
  try {
    const current = await Promise.race([read(), cancelled])
    if (!signal.aborted && validSettings(current)) {
      accept(current)
      return current
    }
  } catch { /* A disconnected window keeps its previous settings. */ }
  finally {
    clearTimeout(timeout)
    if (!signal.aborted) requests.cancel()
  }
}

// Revisions are opaque. A delayed receipt can replace the settings used
// for its request, never a different version already seen on focus.
export function settingsSession(initial: PublicSettings, accept: (next: PublicSettings) => void) {
  const requests = latestRequest()
  let revision = initial.revision
  function receive(next: PublicSettings) {
    revision = next.revision
    accept(next)
  }
  const refresh = () => readPublicSettings(requests, receive)
  async function publish(next: PublicSettings, prior?: string) {
    if (revision !== prior && revision !== next.revision) return false
    // A concurrent read may have captured the pre-save state or another
    // window's more recent write. Replace it with one fresh read.
    const reading = requests.active
    requests.cancel()
    if (revision !== next.revision) receive(next)
    if (reading) {
      const checked = await refresh()
      return checked?.revision === next.revision && revision === next.revision
    }
    return true
  }
  async function post(body: { action: string; revision?: string; [key: string]: unknown }, signal: AbortSignal) {
    let result
    try {
      result = await postPaper('/api/settings', signal, JSON.stringify(body))
      if (signal.aborted) return
      // Every successful settings change creates a new revision. Echoing
      // the old public record does not confirm a save or a key removal.
      if (result.response.ok && (!validSettings(result.data) ||
          (body.action !== 'test' && result.data.revision === body.revision))) throw new Error()
    } catch {
      if (signal.aborted) return
      if (body.action === 'test') throw new Error('未能确认连接测试结果。未保存设置，程序没有自动重试。')
      void refresh()
      throw new Error('未能确认设置更改是否生效。程序没有自动重试，请先核对当前设置。')
    }
    const { response, data } = result
    if (!response.ok) {
      if (response.status === 409) {
        if (validSettings(data?.current)) await publish(data.current, body.revision)
        else void refresh()
      }
      throw new Error(localErrorText(data?.error, '操作失败，请检查设置。'))
    }
    if (await publish(data, body.revision)) return data as PublicSettings
  }
  return { refresh, post, cancel: requests.cancel }
}

// The paper routes use the same HTTP status for stale settings, bad input
// and an unreadable cache. Only a confirmed credential issue opens settings.
export async function resolveSubmissionError(message: string, signal: AbortSignal,
  refresh: () => Promise<PublicSettings | undefined>, open: () => void) {
  if (signal.aborted || !/^(?:翻译设置已更改，|请先在翻译设置中填写 DeepSeek API Key)/.test(message)) return message
  const current = await refresh()
  if (signal.aborted || !current) return message
  if (!current.keySource) {
    open()
    return ''
  }
  return '翻译设置已更改，本次未发送翻译请求。请确认当前模型和账户后再提交。'
}

export function SettingsProvider({ initial, children }: { initial: PublicSettings; children: ReactNode }) {
  const [settings, setSettings] = useState(initial)
  const [open, setOpen] = useState(false)
  const [{ refresh, post, cancel }] = useState(() => settingsSession(initial, setSettings))
  useEffect(() => {
    const focus = () => { if (!document.hidden) void refresh() }
    window.addEventListener('focus', focus)
    document.addEventListener('visibilitychange', focus)
    return () => {
      cancel()
      window.removeEventListener('focus', focus)
      document.removeEventListener('visibilitychange', focus)
    }
  }, [cancel, refresh])
  const openSettings = () => setOpen(true)
  return (
    <Context.Provider value={{ settings, openSettings,
      submissionError: (message, signal) => resolveSubmissionError(message, signal, refresh, openSettings) }}>
      {children}
      {open && <SettingsDialog current={settings} post={post} onClose={() => setOpen(false)} />}
    </Context.Provider>
  )
}

export function SettingsButton() {
  const { settings, openSettings } = useSettings()
  const needKey = !settings.keySource
  return (
    <div className="service-bar">
      <span className="service-name"><i className={needKey ? 'dot pending' : 'dot'} />
        {modelLabel(settings)}{needKey && ' · 未配置'}
      </span>
      <button type="button" className="btn btn-ghost btn-small" onClick={openSettings} aria-haspopup="dialog">
        <Icon name="sliders" size={16} />{settings.keySource ? '翻译设置' : '接入 DeepSeek'}
      </button>
    </div>
  )
}

function SettingsDialog({ current, post, onClose }: {
  current: PublicSettings
  post: ReturnType<typeof settingsSession>['post']
  onClose: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  // Keep the revision that populated the controls even when a focus
  // refresh discovers changes from another window.
  const [original, setOriginal] = useState(current)
  const revision = original.revision
  const [key, setKey] = useState('')
  const [glossary, setGlossary] = useState(current.glossary ?? '')
  const [model, setModel] = useState(current.model)
  const [concurrency, setConcurrency] = useState(current.concurrency)
  const [remember, setRemember] = useState(current.canRemember && current.keySource !== 'memory')
  const [pending, setPending] = useState('')
  const [submission] = useState(latestRequest)
  const [message, setMessage] = useState<{ error?: boolean; text: string }>()
  const stale = current.revision !== revision
  const fromEnv = original.keySource === 'environment'
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => { submission.cancel(); dialog.close() }
  }, [submission])

  async function submit(action: 'test' | 'save' | 'forget' | 'glossary') {
    if (stale || pending || submission.active) return
    if (action === 'forget' && !window.confirm(original.hasSeparateSavedKey
      ? '确定移除临时密钥并切换到另一个窗口保存的密钥？已生成的译本会保留。'
      : original.keySource === 'memory' ? '确定移除临时密钥？已生成的译本会保留。'
        : '确定移除本机保存的 DeepSeek 密钥？已生成的译本会保留。')) return
    const replaceSavedKey = action === 'save' && remember && original.hasSeparateSavedKey
    if (replaceSavedKey && !window.confirm('另一个窗口已经保存了密钥。确定用当前密钥替换它？')) return
    if (action === 'save' && original.keySource === 'windows' && !remember && !fromEnv &&
      !window.confirm('改为临时使用后，本机原有的加密密钥将被移除。重启软件需重新填写。确定继续？')) return
    const signal = submission.begin()
    setPending(action)
    setMessage(undefined)
    try {
      const data = await post(action === 'glossary' ? { action, revision, glossary } : {
        action, revision, provider: 'deepseek', model, apiKey: action !== 'forget' ? key.trim() : undefined,
        concurrency, remember, replaceSavedKey, glossary: action === 'forget' ? undefined : glossary,
      }, signal)
      if (!data || signal.aborted) return
      if (action !== 'test') setOriginal(data)
      if (action === 'glossary') {
        setGlossary(data.glossary ?? '')
        setMessage({ text: '术语已保存，其他设置保持不变。' })
      } else if (action === 'test') {
        setMessage({ text: '连接成功，所选模型已在账户的可用列表中。' })
      } else {
        setKey('')
        if (action === 'save') onClose()
        else {
          setRemember(data.canRemember && data.keySource !== 'memory')
          setMessage({ text: data.keySource === 'windows'
            ? '临时密钥已移除，现使用另一个窗口保存的密钥。' : '密钥已移除。可填写新密钥。' })
        }
      }
    } catch (e) {
      if (!signal.aborted) setMessage({ error: true, text: e instanceof Error ? e.message : '无法连接本机服务。' })
    } finally {
      if (!signal.aborted) {
        submission.cancel()
        setPending('')
      }
    }
  }

  return (
    <dialog ref={ref} className="settings" aria-labelledby="settings-title" onCancel={e => {
      e.preventDefault()
      if (!pending && !submission.active) onClose()
      else if (!e.cancelable) keepDialogOpen(e.currentTarget, ref)
    }}>
      <form onSubmit={e => { e.preventDefault(); void submit('save') }} onChange={() => setMessage(undefined)}>
        <div className="dialog-head">
          <h2 id="settings-title">翻译设置</h2>
          <button type="button" className="icon-btn" aria-label="关闭设置" disabled={!!pending} onClick={onClose}><Icon name="close" /></button>
        </div>
        {stale && !pending && <p role="alert" className="notice err">
          翻译设置已更改。请复制需要保留的术语，关闭并重新打开设置后再操作。
        </p>}
        <fieldset disabled={!!pending}>
            <div className="field-line">
              <label htmlFor="ds-key">DeepSeek API Key</label>
              <a href="https://platform.deepseek.com/api_keys" target="_blank" rel="noreferrer">获取密钥 <Icon name="external" size={13} /></a>
            </div>
            <div className="key-field">
              <Icon name="lock" size={17} />
              <input id="ds-key" type="password" disabled={fromEnv} value={key} autoComplete="new-password"
                spellCheck={false} maxLength={256} onChange={e => setKey(e.target.value)}
                placeholder={fromEnv ? '已通过环境变量配置' : original.keySource ? '已配置，留空沿用原密钥' : '粘贴 sk- 开头的密钥'} />
            </div>
            {!fromEnv && <div className="field-line key-options">
              {original.canRemember ? <label className="check"><input type="checkbox" checked={remember}
                onChange={e => setRemember(e.target.checked)} />使用当前 Windows 账户加密保存</label>
                : <span>密钥仅在本次运行期间有效</span>}
              {original.keySource && <button type="button" disabled={stale} className="text-btn danger" onClick={() => void submit('forget')}>移除密钥</button>}
            </div>}
            {original.hasSeparateSavedKey ? <p className="field-help">
              当前使用临时密钥。另一个窗口保存的密钥会在重启后生效，勾选加密保存将替换它。
            </p> : !fromEnv && original.canRemember && !remember &&
              <p className="field-help">密钥仅保留在服务内存中，重启后需重新填写。</p>}
          <div className="model-fields">
            <label>翻译模型
              <select value={model} onChange={e => setModel(e.target.value)}>
                {DEEPSEEK_MODELS.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
            <label>并发请求
              <select value={concurrency} onChange={e => setConcurrency(Number(e.target.value))}>
                {Array.from({ length: 8 }, (_, i) => <option key={i} value={i + 1}>{i + 1}{i + 1 === DEFAULT_CONCURRENCY ? '（默认）' : ''}</option>)}
              </select>
            </label>
          </div>
          <details className="glossary-settings">
            <summary>自定义术语<span>{glossary.trim() ? glossary.split('\n').filter(v => v.trim()).length + ' 条' : '可选'}</span></summary>
            <label htmlFor="ds-glossary">每行填写一组英文术语和中文译名</label>
            <textarea id="ds-glossary" value={glossary} rows={4} maxLength={4000}
              onChange={e => setGlossary(e.target.value)} spellCheck={false} autoComplete="off"
              aria-describedby="glossary-help" placeholder={'point cloud = 点云\nVLA = 视觉语言动作模型'} />
            <p className="field-help" id="glossary-help">
              最多 60 条，保存在本机。只把本段匹配的术语发给 DeepSeek。已译段落保持不变。
            </p>
            {glossary !== (original.glossary ?? '') && <button type="button" disabled={stale} className="btn btn-ghost btn-small"
              onClick={() => void submit('glossary')}>{pending === 'glossary' ? '保存中…' : '只保存术语'}</button>}
          </details>
          <p className="field-help">
            测试仅查询模型列表。翻译时会将论文片段发送至 DeepSeek 官方接口，按 API 用量计费。
            新设置对后续任务生效。
          </p>
          {!stale && message && <p role="status" className={message.error ? 'notice err' : 'notice success'}>{message.text}</p>}
          <div className="dialog-actions">
            <button type="button" disabled={stale} className="btn btn-ghost" onClick={() => void submit('test')}>
              {pending === 'test' ? '正在测试…' : '测试连接'}</button>
            <button className="btn" type="submit" disabled={stale}>{pending === 'save' ? '保存中…' : '验证并保存'}</button>
          </div>
        </fieldset>
      </form>
    </dialog>
  )
}
