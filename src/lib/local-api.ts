/** 本机 API 仅接受同源访问，防止其他网页触发收费请求或读取本地论文。 */
export function checkLocalRequest(req: Request) {
  const host = req.headers.get('host')?.toLowerCase() || new URL(req.url).host
  const origin = req.headers.get('origin')
  if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host) ||
      (origin && origin !== 'http://' + host && origin !== 'https://' + host) ||
      req.headers.get('sec-fetch-site') === 'cross-site') {
    return Response.json({ error: '请从本机页面发起请求。' }, { status: 403 })
  }
}

// Older tabs can outlive a server upgrade on the same port. Origin and
// Sec-Fetch-Mode alone are also sent by local scripts using Node fetch.
export function isBrowserRequest(req: Request) {
  return req.headers.has('sec-fetch-site') || req.headers.has('sec-ch-ua') ||
    /^Mozilla\/\d/i.test(req.headers.get('user-agent') ?? '')
}

export function requestedSettingsRevision(req: Request) {
  // Empty never matches a saved revision (UUID or "0"). Defer the check
  // until scheduling, so a cache hit can still open without a paid request.
  return req.headers.get('x-arxiv-settings-revision') ?? (isBrowserRequest(req) ? '' : undefined)
}

export async function readBody(req: Request, maxBytes = 8192): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:;|$)/i.test(req.headers.get('content-type') ?? '')) {
    throw new Error('请求应为 JSON 格式。')
  }
  const reader = req.body?.getReader()
  if (!reader) throw new Error('请求内容为空。')
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      throw new Error('请求过长。')
    }
    chunks.push(value)
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (body && typeof body === 'object' && !Array.isArray(body)) return body
  } catch { /* 格式错误不回显原始请求 */ }
  throw new Error('请求格式错误。')
}
