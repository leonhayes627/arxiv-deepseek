'use client'

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { DEFAULT_CONCURRENCY, DEEPSEEK_MODELS, modelLabel } from '@/lib/models'
import type { PublicSettings } from '@/lib/types'
import Icon from './Icon'
import { latestRequest } from './paper-session'

const Context = createContext<{ settings: PublicSettings; openSettings: () => void } | null>(null)
export const useSettings = () => useContext(Context)!

export function settingsHeaders(settings: PublicSettings): Record<string, string> {
  // Missing credentials or a missing revision allow cache hits only.
  // Never invent a revision that could authorize another session's key.
  return { 'X-Arxiv-Settings-Revision': settings.keySource ? settings.revision ?? '' : '' }
}

export function SettingsProvider({ initial, children }: { initial: PublicSettings; children: ReactNode }) {
  const [settings, setSettings] = useState(initial)
  const [open, setOpen] = useState(false)
  const [requests] = useState(latestRequest)
  useEffect(() => {
    const refresh = async () => {
      if (document.hidden) return
      const signal = requests.begin()
      try {
        const result = await fetch('/api/settings', { cache: 'no-store', signal })
        const current = result.ok && await result.json()
        if (!signal.aborted && current) setSettings(current)
      } catch { /* 断线时保留上次设置 */ }
    }
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      requests.cancel()
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [requests])
  return (
    <Context.Provider value={{ settings, openSettings: () => setOpen(true) }}>
      {children}
      {open && <SettingsDialog current={settings} onChange={next => {
        requests.cancel()
        setSettings(next)
      }} onClose={() => setOpen(false)} />}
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

function SettingsDialog({ current, onChange, onClose }: {
  current: PublicSettings
  onChange: (settings: PublicSettings) => void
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
  const submitting = useRef(false)
  const [message, setMessage] = useState<{ error?: boolean; text: string }>()
  const fromEnv = current.keySource === 'environment'
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])

  async function submit(action: 'test' | 'save' | 'forget' | 'glossary') {
    if (pending || submitting.current) return
    if (action === 'forget' && !window.confirm('确定移除本机保存的 DeepSeek 密钥？已生成的译本会保留。')) return
    if (action === 'save' && original.keySource === 'windows' && !remember && !fromEnv &&
      !window.confirm('改为临时使用后，本机原有的加密密钥将被移除。重启软件需重新填写。确定继续？')) return
    submitting.current = true
    setPending(action)
    setMessage(undefined)
    try {
      const res = await fetch('/api/settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'glossary' ? { action, revision, glossary } : { action, revision, provider: 'deepseek', model, apiKey: action !== 'forget' ? key.trim() : undefined,
          concurrency, remember, glossary: action === 'forget' ? undefined : glossary }),
      })
      const data = await res.json()
      if (res.status === 409 && data.current) onChange(data.current)
      if (!res.ok) throw new Error(data.error || '操作失败，请重试。')
      if (action !== 'test') setOriginal(data)
      if (action === 'glossary') {
        setGlossary(data.glossary ?? '')
        onChange(data)
        setMessage({ text: '术语已保存，其他设置保持不变。' })
      } else if (action === 'test') {
        setMessage({ text: '连接成功，所选模型已在账户的可用列表中。' })
      } else {
        setKey('')
        onChange(data)
        if (action === 'save') onClose()
        else setMessage({ text: '密钥已移除。可填写新密钥。' })
      }
    } catch (e) {
      setMessage({ error: true, text: e instanceof Error ? e.message : '无法连接本机服务。' })
    } finally {
      submitting.current = false
      setPending('')
    }
  }

  return (
    <dialog ref={ref} className="settings" aria-labelledby="settings-title" onCancel={e => {
      e.preventDefault()
      if (!pending) onClose()
    }}>
      <form onSubmit={e => { e.preventDefault(); void submit('save') }} onChange={() => setMessage(undefined)}>
        <div className="dialog-head">
          <h2 id="settings-title">翻译设置</h2>
          <button type="button" className="icon-btn" aria-label="关闭设置" disabled={!!pending} onClick={onClose}><Icon name="close" /></button>
        </div>
        <fieldset disabled={!!pending}>
            <div className="field-line">
              <label htmlFor="ds-key">DeepSeek API Key</label>
              <a href="https://platform.deepseek.com/api_keys" target="_blank" rel="noreferrer">获取密钥 <Icon name="external" size={13} /></a>
            </div>
            <div className="key-field">
              <Icon name="lock" size={17} />
              <input id="ds-key" type="password" disabled={fromEnv} value={key} autoComplete="new-password"
                spellCheck={false} maxLength={256} onChange={e => setKey(e.target.value)}
                placeholder={fromEnv ? '已通过环境变量配置' : current.keySource ? '已配置，留空沿用原密钥' : '粘贴 sk- 开头的密钥'} />
            </div>
            {!fromEnv && <div className="field-line key-options">
              {current.canRemember ? <label className="check"><input type="checkbox" checked={remember}
                onChange={e => setRemember(e.target.checked)} />使用当前 Windows 账户加密保存</label>
                : <span>密钥仅在本次运行期间有效</span>}
              {current.keySource && <button type="button" className="text-btn danger" onClick={() => void submit('forget')}>移除密钥</button>}
            </div>}
            {!fromEnv && current.canRemember && !remember && <p className="field-help">密钥仅保留在服务内存中，重启后需重新填写。</p>}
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
            {glossary !== (current.glossary ?? '') && <button type="button" className="btn btn-ghost btn-small"
              onClick={() => void submit('glossary')}>{pending === 'glossary' ? '保存中…' : '只保存术语'}</button>}
          </details>
          <p className="field-help">
            测试仅查询模型列表。翻译时会将论文片段发送至 DeepSeek 官方接口，按 API 用量计费。
            新设置对后续任务生效。
          </p>
          {message && <p role="status" className={message.error ? 'notice err' : 'notice success'}>{message.text}</p>}
          <div className="dialog-actions">
            <button type="button" className="btn btn-ghost" onClick={() => void submit('test')}>
              {pending === 'test' ? '正在测试…' : '测试连接'}</button>
            <button className="btn" type="submit">{pending === 'save' ? '保存中…' : '验证并保存'}</button>
          </div>
        </fieldset>
      </form>
    </dialog>
  )
}
