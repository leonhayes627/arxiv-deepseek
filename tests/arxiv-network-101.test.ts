import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { gzipSync } from 'node:zlib'
import undici from 'undici'
import { downloadSource } from '../src/lib/arxiv'
import { parseArxivId, parseRecordId } from '../src/lib/paper-id'

async function workspace(t: TestContext) {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-network-test-'))
  t.after(async () => {
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-network-test-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  return dir
}

const id = '2501.14787'
const source = 'https://arxiv.org/src/' + id + 'v2'
const mirror = 'https://export.arxiv.org/src/' + id + 'v2'
const pdf = 'https://arxiv.org/pdf/' + id + 'v2'

test('PDF 侧栏仅接受单篇编号、规范分类和可选真实日期，不放宽缓存 ID', () => {
  const expected = { id, version: '2' }
  for (const value of ['arXiv:2501.14787v2 [cs.CL] 23 Jan 2025', '2501.14787v2 [cs.CL]',
    'arXiv： 2501.14787v2  [cs.LG]\n  3 FEB 2025。']) {
    assert.deepEqual(parseArxivId(value), expected)
    assert.equal(parseRecordId(value), null)
  }
  assert.deepEqual(parseArxivId('arXiv:hep-th/9901001v3 [hep-th] 29 Feb 2000'), { id: 'hep-th/9901001', version: '3' })
  for (const value of [
    'arXiv:2501.14787v2 [cs.CL] 29 Feb 2025', '2501.14787 [cs.CL] 32 Mar 2025',
    '2501.14787 [cs.CL] 3 Bad 2025', '2501.14787 [cs...LG]', '2501.14787 [12]',
    '2501.14787v0 [cs.CL]', '2501.14787v2 [cs.CL] 2 Feb 2025 2501.14788',
    '2501.14787 2501.14788 [cs.CL]', 'https://example.org/abs/2501.14787 [cs.CL]',
  ]) assert.equal(parseArxivId(value), null, value)
})

test('伪成功的 JSON、XML 和纯文本错误页使用同一版本的备用源站', async t => {
  const root = await workspace(t)
  const good = Buffer.from('\\documentclass{article}\n\\begin{document}We report the results.\\end{document}')
  const errors = [
    Buffer.from('Service Unavailable'), Buffer.from('HTTP/1.1 502 Bad Gateway'),
    Buffer.from('\uFEFF  {"error":"temporary"}'), gzipSync('  <?xml version="1.0"?><Error>Oops</Error>'),
    Buffer.from('<Error><Code>AccessDenied</Code></Error>'),
  ]
  for (const [i, error] of errors.entries()) {
    const calls: string[] = []
    const dest = path.join(root, String(i))
    const result = await downloadSource(id, '2', dest, false, async url => {
      calls.push(url)
      return url === source ? error : good
    })
    assert.equal(result.kind, 'single-tex')
    assert.deepEqual(calls, [source, mirror])
    assert.deepEqual(await fs.readFile(path.join(dest, 'main.tex')), good)
  }
  for (const input of [good, Buffer.from('A non-LaTeX submission.')]) {
    const calls: string[] = []
    const attempt = downloadSource(id, '2', path.join(root, 'plain-' + input.length), false, async url => {
      calls.push(url)
      if (url === pdf) throw new Error('NOT_FOUND')
      return input
    })
    if (input === good) await attempt
    else await assert.rejects(attempt, /编号和版本/)
    assert.deepEqual(calls, input === good ? [source] : [source, pdf])
  }
})

test('下载失败提示仅保留可公开的错误分类，不透传代理和嵌套错误正文', async t => {
  const root = await workspace(t)
  const marker = 'offline-private-canary'
  const nested = Object.assign(new Error(marker), { code: 'ENOTFOUND' })
  await assert.rejects(downloadSource(id, '2', path.join(root, 'failed'), false, async url => {
    if (url === mirror) throw new TypeError('fetch failed', { cause: nested })
    if (url === pdf) throw marker
    throw new Error(marker)
  }), error => error instanceof Error && /域名解析/.test(error.message) && !error.message.includes(marker))
  assert.deepEqual(await fs.readdir(root), [])
})

test('永久 HTTP 错误仅尝试各来源一次，关闭响应流失败或卡住也遵守限流', { timeout: 5000 }, async t => {
  const root = await workspace(t)
  const calls: string[] = []
  // Leave this module's synthetic Retry-After deadline in the past.
  let now = Date.UTC(2001, 0, 1), status = 403, stall = false
  t.mock.method(Date, 'now', () => (now += 3100))
  t.mock.method(undici, 'fetch', async (url: string) => {
    calls.push(url)
    if (status === 403) return new Response(null, { status })
    return new Response(new ReadableStream({
      cancel() {
        if (stall) return new Promise<void>(() => {})
        throw new Error('cancel failed')
      },
    }), { status, headers: { 'Retry-After': '60' } })
  })
  const attempt = () => downloadSource(id, '2', path.join(root, 'failed'))
  await assert.rejects(attempt(), /HTTP 403/)
  assert.deepEqual(calls, [source, mirror, pdf])
  for (status of [429, 503]) {
    now += 65_000
    calls.length = 0
    stall = status === 503
    await assert.rejects(attempt(), /限制下载.*60 秒/)
    await assert.rejects(attempt(), /限制下载/)
    assert.deepEqual(calls, [source])
  }
})
