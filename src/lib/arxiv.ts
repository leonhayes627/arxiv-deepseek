import { bundledTexFiles, DROP_PACKAGES } from './latex/tex-runtime'
import { decodeTex } from './latex/source'
import { extract, list } from 'tar'
import { createHash } from 'node:crypto'
import { paperId, parseArxivId } from './paper-id'
import { literalInput, sourceResolver, texExtension } from './latex/document'
import { activeSource, collectFileInputs } from './latex/inputs'
import { joinSplitMain, splitMainInput } from './latex/split-main'
export { parseArxivId } from './paper-id'
import fs from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { EnvHttpProxyAgent, fetch } from 'undici'
import { copyDir, ensureDir, listFiles, renameWithRetry, rmrf } from './fsx'
import type { PaperMeta } from './types'

const gunzip = promisify(zlib.gunzip)

const UA = 'arxiv-deepseek/1.0 (local paper reader)'
const MAX_DOWNLOAD = 150 * 1024 * 1024
const MAX_UNPACKED = 400 * 1024 * 1024

/** arXiv 官方要求客户端礼貌限速 */
let lastRequest = 0
let retryAfter = 0
class RateLimited extends Error {}
class DownloadError extends Error {
  constructor(message: string, readonly retryable = false) { super(message) }
}
async function politeDelay(signal?: AbortSignal) {
  const minGapMs = 3000
  for (;;) {
    signal?.throwIfAborted()
    const now = Date.now()
    if (retryAfter > now) throw new RateLimited(`arXiv 暂时限制下载，请约 ${Math.ceil((retryAfter - now) / 1000)} 秒后重试。`)
    const wait = lastRequest + minGapMs - now
    if (wait <= 0) break
    await delay(wait, undefined, { signal })
  }
  lastRequest = Date.now()
}

export function retryAfterMs(value: string | null, now = Date.now()) {
  const raw = value?.trim()
  if (!raw) return null
  if (/^\d+$/.test(raw)) return Math.min(86400, Number(raw)) * 1000
  const time = Date.parse(raw)
  return Number.isFinite(time) ? Math.max(0, Math.min(86400000, time - now)) : null
}

let arxivAgent: EnvHttpProxyAgent | undefined

function describeRequestError(error: unknown): string {
  // Proxy errors may contain credentials, URLs or local paths. Only
  // publish our own messages, HTTP status numbers and known error codes.
  if (error instanceof DownloadError || error instanceof MissingTexMain || error instanceof UnusableSource) return error.message
  if (error instanceof Error && /^(?:NOT_FOUND|HTTP [1-5]\d\d)$/.test(error.message)) return error.message
  if (mediaFailure(error)) return '下载的源码包损坏或不完整。'
  for (let i = 0; i < 3 && error && typeof error === 'object'; i++) {
    const { code, cause } = error as { code?: unknown; cause?: unknown }
    if (typeof code === 'string') {
      if (/^(?:EAI_AGAIN|EAI_FAIL|ENOTFOUND)$/.test(code)) return '域名解析失败，请检查网络或代理设置。'
      if (/^(?:ETIMEDOUT|UND_ERR_(?:CONNECT|BODY|HEADERS)_TIMEOUT)$/.test(code)) return '下载超时，请稍后重试。'
      if (/^(?:ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_SOCKET)$/.test(code)) return '下载连接失败或中断，请检查网络或代理设置。'
      if (/^(?:CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|ERR_TLS_CERT_ALTNAME_INVALID)$/.test(code)) return '下载站点证书验证失败，请检查系统时间和网络设置。'
    }
    error = cause
  }
  return '下载失败，请检查网络或代理设置后重试。'
}

async function fetchWithRetry(url: string, tries = 3, idleMs = 90_000, signal?: AbortSignal): Promise<Buffer> {
  let lastErr: unknown
  for (let attempt = 0; attempt < tries; attempt++) {
    await politeDelay(signal)
    signal?.throwIfAborted()
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(new DownloadError(`连续 ${idleMs / 1000} 秒未收到数据`, true)), idleMs)
    try {
      arxivAgent ??= new EnvHttpProxyAgent()
      const res = await fetch(url, {
        dispatcher: arxivAgent,
        headers: { 'User-Agent': UA, Accept: '*/*' },
        signal: signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal,
        redirect: 'follow',
      })
      if (!res.ok) {
        // A stalled or rejected stream cancellation must never hide a
        // Retry-After header or keep the entire paper queue waiting.
        void res.body?.cancel().catch(() => {})
        const retry = retryAfterMs(res.headers.get('retry-after'))
        if (res.status === 429 || (res.status === 503 && retry !== null)) {
          const gap = Math.max(3000, retry ?? 60000)
          retryAfter = Math.max(retryAfter, Date.now() + gap)
          throw new RateLimited(`arXiv 暂时限制下载，请约 ${Math.ceil(gap / 1000)} 秒后重试。`)
        }
        if (res.status === 404) throw new DownloadError('NOT_FOUND')
        throw new DownloadError(`HTTP ${res.status}`, res.status === 408 || res.status === 425 || res.status >= 500)
      }
      if (!res.body) throw new DownloadError('服务器返回空文件', true)
      timer.refresh()
      const chunks: Uint8Array[] = []
      let size = 0
      for await (const chunk of res.body) {
        signal?.throwIfAborted()
        size += chunk.byteLength
        if (size > MAX_DOWNLOAD) throw new DownloadError('文件超过 150 MB，已停止下载。')
        chunks.push(chunk)
        timer.refresh()
      }
      if (!chunks.length) throw new DownloadError('服务器返回空文件', true)
      return Buffer.concat(chunks)
    } catch (e) {
      signal?.throwIfAborted()
      lastErr = ctrl.signal.aborted ? ctrl.signal.reason : e
      if (e instanceof RateLimited || (e instanceof DownloadError && !e.retryable)) break
    } finally {
      clearTimeout(timer)
    }
    if (attempt + 1 < tries) await delay(1500 * (attempt + 1), undefined, { signal })
  }
  throw lastErr instanceof Error ? lastErr : new Error('下载失败')
}

type SourceKind = 'tar' | 'gzip' | 'single-tex' | 'pdf'
class MissingTexMain extends Error {}
class UnusableSource extends Error {}

async function importPdf(buffer: Buffer, destDir: string) {
  if (buffer.length < 64 || !buffer.subarray(-65536).includes('%%EOF')) throw new UnusableSource('原始 PDF 不完整，未开始翻译。')
  const { createPdfSource } = await import('./pdf-source')
  const stats = await createPdfSource(buffer, destDir)
  const pdfSha256 = createHash('sha256').update(buffer).digest('hex')
  await fs.writeFile(path.join(destDir, 'pdf-source.json'), JSON.stringify({ ...stats, pdfSha256 }), { flag: 'wx' })
  return { kind: 'pdf' as const }
}

type RequestFile = (url: string, tries?: number, idleMs?: number) => Promise<Buffer>

async function publishedPdf(fullId: string, request: RequestFile) {
  const pdf = await request('https://arxiv.org/pdf/' + fullId, 2)
  if (pdf.subarray(0, 5).toString('ascii') !== '%PDF-') throw new DownloadError('未取得有效的 PDF。')
  return pdf
}

/** These packages cannot run under the bundled pdfTeX. */
export function incompatibleStyle(file: string) {
  return /^(?:fontspec|unicode-math|mathspec|xltxtra|xeCJK|xunicode|luacode|luatexja|luaotfload)\.sty$/i.test(file)
}

// Alternatives installed by injectChinese or sanitizePreamble.
const compatiblePackages = new Map([
  ['mn2e.cls', 'mnras.cls'], ['revtex4-1.cls', 'revtex4-2.cls'],
  ['slashbox.sty', 'diagbox.sty'], ['citesort.sty', 'cite.sty'],
])

/** Consider only unconditional, literal dependencies. Never select an
 * alternate source for a missing optional package, a local implementation,
 * or a package generated by the paper. */
export function unavailableDependencies(text: string, docClass: string, installed?: ReadonlySet<string>) {
  const begin = /\\begin\s*\{document\}/.exec(text)
  if (!begin || begin.index > 512 * 1024) return
  if (/^ctex(?:art|book|rep|beamer)$/i.test(docClass) && !process.env.ARXIV_TEXMF) return [docClass + '.cls']
  const preamble = text.slice(0, begin.index)
  if (/\\begin\s*\{filecontents\*?\}|\\(?:@namedef|InputIfFileExists|IfFileExists|DeclareOption)\b/.test(preamble)) installed = undefined
  const missing = new Set<string>()
  let braces = 0
  for (const token of preamble.matchAll(/\\(?:[a-zA-Z@]+|.)|[{}]/g)) {
    const name = token[0]
    if (name === '{') { braces++; continue }
    if (name === '}') { if (--braces < 0) return; continue }
    if (braces) continue
    // Unknown conditional branches can provide a working pdfTeX path.
    if (/^\\(?:if|If|unless|else|fi|newif|@if)/.test(name)) break
    const cls = name === '\\documentclass'
    if (!cls && name !== '\\usepackage' && name !== '\\RequirePackage') continue
    const args = preamble.slice(token.index + name.length, token.index + name.length + 1024)
    const group = /^\s*(?:\[[^\]]{0,512}\]\s*)?\{([\w.,\s-]+)\}/.exec(args)
    if (!group) continue
    for (const raw of group[1].split(',')) {
      const pkg = raw.trim()
      if (!/^[\w.-]+$/.test(pkg) || (cls ? pkg !== docClass : DROP_PACKAGES.includes(pkg))) continue
      const file = pkg.toLowerCase() + (cls ? '.cls' : '.sty')
      if (incompatibleStyle(file) || (installed && !installed.has(file) &&
          !installed.has(compatiblePackages.get(file) ?? ''))) missing.add(file)
    }
  }
  if (missing.size) return [...missing]
}

/** A few submissions have a TeX cover whose entire body includes one
 * full-length PDF. Match only an explicit, whole-document include. Never
 * pick a PDF by size or try to resolve an arbitrary path from TeX. */
async function sourceAlternative(dir: string, main: Awaited<ReturnType<typeof findMainTex>>) {
  const raw = decodeTex(await fs.readFile(path.join(dir, main.rel)))
  const text = activeSource(raw)
  const body = text.split(/\\begin\s*\{document\}/, 2)[1]?.split(/\\end\s*\{document\}/, 1)[0]
  const prose = body && !body.includes('\\includepdf') &&
    (/(?:\b[A-Za-z]{2,}\s+){4}[A-Za-z]{2,}\b/.test(body) || /\\(?:input|include|subfile)\b/.test(body))
  const legacyPlates = main.docClass === 'aastex' && /\\plot(?:one|two)\s*\{[^{}\r\n]+\.(?:e?ps)\s*\}/i.test(text)
  const legacyJournal = main.docClass === 'svjour' &&
    /\\includegraphics\*?\s*(?:\[[^\]]{0,512}\]\s*)?\{[^{}\r\n]+\.(?:e?ps)\s*\}/i.test(text)
  if ((legacyPlates || legacyJournal) &&
      !(await listFiles(dir)).some(name => path.posix.basename(name).toLowerCase() === main.docClass + '.cls')) {
    // Old journal classes with PostScript plates may not be available in
    // current distributions. Prefer the published PDF to losing the plates
    // or replacing the class. Keep the class if the authors supplied it.
    // A TeX cover or an image-only submission is not a text fallback.
    return prose ? 'prefer-pdf' : 'published'
  }
  if (!text.includes('\\includepdf')) {
    // activeSource hides filecontents, which can create the very style
    // reported missing. Restrict the catalogue check to papers with prose.
    const indexed = prose && !/\\begin\s*\{filecontents\*?\}/.test(raw) ? await bundledTexFiles() : undefined
    const missing = unavailableDependencies(text, main.docClass, indexed)
    if (missing) {
      const local = new Set((await listFiles(dir)).map(file => path.posix.basename(file).toLowerCase()))
      if (missing.some(file => !local.has(file.toLowerCase()))) return 'prefer-pdf'
    }
    return
  }
  const begin = /\\begin\s*\{document\}/.exec(text)
  if (!begin) return
  const wrapper = /^\s*\\includepdf\s*(?:\[([^\]]{0,512})\]\s*)?\{([^{}]{1,512})\}\s*\\end\s*\{document\}/
    .exec(text.slice(begin.index + begin[0].length))
  if (!wrapper) return
  const options = (wrapper[1] || '').replace(/\s+/g, '')
  if (!/^pages=(?:-|1-|1-last|\{(?:-|1-|1-last)\})$/.test(options)) return 'published'
  const target = wrapper[2].trim().replace(/^(?:\.\/)+/, '')
  if (!/^[\w.() /-]+\.pdf$/i.test(target) || target.split('/').some(part => !part || part === '.' || part === '..')) {
    return 'published'
  }
  const rel = path.posix.join(path.posix.dirname(main.rel), target)
  if (!(await listFiles(dir)).includes(rel)) return 'published'
  const file = path.join(dir, rel)
  if ((await fs.stat(file)).size > MAX_DOWNLOAD) return 'published'
  const pdf = await fs.readFile(file)
  if (!pdf.subarray(0, 5).equals(Buffer.from('%PDF-')) || !pdf.subarray(-65536).includes('%%EOF')) return 'published'
  return pdf
}

/** Recognize an old, unconverted whole-paper PDF. Only the same explicit,
 * complete include accepted on a fresh download may supply the original.
 * Publish beside the cover in a single rename, without replacing its files. */
export async function unpackCachedCover(from: string, main: Awaited<ReturnType<typeof findMainTex>>, target: string) {
  if (path.dirname(from) !== path.dirname(target) || path.basename(target) !== '.pdf-wrapper' ||
      path.basename(from) !== 'src') return false
  const source = decodeTex(await fs.readFile(path.join(from, main.rel)))
  if (!source.includes('\\includepdf')) return false
  const pdf = await sourceAlternative(from, main)
  if (!Buffer.isBuffer(pdf)) return false
  const staging = await fs.mkdtemp(target + '-')
  try {
    await importPdf(pdf, staging)
    await findMainTex(staging)
    await renameWithRetry(staging, target)
    return true
  } finally {
    await rmrf(staging)
  }
}

/** Copy only source data from a cached submission into a fresh directory.
 * The caller can download the published PDF when this returns false. */
export async function copyCachedSource(from: string, to: string, keepSourceText = false) {
  const main = await findMainTex(from)
  const alternative = await sourceAlternative(from, main)
  if (alternative === 'published' || (alternative === 'prefer-pdf' && !keepSourceText)) return false
  if (Buffer.isBuffer(alternative)) {
    await ensureDir(to)
    await importPdf(alternative, to)
  } else await copyDir(from, to)
  return true
}

/** Only replace a missing, empty or incomplete source tree. A concurrent
 * writer must not silently displace a valid source that may already have
 * matching paid segments. Keep the old directory on the same volume. */
export async function installSource(staging: string, destDir: string) {
  const from = path.resolve(staging)
  const to = path.resolve(destDir)
  if (path.dirname(from) !== path.dirname(to) || !from.startsWith(to + '-')) {
    throw new Error('临时源码目录与目标目录不匹配。')
  }
  const current = await fs.lstat(to).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  let previous: string | undefined
  if (current) {
    if (!current.isDirectory() || current.isSymbolicLink()) throw new Error('论文源码路径已被其他文件占用。')
    if ((await fs.readdir(to)).length) {
      try {
        await findMainTex(to)
        throw new Error('已有完整论文源码，已停止覆盖。请刷新任务后重试。')
      } catch (error) {
        if (!(error instanceof MissingTexMain)) throw error
      }
      previous = path.join(await fs.mkdtemp(to + '-incomplete-'), 'source')
      await renameWithRetry(to, previous)
    } else {
      await fs.rmdir(to)
    }
  }
  try {
    await renameWithRetry(from, to)
  } catch (error) {
    if (previous) {
      try { await renameWithRetry(previous, to) }
      catch { throw new Error('源码写入失败，原目录已保留在 ' + path.basename(path.dirname(previous)) + '。') }
    }
    throw error
  }
}

function mediaFailure(error: unknown) {
  if (error instanceof MissingTexMain || error instanceof UnusableSource) return true
  const { code, tarCode } = (error ?? {}) as { code?: string; tarCode?: string }
  return ['Z_BUF_ERROR', 'Z_DATA_ERROR', 'TAR_BAD_ARCHIVE'].includes(code ?? '') || tarCode === 'TAR_BAD_ARCHIVE'
}

/** 优先源码。原页模式只下载对应版本的官方 PDF，绝不把压缩包中的插画当作整篇论文。 */
export async function downloadSource(
  arxivId: string,
  version: string | undefined,
  destDir: string,
  preservePages = false,
  transport?: RequestFile,
  signal?: AbortSignal,
): Promise<{ kind: SourceKind }> {
  signal?.throwIfAborted()
  const request: RequestFile = async (url, tries, idleMs) => {
    signal?.throwIfAborted()
    const file = transport ? await transport(url, tries, idleMs) : await fetchWithRetry(url, tries, idleMs, signal)
    signal?.throwIfAborted()
    return file
  }
  const fullId = paperId(arxivId, version)
  const parsed = parseArxivId(fullId)
  if (!parsed || paperId(parsed.id, parsed.version) !== fullId) throw new Error('arXiv 编号或版本无效。')
  await ensureDir(path.dirname(destDir))

  // Keep the original extraction intact until PDF text extraction succeeds.
  // This runs only for a fresh download, before segmentation or billing. Errors
  // installing the selected source must still surface to the caller.
  const preferPdf = async () => {
    const { resolveBin } = await import('./latex/compile')
    if (!resolveBin('pdftotext')) return
    const pdf = await publishedPdf(fullId, request).catch(() => undefined)
    signal?.throwIfAborted()
    if (!pdf) return
    const staging = await fs.mkdtemp(destDir + '-published-')
    try {
      try {
        await importPdf(pdf, staging)
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code) throw error
        return
      }
      await installSource(staging, destDir)
      return { kind: 'pdf' as const }
    } finally {
      await rmrf(staging)
    }
  }

  const stage = async (buffer: Buffer): Promise<{ kind: SourceKind }> => {
    const staging = await fs.mkdtemp(destDir + '-extract-')
    try {
      const result = await unpackSource(buffer, staging)
      signal?.throwIfAborted()
      const main = await findMainTex(staging)
      if (result.kind !== 'pdf') {
        const alternative = await sourceAlternative(staging, main)
        if (alternative === 'published') throw new MissingTexMain('原稿需要使用 arXiv 的原版 PDF')
        if (alternative === 'prefer-pdf') {
          const preferred = await preferPdf()
          if (preferred) return preferred
        } else if (alternative) return await stage(alternative)
      }
      await installSource(staging, destDir)
      return result
    } finally {
      await rmrf(staging)
    }
  }

  const failures: string[] = []
  if (!preservePages) {
    for (const host of ['arxiv.org', 'export.arxiv.org']) {
      let file: Buffer
      try {
        file = await request(`https://${host}/src/${fullId}`)
      } catch (error) {
        if (error instanceof RateLimited) throw error
        signal?.throwIfAborted()
        const detail = describeRequestError(error)
        failures.push(host + '（' + (detail === 'NOT_FOUND' ? 'HTTP 404' : detail) + '）')
        if (detail.includes('150 MB')) break
        continue
      }
      try {
        return await stage(file)
      } catch (error) {
        // Do not turn disk failures, unsafe archive paths or extraction
        // limits into a second job. Only retry invalid or absent media.
        signal?.throwIfAborted()
        if (!mediaFailure(error)) throw error
        failures.push(host + '（' + describeRequestError(error) + '）')
        if (error instanceof MissingTexMain) break
      }
    }
  }

  let pdf: Buffer
  try {
    pdf = await publishedPdf(fullId, request)
  } catch (error) {
    if (error instanceof RateLimited) throw error
    signal?.throwIfAborted()
    const detail = error instanceof Error && error.message === 'NOT_FOUND'
      ? '请检查编号和版本。' : describeRequestError(error)
    const source = failures.length ? '未取得可用源码。' + failures.join('，') + '。' : ''
    throw new Error(source + '无法读取 arXiv 的 PDF。' + detail)
  }
  return stage(pdf)
}

// arXiv can hold both plot.pdf and Plot.pdf. A case-insensitive file
// system silently replaces the former, so the PDF can pass all geometry
// checks while showing the wrong figure or repeating a whole chapter.
// Check the archive before writing. Hash only potential collisions so
// redundant copies of an identical resource need no PDF fallback.
async function checkArchiveNames(raw: Buffer, dest: string) {
  const paths = new Map<string, string>()
  const aliases = new Set<string>()
  const normalized = (s: string) => process.platform === 'darwin' ? s.normalize('NFC') : s
  const key = (s: string) => normalized(path.posix.normalize(s)).toUpperCase()
  let count = 0
  await list({
    input: raw, strict: true,
    onEntry(entry) {
      if (++count > 15_000) throw new Error('源码包内文件过多。')
      const name = entry.path
      if (!['File', 'OldFile', 'Directory'].includes(entry.type)) return
      checkArchivePath(name)
      if (entry.type === 'Directory') return
      const k = key(name)
      const previous = paths.get(k)
      const current = path.posix.normalize(name)
      if (previous !== undefined && previous !== current) aliases.add(k)
      paths.set(k, current)
    },
  })
  if (!aliases.size) return

  // Test this actual target volume (also supports case-sensitive NTFS).
  // Never use a source-controlled name for the probe.
  const probe = await fs.mkdtemp(path.join(dest, '.arxiv-case-'))
  try {
    const other = path.join(dest, path.basename(probe).replace('case', 'CASE'))
    try { await fs.stat(other) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
  } finally {
    await fs.rmdir(probe)
  }

  const digests = new Map<string, string>()
  await list({
    input: raw, strict: true,
    async onEntry(entry) {
      if (entry.type !== 'File' && entry.type !== 'OldFile') return
      const k = key(entry.path)
      if (!aliases.has(k)) return
      const hash = createHash('sha256')
      await entry.body.pipeTo(new WritableStream<Uint8Array>({ write(chunk) { hash.update(chunk) } }))
      const value = hash.digest('hex')
      if (digests.has(k) && digests.get(k) !== value) {
        throw new MissingTexMain('源码中有内容不同的同名文件，当前磁盘不区分大小写，已停止解包以免覆盖。')
      }
      digests.set(k, value)
    },
  })
}

function checkArchivePath(name: string) {
  if (/^[\\/]|[:\\\0]/.test(name) || name.split('/').includes('..')) {
    throw new Error('源码包包含不安全的文件路径。')
  }
}

export async function unpackSource(buf: Buffer, destDir: string) {
  const gzip = buf[0] === 0x1f && buf[1] === 0x8b
  const raw = gzip ? await gunzip(buf, { maxOutputLength: MAX_UNPACKED }) : buf
  const header = raw.subarray(0, 512).toString('utf8').trimStart()
  if (/^%PDF-/.test(header)) return importPdf(raw, destDir)

  const isTar = raw.length >= 512 && (raw.subarray(257, 262).toString('latin1') === 'ustar' ||
    (raw[0] !== 0 && raw.subarray(0, 100).includes(0) && /^[0-7 ]+\0? ?$/.test(raw.subarray(148, 156).toString('latin1'))))
  if (!isTar) {
    // A proxy can return a status page with HTTP 200. Treat only obvious
    // error pages as bad media. Ordinary non-LaTeX submissions still use
    // the published PDF without a redundant download from the source mirror.
    const markup = /^<(?:!doctype|html|head|body|\?xml|error(?:response)?|feed)\b/i
    const json = /^(?:\[\s*)?\{\s*"[^"\r\n]{1,80}"\s*:/
    const failure = /^(?:(?:HTTP\/\d(?:\.\d)?\s+)?[45]\d\d[\s:-]+)?(?:service (?:temporarily )?unavailable|bad gateway|gateway time-?out|internal server error|access denied|forbidden|not found|proxy error|upstream connect error)\b/i
    let first = header
    if (raw.includes(0)) {
      // A single file (including a gzip member) may have the same UTF-16
      // encoding as a TeX file in a tarball. Keep the source bytes intact.
      const bom = raw.length >= 4 && raw.length <= 8_000_000 && raw.length % 2 === 0 ? raw.readUInt16BE() : 0
      const text = bom === 0xfeff || bom === 0xfffe ? decodeTex(raw) : ''
      if (!text.startsWith('\ufeff') || text.includes('\0') || !/\\documentclass\b/.test(activeSource(text))) {
        throw new UnusableSource('不支持的源码包格式。')
      }
      first = text.trimStart().slice(0, 512)
    }
    if (!raw.length || markup.test(first) || json.test(first) || failure.test(first)) {
      throw new UnusableSource('arXiv 没有返回有效的源码，请稍后重试。')
    }
    await fs.writeFile(path.join(destDir, 'main.tex'), raw, { flag: 'wx' })
    return { kind: gzip ? 'gzip' as const : 'single-tex' as const }
  }

  await checkArchiveNames(raw, destDir)
  let count = 0
  await extract({
    input: raw, cwd: destDir, strict: true, maxDepth: 32, preserveOwner: false,
    filter(name, entry) {
      if (++count > 15_000) throw new Error('源码包内文件过多。')
      if (!['File', 'OldFile', 'Directory'].includes(entry.type)) return false
      checkArchivePath(name)
      return true
    },
  })
  return { kind: 'tar' as const }
}

/** arXiv can mark the entry file explicitly. Match only names already
 * discovered in the source tree. A manifest is never a path to open. */
async function readSubmissionOrder(dir: string, files: string[]) {
  const order = new Map<string, number>()
  const ignored = new Set<string>()
  const manifest = files.find(name => /^00readme\.json$/i.test(name))
  if (manifest) {
    const file = path.join(dir, manifest)
    try {
      if ((await fs.stat(file)).size <= 1024 * 1024) {
        const metadata = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
        if (Array.isArray(metadata?.sources)) for (const item of metadata.sources) {
          if (typeof item?.filename !== 'string') continue
          const name = item.filename.replace(/^(?:\.\/)+/, '')
          if (item.usage === 'toplevel' && !order.has(name)) order.set(name, order.size)
          if (item.usage === 'ignore') ignored.add(name)
        }
      }
    } catch { /* Malformed or stale optional metadata: fall back to the TeX files. */ }
  }
  return { order, ignored }
}

/** A source tree with only figure fragments can survive a failed import.
 * Never mistake a permission or other I/O failure for missing source. */
export async function findCachedMain(dir: string) {
  try {
    return await findMainTex(dir)
  } catch (error) {
    if (error instanceof MissingTexMain || (error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new Error('本地源码目录暂时无法读取，请关闭占用文件的程序后重试。')
  }
}

/** Prefer the declared article over standalone figures, rebuttals and
 * supplements. A short root file often delegates the whole text to inputs. */
export async function findMainTex(dir: string): Promise<{ rel: string; docClass: string }> {
  const all = await listFiles(dir)
  const files = all.filter(shouldTranslateFile)
  const knownFiles = new Map(files.map(rel => [rel, '']))
  const resolve = sourceResolver(knownFiles)
  const { order, ignored } = await readSubmissionOrder(dir, all)
  const included = new Set<string>()
  const candidates: Array<{ rel: string; docClass: string; size: number; score: number }> = []

  for (const rel of files) {
    const abs = path.join(dir, rel)
    const st = await fs.stat(abs)
    if (st.size > 8_000_000) continue
    const source = decodeTex(await fs.readFile(abs))
    let root = source
    if (source.includes('\\input')) {
      const ref = splitMainInput(rel, source)
      if (ref && knownFiles.has(ref.part)) {
        // Use the already enumerated entry, never a path supplied directly
        // by the document. A manuscript may share a class-only preamble.
        const child = path.join(dir, ref.part)
        if ((await fs.stat(child)).size <= 8_000_000) {
          const part = decodeTex(await fs.readFile(child))
          root = joinSplitMain(rel, source, () => part)
        }
      }
    }
    if (!root.includes('\\documentclass')) continue
    const text = activeSource(root).split(/\\end\s*\{document\}/, 1)[0]
    const m = /(?<!\\)\\documentclass\s*(?:\[[^\]]*\])?\s*\{([^{}]+)\}/.exec(text)
    if (!m) continue
    const docClass = m[1].trim()
    const file = path.posix.basename(rel)
    let score = /\\begin\s*\{document\}/.test(text) ? 100 : 0
    if (!rel.includes('/')) score += 10
    if (/^(?:main|paper|manuscript|arxiv|article)$/i.test(file.replace(texExtension, ''))) score += 15
    const stem = file.replace(texExtension, '')
    const hasAbstract = /\\(?:abstract\b|begin\s*\{abstract\})/.test(text)
    if (/(?:^|[-_.])(?:sup|supp(?:l|lement(?:ary|al)?)?|appendi(?:x|ces)|rebuttal|response)(?:$|[-_.\d])/i.test(stem)) score -= 60
    // Authors often keep the conference's original "template" filename.
    // A genuine abstract in that file is stronger evidence than its name.
    if (/(?:^|[-_.])(?:example|sample|template)(?:$|[-_.\d])/i.test(stem)) score -= hasAbstract ? 15 : 50
    if (/\\title\s*(?:\[[^\]]*\]\s*)?\{\s*(?:\\(?:textbf|bfseries|Large|LARGE|large|bf|itshape)(?:\s*\{)?\s*){0,3}(?:supplement(?:ary|al)?\s+(?:materials?|information|appendix|file|document)|supporting\s+(?:information|materials?)|(?:online\s+)?appendi(?:x|ces)\s+(?:to|for))\b/i.test(text)) score -= 90
    if (/^(?:standalone|subfiles)$/i.test(docClass)) score -= 90
    if (/\\(?:maketitle|title)\b/.test(text)) score += 8
    if (hasAbstract) score += 15
    if (ignored.has(rel)) score -= 500
    const dependencies = new Set<string>()
    for (const event of collectFileInputs(source)) {
      const ref = literalInput(source, event)
      if (ref.dynamic) continue
      const name = path.posix.join(ref.directory ?? '', ref.target)
      const target = resolve(name, [path.posix.dirname(rel)])?.file
      if (target && target !== rel) {
        included.add(target)
        dependencies.add(target)
      }
    }
    score += Math.min(dependencies.size, 4) * 3
    candidates.push({ rel, docClass, size: st.size, score })
  }

  if (!candidates.length) throw new MissingTexMain('源码包里找不到 \\documentclass，可能不是 LaTeX 论文')

  for (const item of candidates) if (included.has(item.rel)) item.score -= 120
  const rank = (rel: string) => order.get(rel) ?? order.size
  candidates.sort((a, b) => rank(a.rel) - rank(b.rel) || b.score - a.score || b.size - a.size)
  return { rel: candidates[0].rel, docClass: candidates[0].docClass }
}

function xmlText(raw: string) {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
  return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>|&(amp|lt|gt|quot|apos|#x[a-fA-F0-9]+|#\d+);/g,
    (whole, cdata: string | undefined, key: string) => {
      if (cdata !== undefined) return cdata
      if (key[0] !== '#') return named[key]
      const point = key[1] === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1))
      if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff) || (point < 32 && ![9, 10, 13].includes(point))) return whole
      return String.fromCodePoint(point)
    }).replace(/\s+/g, ' ').trim()
}

/** An Atom error also contains an entry and title. Only use metadata for
 * the selected article and version, never a proxy page or error response. */
export function parseMetadata(xml: string, arxivId: string): Partial<PaperMeta> {
  const expected = parseArxivId(arxivId)
  if (!expected || xml.length > 2_000_000) return {}
  for (const [, entry] of xml.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/g)) {
    const pick = (tag: string) => {
      const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(entry)
      return match ? xmlText(match[1]) : undefined
    }
    const actual = parseArxivId(pick('id') ?? '')
    if (!actual || actual.id !== expected.id || (expected.version && actual.version !== expected.version)) continue
    const authors = [...entry.matchAll(/<author(?:\s[^>]*)?>([\s\S]*?)<\/author>/g)]
      .map(([, author]) => xmlText(/<name(?:\s[^>]*)?>([\s\S]*?)<\/name>/.exec(author)?.[1] ?? '')).filter(Boolean)
    const category = /<arxiv:primary_category\b[^>]*\bterm\s*=\s*["']([^"']+)["']/.exec(entry)?.[1]
    return {
      title: pick('title'), abstract: pick('summary'), authors,
      primaryClass: category, publishedAt: pick('published'),
    }
  }
  return {}
}

/** 从 arXiv API 取元数据（标题/作者/摘要），失败不影响主流程 */
export async function fetchMetadata(arxivId: string, signal?: AbortSignal): Promise<Partial<PaperMeta>> {
  try {
    const buf = await fetchWithRetry(
      `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxivId)}`, 1, 12_000, signal,
    )
    return parseMetadata(buf.toString('utf8'), arxivId)
  } catch {
    signal?.throwIfAborted()
    return {}
  }
}

/** 解析 worker 侧需要翻译哪些 tex 文件（主文件 + 它引用到的） */
export function shouldTranslateFile(rel: string): boolean {
  if (!texExtension.test(rel)) return false
  if (/^(?:\.\.|__|[\\/])|[:\\\0]|(?:^|\/)\.\.(?:\/|$)/.test(rel)) return false
  return true
}
