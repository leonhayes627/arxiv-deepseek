import { setTimeout as delay } from 'node:timers/promises'

const ENDPOINT = 'https://api.deepseek.com'
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
export type Messages = Array<{ role: 'system' | 'user'; content: string }>
export type Usage = { promptTokens: number; completionTokens: number }
export type Completion = (messages: Messages, signal: AbortSignal) => Promise<string>

export class TranslationError extends Error {
  constructor(readonly code: string, message: string, readonly retryable = false, readonly retryAfterMs = 0) {
    super(message)
  }
}

function httpError(status: number, retryAfter: string | null) {
  // 不使用服务端返回的错误正文，有的鉴权错误会带回密钥片段。
  const messages: Record<number, string> = {
    400: 'DeepSeek 请求参数无效，请检查模型设置。',
    401: 'DeepSeek API Key 无效或已失效，请在翻译设置中更换。',
    402: 'DeepSeek 账户余额不足，请充值后继续翻译。',
    403: 'DeepSeek 拒绝了访问，请检查账户与模型权限。',
    404: 'DeepSeek 接口或模型不可用，请重新选择模型。',
    408: 'DeepSeek 等待请求超时，请稍后重试。',
    422: 'DeepSeek 无法处理请求，请检查模型设置。',
    429: 'DeepSeek 请求过于频繁，请降低并发数或稍后继续。',
    503: 'DeepSeek 服务繁忙，请稍后重试。',
  }
  const seconds = Number(retryAfter)
  const pause = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter ?? '') - Date.now()
  const retryable = status === 408 || status === 429 || status >= 500
  return new TranslationError('DEEPSEEK_' + status, messages[status] || `DeepSeek 请求失败（HTTP ${status}）。`,
    retryable, Math.max(0, pause || 0))
}

export function checkKey(key: string) {
  if (!key) throw new TranslationError('NO_KEY', '请先在翻译设置中填写 DeepSeek API Key。')
  if (!/^[\x21-\x7e]{8,256}$/.test(key)) {
    throw new TranslationError('INVALID_KEY', 'API Key 格式有误，请只粘贴密钥本身。')
  }
}

function invalidResponse() {
  return new TranslationError('RESPONSE', 'DeepSeek 返回中断或格式异常。为避免重复计费，已停止自动重发，请稍后继续。')
}

function invalidModelList() {
  return new TranslationError('MODEL_RESPONSE', '无法读取 DeepSeek 模型列表，请检查网络连接后重新测试。')
}

function uncertainRequest(reason: string) {
  return new TranslationError('REQUEST_UNCERTAIN', reason + '，无法确认请求是否已处理。为避免重复计费，已停止自动重发，请核对用量后再继续。')
}

const timeoutCodes = new Set([
  'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
])

const beforeConnectCodes = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH',
])

function transportFailure(error: unknown) {
  // A fetch TypeError may wrap a DNS failure, timeout, or a connection
  // reset after uploading the entire POST. Never inspect or expose messages.
  for (let i = 0; i < 3 && error && typeof error === 'object'; i++) {
    const { name, code, cause } = error as { name?: unknown; code?: unknown; cause?: unknown }
    if (name === 'TimeoutError' || (typeof code === 'string' && timeoutCodes.has(code))) return 'timeout'
    if (typeof code === 'string' && beforeConnectCodes.has(code)) return 'before-connect'
    error = cause
  }
  return 'unknown'
}

const errorCodes = new Map([
  ['invalid_request_error', 400], ['authentication_error', 401], ['invalid_api_key', 401],
  ['insufficient_balance', 402], ['insufficient_quota', 402], ['permission_denied', 403],
  ['model_not_found', 404], ['rate_limit_exceeded', 429], ['rate_limit_error', 429],
  ['server_error', 500], ['service_unavailable', 503],
])

// Only recognize public error codes. The upstream message can include a key,
// the paper's text or other private details, even in an HTTP 200 envelope.
function embeddedError(error: unknown, retryAfter: string | null) {
  if (!error || typeof error !== 'object') return invalidResponse()
  const { code, type } = error as { code?: unknown; type?: unknown }
  for (const item of [code, type]) {
    if (typeof item !== 'string' && typeof item !== 'number') continue
    const status = /^[45]\d\d$/.test(String(item)) ? Number(item) : errorCodes.get(String(item).toLowerCase())
    if (status) return httpError(status, retryAfter)
  }
  return invalidResponse()
}

// A non-streaming completion can still arrive in arbitrary UTF-8 chunks.
// Bound decoded input and cancel the reader on pause, including during a
// keep-alive or a stalled response. Never wait for server-side cancellation.
async function readJson(response: Response, signal: AbortSignal, errorBody = false) {
  signal.throwIfAborted()
  const reader = response.body?.getReader()
  if (!reader) throw invalidResponse()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let size = 0, text = ''
    while (true) {
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) {
        text += decoder.decode()
        // Rate limit responses can also be empty or plain text. Never
        // echo error bodies, even when they are not valid JSON.
        if (errorBody && !text.trimStart().startsWith('{')) return
        return JSON.parse(text)
      }
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) throw invalidResponse()
      text += decoder.decode(value, { stream: true })
    }
  } catch (error) {
    cancel()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

function hasCompletion(result: { choices?: unknown[]; usage?: Record<string, unknown> } | null | undefined) {
  const usage = result?.usage
  return !!(result?.choices?.length || tokenCount(usage?.prompt_tokens) ||
    tokenCount(usage?.completion_tokens) || tokenCount(usage?.total_tokens))
}

async function request(key: string, signal: AbortSignal, body?: object) {
  signal.throwIfAborted()
  checkKey(key)
  const timeout = AbortSignal.timeout(body ? 90_000 : 12_000)
  const active = AbortSignal.any([signal, timeout])
  let received = false
  const cancelled = Promise.withResolvers<never>()
  const stop = () => cancelled.reject(active.reason)
  active.addEventListener('abort', stop, { once: true })
  try {
    active.throwIfAborted()
    // The async wrapper also catches a synchronous error raised at the
    // same instant as cancellation, so both rejections have a handler.
    const send = async () => fetch(ENDPOINT + (body ? '/chat/completions' : '/models'), {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      redirect: 'error',
      signal: active,
    })
    const response = await Promise.race([send(), cancelled.promise])
    received = true
    const retryAfter = response.headers.get('retry-after')
    if (!response.ok || active.aborted) {
      const error = httpError(response.status, retryAfter)
      if (body && error.retryable && response.status !== 502 && response.status !== 504 &&
          response.body && !active.aborted) {
        // A retryable HTTP status can still carry a generated result. Bound
        // this check separately so a stalled error never hangs the worker.
        const check = AbortSignal.any([active, AbortSignal.timeout(3000)])
        let result
        try { result = await readJson(response, check, true) }
        catch {
          active.throwIfAborted()
          throw uncertainRequest('DeepSeek 错误响应不完整')
        }
        if (hasCompletion(result)) throw uncertainRequest('DeepSeek 同时返回了错误和生成结果或用量')
      } else {
        void response.body?.cancel().catch(() => {})
      }
      active.throwIfAborted()
      throw error
    }
    const result = await readJson(response, active)
    active.throwIfAborted()
    if (result?.error) {
      // A completion or non-zero usage alongside a nominally retryable error
      // may mean the model already ran. Trust neither part of this envelope.
      if (body && hasCompletion(result)) {
        throw uncertainRequest('DeepSeek 同时返回了错误和生成结果或用量')
      }
      throw embeddedError(result.error, retryAfter)
    }
    return result
  } catch (error) {
    signal.throwIfAborted()
    const failure = transportFailure(error)
    if (timeout.aborted || failure === 'timeout') throw new TranslationError('TIMEOUT', body
      ? 'DeepSeek 请求超时，已停止自动重发，请核对用量后再继续。'
      : '查询 DeepSeek 模型列表超时，请检查网络后重试。')
    if (error instanceof TranslationError) {
      if (!body && error.code === 'RESPONSE') throw invalidModelList()
      // The gateway can lose the reply after the upstream accepted the POST.
      if (body && (error.code === 'DEEPSEEK_502' || error.code === 'DEEPSEEK_504')) {
        throw uncertainRequest('DeepSeek 网关响应异常（HTTP ' + error.code.slice(-3) + '）')
      }
      throw error
    }
    // The server may already have charged for a completion after HTTP 200.
    if (received) throw body ? invalidResponse() : invalidModelList()
    if (body && failure !== 'before-connect') {
      throw uncertainRequest('收到 DeepSeek 响应前连接中断')
    }
    throw new TranslationError('NETWORK', '无法连接 DeepSeek，请检查网络后重试。', true)
  } finally {
    active.removeEventListener('abort', stop)
  }
}

export async function testDeepSeek(key: string, model: string, signal: AbortSignal) {
  const result = await request(key, signal)
  signal.throwIfAborted()
  if (!Array.isArray(result?.data)) throw invalidModelList()
  if (!result.data.some((item: { id?: string }) => item?.id === model)) {
    if (result.data.some((item: { id?: string }) => typeof item?.id !== 'string' || !item.id.trim())) throw invalidModelList()
    throw new TranslationError('MODEL', '连接成功，但该账户的模型列表中没有所选模型。')
  }
}

function tokenCount(value: unknown) {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : 0
}

export function deepSeekCompletion(key: string, model: string, onUsage?: (usage: Usage) => void): Completion {
  checkKey(key)
  // Scoped to this paper's client, never persisted or shared across accounts.
  const seen = new Set<string>()
  let limitedUntil = 0
  return async (messages, signal) => {
    let retryAt = 0
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted()
      // A 429 applies to other workers using this client as well.
      let deadline = Math.max(retryAt, limitedUntil)
      while (deadline > Date.now()) {
        const wait = deadline - Date.now()
        try { await delay(wait, undefined, { signal }) }
        finally { signal.throwIfAborted() }
        if (limitedUntil <= deadline) break
        deadline = limitedUntil
      }
      let result
      try {
        result = await request(key, signal, {
          model, messages, stream: false, thinking: { type: 'disabled' },
        })
      } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof TranslationError) || !error.retryable || attempt >= 2 || error.retryAfterMs > 30_000) {
          throw error
        }
        retryAt = Date.now() + Math.ceil(Math.max(error.retryAfterMs, 800 * 2 ** attempt + Math.random() * 400))
        if (error.code === 'DEEPSEEK_429') limitedUntil = Math.max(limitedUntil, retryAt)
        continue
      }
      signal.throwIfAborted()
      if (!Array.isArray(result?.choices) || result.choices.length !== 1) throw invalidResponse()
      const choice = result.choices[0]
      const content = choice?.message?.content
      const incomplete = choice?.finish_reason === 'length' || choice?.finish_reason === 'content_filter'
      if (!choice || (choice.index !== undefined && choice.index !== 0) ||
          (choice.message?.role !== undefined && choice.message.role !== 'assistant') ||
          (!incomplete && (choice.finish_reason !== 'stop' || typeof content !== 'string'))) throw invalidResponse()
      if (typeof result.id === 'string' && result.id.length > 0) {
        if (result.id.length > 256) throw invalidResponse()
        if (seen.has(result.id)) throw new TranslationError('DUPLICATE_RESPONSE', 'DeepSeek 重复返回了同一次请求的结果，请稍后继续。')
        if (seen.size >= 512) seen.delete(seen.values().next().value!)
        seen.add(result.id)
      }
      // A local accounting error must never trigger another paid request.
      onUsage?.({
        promptTokens: tokenCount(result.usage?.prompt_tokens),
        completionTokens: tokenCount(result.usage?.completion_tokens),
      })
      if (choice.finish_reason === 'content_filter') {
        throw new TranslationError('CONTENT_FILTER', 'DeepSeek 已过滤此段内容，已保留原文，未自动重发。')
      }
      return incomplete ? '' : content.trim()
    }
  }
}
