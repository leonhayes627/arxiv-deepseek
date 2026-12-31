import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import { privateRoot } from './tex-runtime'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspectLog } from './layout-log'
import { alternateJobName, texExtension } from './document'
import { visibleSource } from './lex'
import { measureDisplays } from './math-layout'
import { applyLayoutPlan, measureColumns, measureHeights, type HeightPlan } from './responsive'
import { writeFileAtomic } from '../fsx'
import type { CompileError, CompileResult } from '../types'

/** The only typesetter. A stock pdflatex binary does not implement the
 * CJK node and font handling required by our generated documents. */
export const ENGINE = 'hjfy-pdflatex' as const
export type TexEngine = typeof ENGINE

function systemTool(name: string) {
  const exe = process.platform === 'win32' ? name + '.exe' : name
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir))
  return dirs.map(dir => path.join(dir, exe)).find(p => existsSync(p)) ?? ''
}

export function resolveBin(name: string): string {
  const exe = process.platform === 'win32' ? name + '.exe' : name
  if (name === ENGINE || name === 'bibtex') {
    const root = privateRoot()
    if (root) return path.join(root, 'bin', 'windows', exe)
    if (process.env.HJFY_BIN) {
      const bin = path.resolve(process.env.HJFY_BIN, exe)
      if (name === ENGINE || existsSync(bin)) return bin
    }
    return systemTool(name)
  }
  // Poppler utilities only read or render an existing PDF. Never select
  // any other TeX executable from MiKTeX or the system PATH.
  if (!['pdftoppm', 'pdfinfo', 'pdftotext'].includes(name)) return ''
  const bundled = privateRoot()
  if (bundled) {
    const tool = path.join(bundled, 'bin', 'windows', exe)
    if (existsSync(tool)) return tool
  }
  const roots = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles]
  const dirs = roots.filter((r): r is string => !!r).map(r => path.join(r, 'MiKTeX', 'miktex', 'bin', 'x64'))
  if (process.env.MIKTEX_BIN) dirs.unshift(process.env.MIKTEX_BIN)
  if (process.env.POPPLER_BIN) dirs.unshift(process.env.POPPLER_BIN)
  return dirs.map(dir => path.resolve(dir, exe)).find(p => existsSync(p)) ?? systemTool(name)
}

export function installedEngines(): TexEngine[] {
  const root = privateRoot()
  if (root && !['texmf.cnf', 'texmf-dist/web2c/texmf.cnf', 'texmf-var/web2c/pdftex/pdflatex.fmt'].every(
    file => existsSync(path.join(root, file)))) return []
  return existsSync(resolveBin(ENGINE)) ? [ENGINE] : []
}

export function compilerEnv(bin: string, location = privateRoot()) {
  const env: NodeJS.ProcessEnv = { NODE_ENV: process.env.NODE_ENV }
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(?:APPDATA|LOCALAPPDATA|PROGRAMDATA|USERPROFILE|HOME|USERNAME|TEMP|TMP|TMPDIR|LANG|LC_\w+|SystemRoot|SystemDrive|ComSpec|Windir|PATHEXT|ProgramFiles(?:\(x86\))?|CommonProgramFiles|OS|PROCESSOR_ARCHITECTURE)$/i.test(name)) {
      env[name] = value
    }
  }
  const typesetting = /^(?:hjfy-pdflatex|bibtex)(?:\.exe)?$/i.test(path.basename(bin))
  const root = typesetting && location
  const dirs = root ? [path.dirname(bin), path.resolve(process.env.SystemRoot ?? 'C:\\Windows', 'System32')] :
    [path.dirname(bin), ...(process.env.PATH ?? '').split(path.delimiter).filter(p => path.isAbsolute(p))]
  env.PATH = dirs.join(path.delimiter)
  if (!typesetting) return env
  Object.assign(env, {
    openin_any: 'p', openout_any: 'p', shell_escape: 'f', parse_first_line: 'f',
    MKTEXPK: '0', MKTEXMF: '0', MKTEXTFM: '0', MKTEXFMT: '0', MKTEXTEX: '0',
    max_print_line: '900', error_line: '210', half_error_line: '119', NoDefaultCurrentDirectoryInExePath: '1',
  })
  if (root) {
    // Pin Kpathsea to the read-only runtime. Neither the current paper
    // nor an unrelated TeX installation may supply a format or config.
    const dir = root.replaceAll('\\', '/')
    env.TEXMFROOT = dir
    env.TEXMFCNF = dir + ';' + dir + '/texmf-dist/web2c'
    env.TEXFORMATS = dir + '/texmf-var/web2c/pdftex'
    env.HJFY_NO_AUTO_FMT = '1'
    if (path.basename(bin).toLowerCase() === ENGINE + '.exe') Object.assign(env, fontEnvironment(dir))
  }
  const local = process.env.ARXIV_TEXMF
  if (local && path.isAbsolute(local) && !/[;{}\r\n]/.test(local)) env.TEXMFHOME = local.replaceAll('\\', '/')
  return env
}

interface RunOpts {
  cwd: string
  timeoutMs: number
  draft?: boolean
  jobName?: string
  location?: string
  signal?: AbortSignal
}

interface RunResult {
  code: number | null
  timedOut: boolean
  stdout: string
}

/** 杀进程树：Windows 上 child.kill() 只杀父进程，pdfLaTeX 派生的子进程会残留占住 .aux 句柄 */
function killTree(pid: number) {
  return new Promise<void>((resolve) => {
    if (process.platform !== 'win32') {
      try { process.kill(-pid, 'SIGKILL') } catch { /* 已退出 */ }
      resolve()
      return
    }
    const p = spawn(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
    p.on('exit', () => resolve())
    p.on('error', () => resolve())
  })
}

function runProcess(bin: string, args: string[], opts: RunOpts): Promise<RunResult> {
  opts.signal?.throwIfAborted()
  return new Promise((resolve) => {
    let settled = false
    let stdout = ''
    let timedOut = false

    if (!bin) {
      resolve({ code: -1, timedOut, stdout: '[spawn error] 未找到排版组件。请重新解压窗口版或检查 HJFY_BIN。' })
      return
    }
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      windowsHide: true,
      env: compilerEnv(bin, opts.location),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })

    // A cancelled preflight must release the compiler before its workspace
    // can be retired. Keep the normal timeout as a backstop for kill failures.
    const abort = () => { if (!settled && child.pid && child.exitCode === null) void killTree(child.pid) }
    opts.signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(async () => {
      timedOut = true
      if (child.pid && child.exitCode === null) await killTree(child.pid)
      if (!settled) {
        settled = true
        opts.signal?.removeEventListener('abort', abort)
        resolve({ code: null, timedOut, stdout: output() })
      }
    }, opts.timeoutMs)

    // Driver diagnostics can arrive after megabytes of TeX warnings.
    // Keep both ends, with a newline so discarded text cannot join tokens.
    let tail = ''
    const output = () => tail ? stdout + '\n…\n' + tail : stdout
    const collect = (chunk: Buffer) => {
      if (stdout.length < 1_000_000) stdout += chunk.toString()
      else {
        tail += chunk.toString()
        if (tail.length > 256_000) tail = tail.slice(-128_000)
      }
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)

    child.on('error', (err) => {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', abort)
      if (!settled) {
        settled = true
        resolve({ code: -1, timedOut: false, stdout: `${stdout}\n[spawn error] ${err.message}` })
      }
    })

    child.on('close', (code) => {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', abort)
      if (!settled) {
        settled = true
        resolve({ code, timedOut, stdout: output() })
      }
    })
  })
}

/** MinGW kpathsea reads configuration paths through the Windows ANSI
 * environment. A relative ASCII path works even with 8.3 names disabled.
 * Keep temporary directory junctions outside the document, remove only
 * the junction itself, never traverse the packaged tree. */
export async function toolRoot<T>(cwd: string, use: (location?: string) => Promise<T>) {
  const root = privateRoot()
  if (!root || process.platform !== 'win32' || !/[^\x20-\x7e]|[;{},$]/.test(root)) return use(root)
  const relative = path.relative(cwd, root)
  if (relative && !/[^\x20-\x7e]|[;{},$]/.test(relative) && !path.isAbsolute(relative)) return use(relative)
  const side = await fs.mkdtemp(path.join(path.dirname(cwd), 'arxiv-tools-'))
  const alias = path.join(side, 'tex')
  try {
    await fs.symlink(root, alias, 'junction')
    try { return await use(path.relative(cwd, alias)) }
    finally { await fs.rmdir(alias) }
  } finally { await fs.rmdir(side) }
}

// The Windows binary also accepts TeX arguments directly. Use its documented
// environment interface so paths with spaces do not become TeX options.
function fontEnvironment(dir: string) {
  const win = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Fonts')
  if (existsSync(path.join(win, 'simsun.ttc')) &&
      (existsSync(path.join(win, 'simhei.ttf')) || existsSync(path.join(win, 'msyh.ttc')))) return {}
  const regular = dir + '/cjk/NotoSerifCJKsc-Regular.otf'
  const bold = dir + '/cjk/NotoSansCJKsc-Bold.otf'
  return {
    HJFY_CJK_SERIF: regular, HJFY_CJK_SERIF_BOLD: bold, HJFY_CJK_SANS: regular,
    HJFY_CJK_SANS_BOLD: bold, HJFY_CJK_MONO: regular,
  }
}

export async function runLatex(engine: TexEngine, cwd: string, mainFile: string, opts: Partial<RunOpts> = {}) {
  if (engine !== ENGINE) throw new Error('只支持 hjfy-pdflatex。')
  return toolRoot(cwd, location => {
    const args = ['-progname=pdflatex', '-fmt=pdflatex', '-interaction=nonstopmode',
      '-halt-on-error', '-file-line-error', '-no-shell-escape', '-no-parse-first-line']
    if (opts.draft) args.push('-draftmode')
    if (opts.jobName && /^arxivzh[1-9]\d*$/.test(opts.jobName)) args.push('-jobname=' + opts.jobName)
    args.push('./' + mainFile)
    return runProcess(resolveBin(ENGINE), args, { cwd, location, signal: opts.signal, timeoutMs: opts.timeoutMs ?? 240_000 })
  })
}

export async function runBibtex(cwd: string, baseName: string) {
  if (!baseName || /^[-]/.test(baseName) || /[\\/:*?"<>|\r\n%]/.test(baseName)) throw new Error('参考文献文件名无效。')
  return toolRoot(cwd, location => runProcess(resolveBin('bibtex'), [baseName], { cwd, location, timeoutMs: 60_000 }))
}

function bibtexWarning(run: RunResult) {
  if (run.timedOut) return '参考文献整理超时。已保留正文，请核对书目和引用编号，可免费重新编译。'
  if (run.code === 0) return
  // Do not echo absolute paths or raw BibTeX console output to the reader.
  const file = /I couldn't open (?:style|database) file ([a-z0-9][\w.+-]{0,95}\.(?:bst|bib))\s*$/im.exec(run.stdout)?.[1]
  const reason = file ? '参考文献缺少或无法读取 ' + file : '参考文献整理未完成'
  return reason + '。已保留正文，请核对书目和引用编号，补齐文件后可免费重新编译。'
}

/** Detect the bibliography the compiler actually requested. A chapter may
 * contain the only \bibliography command, and a separate supplement may
 * ship its own unrelated .bbl. Never replace the author's main .bbl. */
export async function needsBibtex(cwd: string, base: string, root = cwd) {
  if (!base || path.basename(base) !== base || existsSync(path.join(cwd, base + '.bbl'))) return false
  const local = (name: string) => {
    if (!name || path.isAbsolute(name) || /[:\\\0]/.test(name)) return false
    const rel = path.relative(root, path.resolve(cwd, name))
    return !!rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
  }
  // \include creates additional .aux files. Confine traversal to this
  // source tree and bound both cycles and oversized generated output.
  const pending = [base + '.aux']
  const seen = new Set<string>()
  let bytes = 0, style = false, data = false
  while (pending.length) {
    const name = pending.pop()!
    if (!local(name) || !/\.aux$/i.test(name)) return false
    const file = path.resolve(cwd, name)
    if (seen.has(file)) continue
    seen.add(file)
    if (seen.size > 512) return false
    const stat = await fs.lstat(file).catch(() => undefined)
    if (!stat) continue
    bytes += stat.size
    if (!stat.isFile() || bytes > 32 * 1024 * 1024) return false
    const aux = await fs.readFile(file, 'utf8').catch(() => '')
    for (const m of aux.matchAll(/^\\(@input|bibstyle|bibdata)\s*\{([^{}\r\n]+)\}/gm)) {
      const value = m[2].trim()
      if (m[1] === '@input') pending.push(value)
      else if (!value.split(',').every(v => local(v.trim()))) return false
      else if (m[1] === 'bibstyle') style = true
      else data = true
    }
  }
  return style && data
}

/** Older bibliography styles typeset a raw "URL https://…" as one
 * italic word. Add discretionary breaks only for a path actually named
 * in an overflow diagnostic, never in \url, \href or a citation key. */
export function fitBibliographyPaths(bbl: string, log: string) {
  // Numeric journal locators can make a line overflow even when the
  // author's URL fits. Add a break immediately after the volume separator
  // only if this precise locator appeared in an overflowing paragraph.
  const locators = new Set<string>()
  for (const m of log.matchAll(/Overfull \\hbox \([\d.]+pt too wide\) in paragraph[^\r\n]*\r?\n([^\r\n]+)/g)) {
    for (const hit of m[1].matchAll(/\b(\d{1,5}:\d{1,7})--/g)) {
      if (locators.size < 100) locators.add(hit[1])
    }
  }
  if (locators.size) {
    const visible = visibleSource(bbl)
    bbl = bbl.replace(/(, *|\\newblock +)(\d{1,5}:\d{1,7})(?=--\d)/g,
      (raw, prefix, value: string, offset) => locators.has(value) && visible.startsWith(raw, offset)
        ? prefix + value.replace(':', ':\\allowbreak{}') : raw)
  }
  const paths = new Set<string>()
  for (const m of log.matchAll(/Overfull \\hbox \([\d.]+pt too wide\) in paragraph[^\r\n]*\r?\n([^\r\n]+)/g)) {
    for (const part of m[1].match(/[A-Za-z0-9./~-]{26,}/g) ?? []) {
      if (part.includes('/') && paths.size < 100) paths.add(part)
    }
  }
  if (!paths.size) return bbl
  const visible = visibleSource(bbl)
  return bbl.replace(/\\(?:emph|textit)\s*\{\s*URL\s+https?:\/\/[^{}\\%]{20,1500}\}/g, (raw, index) => {
    if (!visible.startsWith(raw, index)) return raw
    return raw.replace(/[A-Za-z0-9./~-]{26,}/g, (word: string) =>
      [...paths].some(part => word.includes(part)) ? word.replace(/([A-Za-z0-9~-])\/(?=[A-Za-z0-9~])/g, '$1/\\allowbreak{}') : word)
  })
}

// xdvipdfmx fails after TeX has finished writing its own .log. A missing
// physical font is not a missing glyph in an individual translated sentence.
// Only show a plain font identifier, never a path printed by the driver.
function outputFailure(log: string): CompileError | undefined {
  if (/^(?:(?:x?dvipdfmx|(?:xe|lua|pdf)?latex)(?::fatal)?:[ \t]*)?(?:Error:[ \t]*)?(?:No space left on device|The disk is full|There is not enough space on the disk|磁盘空间不足)[.。 \t]*$/im.test(log)) {
    return { kind: 'disk-full', message: '磁盘空间不足，请为论文库和临时文件腾出空间后重试。' }
  }
  // pdfTeX normally embeds fonts only on the final, non-draft pass.
  // A missing font cannot be repaired by rolling back translated text.
  const native = /^(?:[^\r\n]{1,300}:\d+: |!\s*)?pdfTeX error(?: \([^)\r\n]{1,50}\))?:[^\r\n]{0,180}?\bFont ([A-Za-z][\w.-]{0,63})(?: at \d+(?:\.\d+)?)? not found\b/im.exec(log)
  if (native) return { kind: 'font-map', message: '无法嵌入字体 ' + native[1] + '。请补齐字体和映射文件后免费重新编译，已有译文仍可阅读。' }
  const fatal = /^x?dvipdfmx:fatal:[ \t]*Cannot proceed without \.vf or "physical" font for PDF output\b/im.exec(log)
  if (!fatal || !/^No output PDF file written\./im.test(log.slice(fatal.index))) return
  const context = log.slice(Math.max(0, fatal.index - 4096), fatal.index)
  const font = [...context.matchAll(/(?:Trying to make PK font ([A-Za-z][\w-]{0,63}) at \d+ DPI|Could not locate a virtual\/physical font for TFM ["']([A-Za-z][\w-]{0,63})["'])/gi)].at(-1)
  const name = font?.[1] || font?.[2]
  return { kind: 'font-map', message: '无法嵌入字体' + (name ? ' ' + name : '') + '。请在 TeX 发行版中补齐字体包并刷新字体映射后重试。' }
}

/** 解析 TeX 日志：-file-line-error 会把错误写成 `file.tex:123: message` */
export function parseLog(log: string): CompileError[] {
  const failure = outputFailure(log)
  if (failure) return [failure]
  // TeX may wrap a long Windows path between the file suffix and
  // line number, or even between two of its digits. Join only the numeric
  // portion of an unambiguous file:line: diagnostic.
  log = log.replace(/(\.(?:tex|sty|cls|def|clo|cfg|bbl|aux|ltx|latex):\d{0,8})\r?\n(?=\d{1,8}:\s*\S)/gi, '$1')
  const errors: CompileError[] = []
  const seen = new Set<string>()

  const push = (e: CompileError) => {
    const key = `${e.file ?? ''}:${e.line ?? ''}:${e.message.slice(0, 60)}`
    if (seen.has(key)) return
    seen.add(key)
    errors.push(e)
  }

  // file:line: message
  // 注意要兼容 Windows 绝对路径（C:\...\axessibility.sty:349:），
  // 早期用的 [^\s:]+ 会被盘符的冒号截断，导致大量报错解析不出来。
  const styled =
    /^(.+?\.(?:tex|sty|cls|def|clo|cfg|bbl|aux|ltx|latex)):(\d+):\s*(.+)$/gim
  let m: RegExpExecArray | null
  while ((m = styled.exec(log))) {
    push({ file: m[1].trim(), line: Number(m[2]), message: m[3].trim(), kind: classify(m[3]) })
  }

  // ! LaTeX Error: ...  + 紧邻的 l.123
  const bang = /^!\s*(.+)$/gm
  while ((m = bang.exec(log))) {
    const tail = log.slice(m.index, m.index + 600)
    const ln = /\nl\.(\d+)/.exec(tail)
    push({
      line: ln ? Number(ln[1]) : undefined,
      message: m[1].trim(),
      kind: classify(m[1]),
    })
  }

  // Some paths wrap earlier, leaving the diagnostic without a parseable
  // file name. Keep the actionable package error instead of an exit code.
  if (!errors.some(e => e.kind === 'missing-package')) {
    const detail = /(?:^|:\s*)((?:Package babel Error: Unknown option ['‘`][A-Za-z-]{1,48}['’]\.|LaTeX Error: File [`'‘][^'’\r\n]{1,140}\.(?:sty|cls|bst)['’] not found\.))/im.exec(log)
    if (detail) push({ kind: classify(detail[1]), message: detail[1] })
  }

  // TeX can print the actionable error in a "!" line before the
  // file-line diagnostic "Emergency stop." that was parsed first.
  if (/^(?:Emergency stop|==> Fatal error)/i.test(errors[0]?.message ?? '')) {
    const specific = errors.findIndex(e => e.kind !== 'other')
    if (specific > 0) errors.unshift(...errors.splice(specific, 1))
  }
  return errors.slice(0, 12)
}

function classify(msg: string): CompileError['kind'] {
  const s = msg.toLowerCase()
  if (/package babel error: unknown option ['‘`][a-z-]+['’]/.test(s)) return 'missing-package'
  if (s.includes('not found') && s.includes('.sty')) return 'missing-package'
  if (s.includes('not found') && (s.includes('.cls') || s.includes('.bst'))) return 'missing-package'
  if (s.includes('file') && s.includes('not found')) return 'missing-file'
  if (s.includes('font') && (s.includes('not loadable') || s.includes('not found'))) return 'missing-font'
  if (s.includes('missing $') || s.includes('extra $') || s.includes('math shift')) return 'math'
  if (s.includes('missing }') || s.includes('extra }') || s.includes('unbalanced')) return 'brace'
  if (s.includes('ended by') || s.includes('begin{') || s.includes('environment')) return 'env'
  if (s.includes('misplaced alignment') || s.includes('alignment tab')) return 'alignment'
  if (s.includes('inputenc') || s.includes('unicode character') || s.includes('invalid utf')) return 'encoding'
  if (s.includes('driver') || s.includes('shell escape')) return 'driver'
  if (s.includes('undefined control sequence') || s.includes('undefined')) return 'undefined'
  return 'other'
}

export function blockedRepair(result: CompileResult) {
  if (result.errors.some(e => ['disk-full', 'missing-package', 'missing-font', 'font-map'].includes(e.kind))) return true
  return /(?:\[spawn error\]|timedOut=true|I can't find the format file|cannot open encoding file|I can't write on file|File [^\n]{1,96}not found|requires (?:either )?(?:XeTeX|LuaTeX)|The fontspec package requires|TeX capacity exceeded)/i.test(result.log)
}

/** Only use explicitly named dependencies. */
export function missingDependency(errors: CompileError[]) {
  const first = errors[0]
  if (first?.kind !== 'missing-package') return
  const language = /Package babel Error: Unknown option ['‘`]([A-Za-z-]{1,48})['’]/i.exec(first.message)
  if (language) return 'babel-' + language[1]
  return /File [`'‘]([\w.+-]{1,96}\.(?:sty|cls|bst))['’] not found/i.exec(first.message)?.[1]
}

export interface CompileOptions {
  cwd: string
  mainFile: string
  /** Compiling multiple times must use the same list of source assets. */
  sourceFiles?: readonly string[]
  /** 默认根据首轮 .aux 判断。可显式禁用，或要求运行 BibTeX。 */
  withBibtex?: boolean
  /** 仅用于定位首轮报错的段落，不生成或交付 PDF。 */
  probeOnly?: boolean
  /** Render a real first pass, including images and fonts, before paid work. */
  preflight?: boolean
  signal?: AbortSignal
  /** 限制为支持中文的 hjfy-pdflatex */
  engine?: TexEngine
  timeoutMs?: number
}

type PdfIdentity = Awaited<ReturnType<typeof outputStat>>

// Every materialized pass must create a fresh complete PDF. Checking the
// exit code alone would accept an unchanged figure or a truncated output.
async function freshOutput(pdfFile: string, before: PdfIdentity) {
  const current = await outputStat(pdfFile)
  let fresh = !!current?.isFile() && current.size > BigInt(8) && (!before ||
    current.mtimeNs !== before.mtimeNs || current.ctimeNs !== before.ctimeNs ||
    current.size !== before.size || current.ino !== before.ino)
  if (fresh && current) {
    const file = await fs.open(pdfFile, 'r')
    try {
      const header = Buffer.alloc(5)
      await file.read(header, 0, 5, 0)
      const size = Number(current.size)
      const tail = Buffer.alloc(Math.min(size, 4096))
      await file.read(tail, 0, tail.length, size - tail.length)
      fresh = header.toString('ascii') === '%PDF-' && /%%EOF\s*$/.test(tail.toString('latin1'))
    } finally { await file.close() }
  }
  return fresh
}

/** A renderer that exits mid-page can leave a truncated log without a
 * TeX diagnostic. Retrying the same plan once is safer than silently
 * dropping all width corrections. Never extend an explicit timeout. */
export function interruptedPass(result: RunResult, log: string) {
  if (result.timedOut || result.code === 0 || result.code === -1 || !/^AZP:\d+:/m.test(log)) return false
  if (/^!|Emergency stop|Fatal error|TeX capacity exceeded|Here is how much|^Output written on|^No pages of output/m.test(log)) return false
  if (/disk (?:is )?full|not enough (?:disk )?space|no space left|permission denied|access is denied|cannot write|磁盘空间不足/i.test(result.stdout)) return false
  return !outputFailure(result.stdout) && parseLog(log).length === 0
}

// TeX truncates its table of contents and lists while a pass is still
// running. A restored .aux alone can then make the *next* pass record
// zero label widths. Only snapshot small regular sidecars of this entry.
async function captureLists(cwd: string, base: string) {
  const lists = new Map<string, Buffer | null>()
  let remaining = 8_000_000
  for (const ext of ['aux', 'toc', 'lof', 'lot', 'out']) {
    const file = path.join(cwd, base + '.' + ext)
    try {
      const stat = await fs.lstat(file)
      if (!stat.isFile() || stat.size > Math.min(remaining, 4_000_000)) continue
      const bytes = await fs.readFile(file)
      lists.set(file, bytes)
      remaining -= bytes.length
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') lists.set(file, null)
    }
  }
  return lists
}

async function restoreLists(lists: Map<string, Buffer | null>) {
  for (const [file, previous] of lists) {
    const current = await fs.lstat(file).catch(() => undefined)
    if (current && (!current.isFile() || current.size > 4_000_000)) continue
    if (previous !== null) await writeFileAtomic(file, previous)
    else if (current?.size) await writeFileAtomic(file, '')
  }
}

async function prepareOutputName(cwd: string, main: string, files?: readonly string[]) {
  const name = alternateJobName(main, files ?? await fs.readdir(cwd))
  if (!name) return
  // LaTeX's \bibliography loads \jobname.bbl. Keep the author's supplied
  // bibliography, including templates that use \bibliography{\jobname}.
  const stem = main.replace(texExtension, '')
  for (const ext of ['.bbl', '.bib']) {
    const from = path.join(cwd, stem + ext)
    const stat = await fs.lstat(from).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!stat?.isFile()) continue
    try { await fs.copyFile(from, path.join(cwd, name + ext), fs.constants.COPYFILE_EXCL) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  return name
}

async function outputStat(file: string) {
  return fs.lstat(file, { bigint: true }).catch(() => null)
}

// Windows pdfTeX may include "./" and a search prefix when checking
// a graphic. Even a 258-character name can look missing. Give all child
// processes the same shorter view of the build tree without moving files,
// renaming author assets, or changing the paths returned to the caller.
async function compilerDirectory<T>(opts: CompileOptions, use: (base: string) => Promise<T>): Promise<T> {
  const root = path.resolve(opts.cwd)
  if (process.platform !== 'win32' || (root.length + opts.mainFile.length < 244 &&
      !opts.sourceFiles?.some(name => root.length + name.length >= 244))) return use(opts.cwd)
  const temp = path.resolve(os.tmpdir())
  const relative = path.relative(root, temp)
  if (temp.length + 12 >= root.length || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) return use(opts.cwd)
  const side = await fs.mkdtemp(path.join(temp, 'az-')).catch(() => '')
  if (!side) return use(opts.cwd)
  const alias = path.join(side, 'w')
  try {
    try { await fs.symlink(root, alias, 'junction') }
    catch { return await use(opts.cwd) } // A non-NTFS temp drive may not support junctions.
    try { return await use(alias) }
    finally { await fs.rmdir(alias) } // Only the junction itself, never its contents.
  } finally { await fs.rmdir(side).catch(() => {}) }
}

/**
 * 用同一 pdfLaTeX 引擎测量、处理文献与交叉引用并最终出图
 * 注意 cwd 就是论文目录，**不能用 -output-directory**，否则 \input / \includegraphics 相对路径全失效。
 */
export async function compilePaper(opts: CompileOptions): Promise<CompileResult> {
  opts.signal?.throwIfAborted()
  return compilerDirectory(opts, base => compileAt(opts, path.join(base, path.dirname(opts.mainFile))))
}

async function compileAt(opts: CompileOptions, compilerCwd: string): Promise<CompileResult> {
  const cwd = path.join(opts.cwd, path.dirname(opts.mainFile))
  const mainFile = path.basename(opts.mainFile)
  if (!texExtension.test(mainFile) || !/^[^\\/:*?"<>|\r\n%-][^\\/:*?"<>|\r\n%]*$/.test(mainFile.replace(texExtension, ''))) {
    return { ok: false, rounds: 0, log: '', errors: [{ kind: 'other', message: '主文件名称不适合直接编译。' }] }
  }
  const jobName = await prepareOutputName(cwd, mainFile, opts.sourceFiles)
  const base = jobName ?? mainFile.replace(texExtension, '')
  const file = path.join(cwd, base + '.bbl')
  const original = await adaptBibliography(file)
  try {
    return await compilePasses(opts, compilerCwd, cwd, mainFile, base, jobName)
  } finally {
    if (original) await writeFileAtomic(file, original)
  }
}

// biblatex 3.3 consumes a fourth entry field and a sixth refcontext
// component. With 3.2 data this can silently print the entire author
// database in the paper and leave every citation unresolved.
export function upgradeBiblatex32(text: string) {
  if (!/^% \$ biblatex auxiliary file \$\r?\n% \$ biblatex bbl format version 3\.2 \$\r?\n/.test(text)) return text
  let count = 0
  const converted = text.replace(/^([ \t]*\\entry\{[^{}\r\n]+\}\{[\w-]+\}\{(?:[^{}\r\n]|\{[^{}\r\n]*\})*\})(?=[ \t]*%?[ \t]*\r?$)/gm,
    entry => { count++; return entry + '{}' })
  // Do not convert just part of a mixed or nonstandard file.
  if (!count || count !== text.match(/^[ \t]*\\entry\b/gm)?.length) return text
  return converted.replace(/^([ \t]*\\datalist(?:\[[\w-]+\])?\{(?:[^/{}\r\n]*\/){4}[^/{}\r\n]*)\}/gm, '$1/global}')
    .replace('biblatex bbl format version 3.2', 'biblatex bbl format version 3.3')
}

async function adaptBibliography(file: string) {
  const root = privateRoot()
  if (!root || process.env.ARXIV_TEXMF) return
  const stat = await fs.lstat(file).catch(() => undefined)
  if (!stat?.isFile() || stat.size > 8_000_000) return
  const bytes = await fs.readFile(file)
  const text = bytes.toString('utf8')
  const converted = upgradeBiblatex32(text)
  if (text === converted || !Buffer.from(text).equals(bytes)) return
  // A separately installed release may still read the old format.
  const style = path.join(root, 'texmf-dist', 'tex', 'latex', 'biblatex', 'biblatex.sty')
  const packageText = await fs.readFile(style, 'utf8').catch(() => '')
  if (!packageText.includes('\\def\\blx@bblversion{3.3}')) return
  await writeFileAtomic(file, converted)
  return bytes
}

async function compilePasses(opts: CompileOptions, compilerCwd: string, cwd: string, mainFile: string,
  base: string, jobName?: string): Promise<CompileResult> {
  const engine: TexEngine = opts.engine ?? ENGINE
  const logPath = path.join(cwd, `${base}.log`)
  const pdfFile = path.join(cwd, `${base}.pdf`)

  let priorPdf: PdfIdentity = null
  let lastLog = ''
  let rounds = 0
  let interrupted = false
  let lists = opts.probeOnly ? undefined : await captureLists(cwd, base)
  async function attempt(draft: boolean) {
    // A retry may inherit a PDF created just before the interrupted exit.
    // Compare against the start of this attempt, not the start of the job.
    if (!draft) priorPdf = await outputStat(pdfFile)
    return runLatex(engine, compilerCwd, mainFile, {
      timeoutMs: opts.timeoutMs ?? 240_000, draft, jobName, signal: opts.signal,
    })
  }

  const runPass = async (label: string, draft = false) => {
    rounds++
    let r = await attempt(draft)
    opts.signal?.throwIfAborted()
    lastLog = r.code === -1 ? r.stdout : await readLog(logPath, r.stdout)

    if (!opts.probeOnly && !interrupted && interruptedPass(r, lastLog)) {
      interrupted = true
      if (lists) await restoreLists(lists)
      rounds++
      r = await attempt(draft)
      opts.signal?.throwIfAborted()
      lastLog = r.code === -1 ? r.stdout : await readLog(logPath, r.stdout)
    }
    const noPages = /^No pages of output\./m.test(lastLog) && (!draft || !lastLog.includes('AZP:'))
    const ok = r.code === 0 && !r.timedOut && !noPages
    if (ok && lists && !interrupted) lists = await captureLists(cwd, base)
    if (!ok) lastLog = `[${label}] exit=${r.code} timedOut=${r.timedOut}\n${lastLog}\n${r.stdout}`
    return ok
  }

  // Restrict corrections to the generated main file, never the source
  // tree. Every retry starts from the same measured source.
  const entry = path.join(cwd, mainFile)
  const supplied = await fs.readFile(entry, 'utf8')
  let plan = new Map<string, number>()
  let equations = new Set<number>()
  let flowWrap = false, relaxLines = false
  let heights: HeightPlan | undefined
  const original = applyLayoutPlan(supplied, plan)
  let applied = supplied
  const updatePlan = async (next: Map<string, number>, formulas = new Set<number>(), flow = false, relax = false, vertical?: HeightPlan) => {
    const output = applyLayoutPlan(original, next, formulas, flow, relax, vertical)
    heights = vertical
    relaxLines = relax
    flowWrap = flow
    plan = next
    equations = formulas
    if (output === applied) return false
    await writeFileAtomic(entry, output)
    applied = output
    return true
  }
  await updatePlan(plan)
  let draft = !opts.preflight
  let ok1 = await runPass('pass1', draft)
  if (draft && !ok1 && /(?:unknown|unrecognized|invalid) (?:option|argument).*?draftmode/i.test(lastLog)) {
    draft = false
    ok1 = await runPass('pass1')
  }
  if (!ok1) {
    const errors = parseLog(lastLog)
    if (!errors.length) {
      const diagnostic = lastLog.split(/\r?\n/).find(line => /\[spawn error\]|^Sorry, but|fresh TeX installation|Windows API error/.test(line))
      errors.push({ kind: 'other', message: lastLog.includes('No pages of output.') ?
        '当前模板没有生成页面，请检查文档类、依赖与正文。' : `${engine} ${diagnostic?.trim() || lastLog.split('\n')[0]}` })
    }
    return { ok: false, rounds, log: lastLog, errors }
  }

  if (opts.preflight) {
    const ok = await freshOutput(pdfFile, priorPdf)
    return { ok, rounds, log: lastLog, pdfPath: ok ? pdfFile : undefined,
      errors: ok ? [] : [{ kind: 'other', message: '试编译未生成完整的新 PDF。' }] }
  }

  // Prefix probes only test the first pass. Final output must still go
  // through the complete bibliography, layout and fresh-PDF checks.
  if (opts.probeOnly) return { ok: true, rounds, log: lastLog, errors: [] }

  let bibliographyWarning: string | undefined
  if (opts.withBibtex ?? await needsBibtex(cwd, base, opts.cwd)) {
    bibliographyWarning = bibtexWarning(await runBibtex(compilerCwd, base))
  }

  // Reuse the cross-reference passes for fitting. Widths can change
  // once BibTeX and cross-references have resolved.
  // If BibTeX created a bibliography, even pass 2 can still have '?'
  // instead of citations. Only decide to move wraps after a full PDF pass.
  const refine = (resolved: boolean) => updatePlan(
    measureColumns(lastLog, plan), measureDisplays(lastLog, equations),
    flowWrap || (resolved && lastLog.includes('arxiv-zh-fit: wrap line') && inspectLog(lastLog).wrapRisk),
    relaxLines || /Overfull \\hbox \([\d.]+pt too wide\) in paragraph/.test(lastLog),
    measureHeights(lastLog, heights),
  )
  const adjusted = () => !!(plan.size || equations.size || flowWrap || relaxLines || heights?.title || heights?.compactToc || heights?.bibliographyGap || heights?.longTables.size || heights?.floats?.size)
  await refine(false)
  const second = await runPass('pass2', draft)
  if (!second) {
    const failure = outputFailure(lastLog)
    if (failure) return { ok: false, rounds, log: lastLog, errors: [failure] }
  }
  if (second) await refine(false)
  else if (adjusted()) await updatePlan(new Map())
  const bibliography = path.join(cwd, base + '.bbl')
  let restore: Buffer | undefined
  if (second && lastLog.includes('Overfull \\hbox')) {
    const stat = await fs.lstat(bibliography).catch(() => undefined)
    if (stat?.isFile() && stat.size <= 8_000_000) {
      const bytes = await fs.readFile(bibliography)
      const text = bytes.toString('utf8')
      const fit = fitBibliographyPaths(text, lastLog)
      if (fit !== text && Buffer.from(text).equals(bytes)) {
        await writeFileAtomic(bibliography, fit)
        restore = bytes
      }
    }
  }
  let recovered = !second
  let ok3 = false
  try {
    ok3 = await runPass('pass3')
    if (ok3 && /(?:arxiv-zh-fit: wrap line|Overfull \\[hv]box|Optional argument of \\twocolumn\s+too tall)/.test(lastLog) && await refine(true)) {
      ok3 = await runPass('fit resolved content')
    }
    if (!ok3 && adjusted() && !outputFailure(lastLog)) {
      await updatePlan(new Map())
      recovered = true
      ok3 = await runPass('natural widths')
    }
    // An interrupted fitting pass may leave partial .aux files. Once
    // natural widths work again the first PDF still uses those partial
    // references, even though no width adjustments are active anymore.
    if (ok3 && refreshReferences(lastLog, recovered || interrupted, adjusted())) {
      ok3 = await runPass('refresh references')
    }
  } finally {
    if (restore) await writeFileAtomic(bibliography, restore)
  }

  const ok = ok3 && await freshOutput(pdfFile, priorPdf)
  const errors = parseLog(lastLog)
  if (!ok && !errors.length) {
    errors.push({ kind: 'other', message: '本次编译未生成有效的新 PDF，请检查模板与依赖。' })
  }
  return { ok, rounds, log: lastLog, errors, ...(bibliographyWarning && { bibliographyWarning }), pdfPath: ok ? pdfFile : undefined }
}

export function refreshReferences(log: string, recovered: boolean, adjusted: boolean) {
  return (recovered || adjusted) && /Label\(s\) may have changed|Rerun to get cross-references right/.test(log) ||
    recovered && /There were undefined (?:references|citations)|(?:Reference|Citation) .{1,180} undefined/.test(log)
}

async function readLog(logPath: string, fallback: string): Promise<string> {
  try {
    return await fs.readFile(logPath, 'utf8')
  } catch {
    return fallback
  }
}
