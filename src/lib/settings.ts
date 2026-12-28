import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { normalizeGlossary } from './glossary'
import { CACHE_ROOT } from './paths'
import { readJson, writeJson } from './fsx'
import { acquireSettingsWriter } from './library-writer'
import { DEEPSEEK_MODELS, DEFAULT_DEEPSEEK_MODEL, DEFAULT_CONCURRENCY } from './models'
import { checkKey, testDeepSeek } from './deepseek'
import type { PublicSettings, TranslationSettings } from './types'

const file = path.join(CACHE_ROOT, '_settings', 'translation.json')
const canRemember = process.platform === 'win32'
type StoredSettings = TranslationSettings & { protectedKey?: string; glossary?: string; revision?: string }
const store = globalThis as typeof globalThis & {
  __arxivSessionKey?: string
  __arxivSettingsRevision?: number
  __arxivSettingsWriting?: boolean
  __arxivSessionRevision?: { fingerprint: string; id: string }
}

function environmentKey() {
  return process.env.DEEPSEEK_API_KEY?.trim() ?? ''
}

function defaultSettings(): TranslationSettings {
  const configured = process.env.DEEPSEEK_MODEL?.trim()
  const model = DEEPSEEK_MODELS.find(item => item.id === configured)?.id ?? DEFAULT_DEEPSEEK_MODEL
  return { provider: 'deepseek', model, concurrency: DEFAULT_CONCURRENCY }
}

// Windows DPAPI 绑定当前用户。密钥只通过 stdin 传递，不出现在进程参数或异常中。
async function windowsKey(value: string, encrypt: boolean): Promise<string> {
  if (!canRemember) throw new Error('此系统请使用临时密钥或 .env.local。')
  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Security',
    '$data=[Console]::In.ReadToEnd()',
    encrypt ? '$bytes=[Text.Encoding]::UTF8.GetBytes($data)' : '$bytes=[Convert]::FromBase64String($data)',
    `$out=[Security.Cryptography.ProtectedData]::${encrypt ? 'Protect' : 'Unprotect'}($bytes,$null,'CurrentUser')`,
    encrypt ? '[Console]::Write([Convert]::ToBase64String($out))' : '[Console]::Write([Text.Encoding]::UTF8.GetString($out))',
  ].join(';')
  const bin = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise((resolve, reject) => {
    const child = execFile(bin, ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 12_000, encoding: 'utf8' }, (err, stdout) => {
        if (err || !stdout) reject(new Error('Windows 密钥保护不可用，请重新填写密钥并取消勾选本机保存。'))
        else resolve(stdout)
      })
    child.stdin?.on('error', () => {})
    child.stdin?.end(value)
  })
}

async function readStored(forWrite = false): Promise<StoredSettings> {
  // The library and free preview must remain usable even if the settings
  // file is unreadable. Writes must never replace it with inferred defaults.
  const stored = await readJson<Partial<StoredSettings> | undefined>(file, undefined, forWrite)
  if (stored === undefined) return defaultSettings()
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    if (forWrite) throw new Error('本地 translation.json 格式异常。请先备份并检查该文件，原有设置未被覆盖。')
    return defaultSettings()
  }
  const revision = typeof stored.revision === 'string' &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(stored.revision) ? stored.revision : undefined
  // Never trust a value from an older settings schema as a worker count,
  // an arbitrary provider, or a plain-text substitute for Windows DPAPI.
  const protectedKey = typeof stored.protectedKey === 'string' && stored.protectedKey.length <= 16384 &&
    /^[A-Za-z0-9+/]{16,}={0,2}$/.test(stored.protectedKey) ? stored.protectedKey : undefined
  let glossary: string | undefined
  try { glossary = normalizeGlossary(stored.glossary ?? '') || undefined }
  catch { /* Discard a malformed optional dictionary without losing a saved key. */ }
  if (stored.provider !== 'deepseek' || !DEEPSEEK_MODELS.some(m => m.id === stored.model)) {
    return { ...defaultSettings(), protectedKey, glossary, revision }
  }
  const count = stored.concurrency
  const concurrency = typeof count === 'number' && Number.isInteger(count) && count >= 1 && count <= 8
    ? count : DEFAULT_CONCURRENCY
  return { provider: 'deepseek', model: stored.model!, concurrency, protectedKey, glossary, revision }
}

// Environment overrides and temporary accounts are not identified by the
// file revision. Never let an old tab authorize a different account after
// a restart. The UI sees an opaque random ID, not a credential fingerprint.
function publicSettings(stored: StoredSettings): PublicSettings {
  const { provider, model, concurrency, protectedKey, glossary } = stored
  const keySource = environmentKey() ? 'environment' : store.__arxivSessionKey ? 'memory' : protectedKey ? 'windows' : null
  let revision = stored.revision ?? '0'
  if (keySource) {
    const credential = environmentKey() || store.__arxivSessionKey || protectedKey
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([keySource, credential, protectedKey, revision, model, concurrency, glossary])).digest('hex')
    if (store.__arxivSessionRevision?.fingerprint !== fingerprint) {
      store.__arxivSessionRevision = { fingerprint, id: randomUUID() }
    }
    revision = store.__arxivSessionRevision.id
  } else {
    delete store.__arxivSessionRevision
  }
  return { provider, model, concurrency, keySource, canRemember, revision, ...(glossary && { glossary }),
    ...(keySource === 'memory' && protectedKey && { hasSeparateSavedKey: true }) }
}

export async function getSettings(): Promise<PublicSettings> {
  return publicSettings(await readStored())
}

export async function getDeepSeekKey() {
  const saved = environmentKey() || store.__arxivSessionKey
  if (saved) return saved
  const { protectedKey } = await readStored()
  return protectedKey ? windowsKey(protectedKey, false) : ''
}

export function parseSettings(body: Record<string, unknown>): TranslationSettings {
  const { provider, model, concurrency } = body
  if (provider !== 'deepseek') throw new Error('只支持 DeepSeek 官方接口。')
  if (typeof concurrency !== 'number' || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) {
    throw new Error('并发数应为 1 至 8 之间的整数。')
  }
  if (typeof model !== 'string' || !DEEPSEEK_MODELS.some(item => item.id === model)) {
    throw new Error('请选择可用的 DeepSeek 模型。')
  }
  return { provider, model, concurrency }
}

function checkCachePath() {
  // Never write to a directory captured before the library was selected.
  if (path.resolve(process.env.ARXIV_CACHE_ROOT || '.cache') !== CACHE_ROOT) {
    throw new Error('缓存路径已更改。请重新启动软件再保存设置。')
  }
}

export class SettingsChanged extends Error {
  constructor() { super('设置已在其他窗口更改。请关闭并重新打开翻译设置后再保存。') }
}

export async function changeSettings(body: Record<string, unknown>, signal: AbortSignal) {
  checkCachePath()
  const revision = store.__arxivSettingsRevision ?? 0
  const current = await readStored(true)
  const { revision: session, hasSeparateSavedKey } = publicSettings(current)
  if (body.revision !== undefined && body.revision !== session) throw new SettingsChanged()

  async function verifyCurrent() {
    const latest = await readStored(true)
    if (JSON.stringify(latest) !== JSON.stringify(current) ||
        publicSettings(latest).revision !== session ||
        revision !== (store.__arxivSettingsRevision ?? 0)) throw new SettingsChanged()
    signal.throwIfAborted()
    checkCachePath()
    return publicSettings(latest)
  }

  async function commit(next: StoredSettings, memoryKey?: string) {
    // An earlier, slow model-list check must not put a deleted key back
    // or overwrite a newer save made in another window.
    if (store.__arxivSettingsWriting || revision !== (store.__arxivSettingsRevision ?? 0)) throw new SettingsChanged()
    store.__arxivSettingsWriting = true
    let release: (() => Promise<void>) | undefined
    try {
      release = await acquireSettingsWriter(new SettingsChanged())
      await verifyCurrent()
      const saved = { ...next, revision: randomUUID() }
      await writeJson(file, saved)
      store.__arxivSessionKey = memoryKey
      store.__arxivSettingsRevision = revision + 1
      return publicSettings(saved)
    } finally {
      await release?.()
      store.__arxivSettingsWriting = false
    }
  }

  if (body.action === 'glossary') {
    const glossary = normalizeGlossary(body.glossary) || undefined
    return commit({ ...current, glossary }, store.__arxivSessionKey)
  }
  if (body.action === 'forget') {
    if (environmentKey()) throw new Error('密钥来自环境变量，请在 .env.local 或系统环境中移除。')
    return commit(hasSeparateSavedKey ? current : { ...current, protectedKey: undefined })
  }
  if (body.action !== 'save' && body.action !== 'test') throw new Error('未知的设置操作。')
  const settings = parseSettings(body)
  const glossary = body.glossary === undefined ? current.glossary : normalizeGlossary(body.glossary) || undefined
  let protectedKey = current.protectedKey
  let sessionKey = store.__arxivSessionKey
  const typed = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
  if (typed && environmentKey()) throw new Error('已配置 DEEPSEEK_API_KEY，请在环境变量中更换。')
  if (!environmentKey() && protectedKey && body.action === 'save' && typeof body.remember !== 'boolean') {
    throw new Error('请明确选择是否继续加密保存已有密钥。')
  }
  if (body.action === 'save' && body.remember === true && hasSeparateSavedKey && body.replaceSavedKey !== true) {
    throw new Error('另一个窗口已经保存了密钥。请确认是否要用当前密钥替换。')
  }
  // Use the credential from the revision the user confirmed. A second
  // independent disk read could select a key just saved in another process.
  const key = typed || environmentKey() || sessionKey || (protectedKey ? await windowsKey(protectedKey, false) : '')
  checkKey(key)
  if (!typed && !sessionKey && protectedKey && !environmentKey()) await verifyCurrent()
  await testDeepSeek(key, settings.model, signal)
  if (body.action === 'test') return verifyCurrent()
  if (!environmentKey()) {
    if (body.remember === true) {
      if (typed || sessionKey || !protectedKey) protectedKey = await windowsKey(key, true)
      sessionKey = undefined
    } else {
      if (!hasSeparateSavedKey) protectedKey = undefined
      sessionKey = key
    }
  }
  return commit({ ...settings, protectedKey, glossary }, sessionKey)
}
