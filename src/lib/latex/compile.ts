import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { inspectLog } from './layout-log'
import { alternateJobName, texExtension } from './document'
import { visibleSource } from './lex'
import { measureDisplays } from './math-layout'
import { applyLayoutPlan, measureColumns, measureHeights, type HeightPlan } from './responsive'
import { CACHE_ROOT } from '../paths'
import { writeFileAtomic } from '../fsx'
import type { CompileError, CompileResult } from '../types'

export function resolveBin(name: string): string {
  const exe = process.platform === 'win32' ? name + '.exe' : name
  if (process.env.MIKTEX_BIN) {
    const configured = path.resolve(process.env.MIKTEX_BIN, exe)
    if (!['pdftoppm', 'pdfinfo', 'pdftotext'].includes(name) || existsSync(configured)) return configured
  }
  const roots = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles]
  const dirs = roots.filter((r): r is string => !!r).map(r => path.join(r, 'MiKTeX', 'miktex', 'bin', 'x64'))
  dirs.push(...(process.env.PATH ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir)))
  return dirs.map(dir => path.join(dir, exe)).find(p => existsSync(p)) ?? ''
}

export function compilerEnv(bin: string, startupFile?: string) {
  // 论文源码来自外部。编译器只继承正常启动、字体和 TeX 安装所需的变量。
  const env: NodeJS.ProcessEnv = { NODE_ENV: process.env.NODE_ENV }
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(?:APPDATA|LOCALAPPDATA|PROGRAMDATA|USERPROFILE|HOME|USERNAME|TEMP|TMP|TMPDIR|LANG|LC_\w+|SystemRoot|SystemDrive|ComSpec|Windir|PATHEXT|ProgramFiles(?:\(x86\))?|CommonProgramFiles|OS|PROCESSOR_ARCHITECTURE|MIKTEX_\w+|TEXMF\w*)$/i.test(name)) {
      env[name] = value
    }
  }
  env.PATH = path.dirname(bin) + path.delimiter + (process.env.PATH ?? '')
  if (startupFile) env.MIKTEX_USERSTARTUPFILE = env.MIKTEX_COMMONSTARTUPFILE = startupFile
  return env
}

interface RunOpts {
  cwd: string
  timeoutMs: number
  enableInstaller?: boolean
  draft?: boolean
  jobName?: string
}

interface RunResult {
  code: number | null
  timedOut: boolean
  stdout: string
}

/** 杀进程树：Windows 上 child.kill() 只杀父进程，xelatex 派生的子进程会残留占住 .aux 句柄 */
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

function runProcess(bin: string, args: string[], opts: RunOpts, startupFile?: string): Promise<RunResult> {
  return new Promise((resolve) => {
    let settled = false
    let stdout = ''
    let timedOut = false

    if (!bin) {
      resolve({ code: -1, timedOut, stdout: '[spawn error] 未找到 LaTeX 程序，请安装 MiKTeX 或配置 MIKTEX_BIN。' })
      return
    }
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      windowsHide: true,
      env: compilerEnv(bin, startupFile),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })

    const timer = setTimeout(async () => {
      timedOut = true
      if (child.pid) await killTree(child.pid)
      if (!settled) {
        settled = true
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
      if (!settled) {
        settled = true
        resolve({ code: -1, timedOut: false, stdout: `${stdout}\n[spawn error] ${err.message}` })
      }
    })

    child.on('close', (code) => {
      clearTimeout(timer)
      if (!settled) {
        settled = true
        resolve({ code, timedOut, stdout: output() })
      }
    })
  })
}

let cachedProfile: Promise<string> | undefined

/** 服务进程无法写用户配置时，把 MiKTeX 的配置、数据和新增宏包放到项目缓存。 */
async function createProfile(bin: string): Promise<string> {
  const root = path.join(CACHE_ROOT, '_miktex')
  const file = path.join(root, 'miktexstartup.ini')
  const installed = path.resolve(path.dirname(bin), '../../..')
  const roots = [installed, ...[process.env.LOCALAPPDATA, process.env.APPDATA]
    .filter((dir): dir is string => !!dir).map(dir => path.join(dir, 'MiKTeX'))]
  const pkgConfig = path.join(root, 'packages', 'miktex', 'config')
  await fs.mkdir(pkgConfig, { recursive: true })
  // 自动安装缺包时 MiKTeX 从当前安装树读取清单，不会去额外的只读树查包名。
  const manifest = 'package-manifests.ini'
  try {
    await fs.copyFile(path.join(installed, 'miktex', 'config', manifest), path.join(pkgConfig, manifest), fs.constants.COPYFILE_EXCL)
  } catch (error) {
    if (!['EEXIST', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
  const configDir = path.join(root, 'config', 'miktex', 'config')
  await fs.mkdir(configDir, { recursive: true })
  try {
    await fs.writeFile(path.join(configDir, 'miktex.ini'), '[Core]\nNoRegistry=true\nSharedSetup=false\n', { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const lines = ['[Auto]', 'Config=Regular', '[Paths]', 'UserConfig=config', 'UserData=data',
    'UserInstall=packages', `OtherUserRoots=${roots.join(';')}`]
  await writeFileAtomic(file, lines.join('\n') + '\n')
  const init = await runProcess(path.join(path.dirname(bin), 'miktex.exe'), ['--disable-installer', '--quiet', 'fndb', 'refresh'],
    { cwd: root, timeoutMs: 120_000 }, file)
  if (init.code !== 0) throw new Error(`初始化 MiKTeX 缓存失败：${init.stdout.trim() || '文件索引未生成'}`)
  return file
}

async function run(bin: string, args: string[], opts: RunOpts): Promise<RunResult> {
  if (cachedProfile) return runProcess(bin, args, opts, await cachedProfile)
  const result = await runProcess(bin, args, opts)
  if (result.code === 0 || process.platform !== 'win32' || !isMiKTeX(bin) ||
      process.env.MIKTEX_USERSTARTUPFILE || process.env.MIKTEX_COMMONSTARTUPFILE ||
      !/fresh TeX installation|RegCreateKeyExW|CreateDirectoryW/.test(result.stdout)) return result
  cachedProfile ??= createProfile(bin).catch(error => { cachedProfile = undefined; throw error })
  return runProcess(bin, args, opts, await cachedProfile)
}

export type TexEngine = 'xelatex' | 'lualatex'

export function installedEngines(): TexEngine[] {
  return (['xelatex', 'lualatex'] as const).filter(engine => existsSync(resolveBin(engine)))
}

const XELATEX_ARGS = [
  '-interaction=nonstopmode',
  '-halt-on-error',
  '-c-style-errors',
  '-max-print-line=10000',
  '-no-shell-escape',
]

// lualatex 不支持 -max-print-line，单独一套参数
const LUALATEX_ARGS = [
  '-interaction=nonstopmode',
  '-halt-on-error',
  '-c-style-errors',
  '-no-shell-escape',
]

function isMiKTeX(bin: string) {
  return !!bin && (/miktex/i.test(bin) || existsSync(path.join(path.dirname(bin), 'miktex.exe')))
}

// Disabling only the package installer can still start a background
// database refresh on a fresh profile. Keep probes and local runs local.
const LOCAL_MIKTEX = ['--miktex-disable-maintenance', '--miktex-disable-diagnose', '--disable-installer']

export async function runLatex(
  engine: TexEngine,
  cwd: string,
  mainFile: string,
  opts: Partial<RunOpts> = {},
) {
  const bin = resolveBin(engine)
  const args = isMiKTeX(bin)
    ? [...(opts.enableInstaller ? ['--enable-installer'] : LOCAL_MIKTEX),
      ...(engine === 'lualatex' ? LUALATEX_ARGS : XELATEX_ARGS)]
    : ['-interaction=nonstopmode', '-halt-on-error', '-file-line-error', '-no-shell-escape']
  // Only the last pass needs a PDF. In particular this keeps xdvipdfmx
  // from decoding and recompressing every large figure three times.
  if (opts.draft) args.push(engine === 'xelatex' ? '-no-pdf' : '--draftmode')
  if (opts.jobName && /^arxivzh[1-9]\d*$/.test(opts.jobName)) args.push('-jobname=' + opts.jobName)
  args.push('./' + mainFile)
  return run(bin, args, {
    cwd,
    timeoutMs: opts.timeoutMs ?? 240_000,
  })
}

/** 兼容旧调用 */
export async function runXelatex(cwd: string, mainFile: string, opts: Partial<RunOpts> = {}) {
  return runLatex('xelatex', cwd, mainFile, opts)
}

// Some packages ship dependencies as .tex or .def files (e.g. binhex.tex).
// Only a run entry in the installed distribution can identify such a name.
// Never open a path from the log or mistake documentation for a runtime file.
async function distributedFile(bin: string, name: string) {
  if (!/^[\w][\w.+-]{0,95}\.(?:tex|def|fd|clo|cfg|bst)$/i.test(name)) return false
  const manifest = path.resolve(path.dirname(bin), '../../../miktex/config/package-manifests.ini')
  const stat = await fs.lstat(manifest).catch(() => undefined)
  if (!stat?.isFile() || stat.size > 48 * 1024 * 1024) return false
  const entries = await fs.readFile(manifest).catch(() => undefined)
  if (!entries) return false
  const prefix = name.endsWith('.bst') ? 'run[]=texmf/bibtex/bst/' : 'run[]=texmf/tex/'
  const suffix = Buffer.from('/' + name)
  let at = 0
  while ((at = entries.indexOf(suffix, at)) !== -1) {
    const start = entries.lastIndexOf(10, at) + 1
    at += suffix.length
    if (at < entries.length && entries[at] !== 10 && entries[at] !== 13) continue
    if (entries.toString('latin1', start, start + prefix.length) === prefix) return true
  }
  return false
}

export async function runBibtex(cwd: string, baseName: string, allowInstall = false) {
  const bin = resolveBin('bibtex')
  const miktex = isMiKTeX(bin)
  const opts = { cwd, timeoutMs: 60_000 }
  const result = await run(bin, miktex ? [...LOCAL_MIKTEX, baseName] : [baseName], opts)
  if (allowInstall && miktex && result.code && !result.timedOut) {
    const file = /^I couldn't open style file ([\w.+-]+\.bst)\s*$/m.exec(result.stdout)?.[1]
    if (file && await distributedFile(bin, file)) return run(bin, ['--enable-installer', baseName], opts)
  }
  return result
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
  const fatal = /^x?dvipdfmx:fatal:[ \t]*Cannot proceed without \.vf or "physical" font for PDF output\b/im.exec(log)
  if (!fatal || !/^No output PDF file written\./im.test(log.slice(fatal.index))) return
  const context = log.slice(Math.max(0, fatal.index - 4096), fatal.index)
  const font = [...context.matchAll(/(?:Trying to make PK font ([A-Za-z][\w-]{0,63}) at \d+ DPI|Could not locate a virtual\/physical font for TFM ["']([A-Za-z][\w-]{0,63})["'])/gi)].at(-1)
  const name = font?.[1] || font?.[2]
  return { kind: 'font-map', message: '无法嵌入字体' + (name ? ' ' + name : '') + '。请在 TeX 发行版中补齐字体包并刷新字体映射后重试。' }
}

/** 解析 MiKTeX 日志：-c-style-errors 会把错误写成 `file.tex:123: message` */
export function parseLog(log: string): CompileError[] {
  const failure = outputFailure(log)
  if (failure) return [failure]
  // LuaTeX may wrap a long Windows path between the file suffix and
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

  // MiKTeX often prints the actionable error in a "!" line before the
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

/** The same missing dependency in both engines cannot be repaired by
 * removing translated paragraphs. Only use explicitly named dependencies. */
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
  /** 编译引擎：默认 xelatex，个别论文只有 lualatex 能过 */
  engine?: TexEngine
  timeoutMs?: number
  enableInstaller?: boolean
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

/**
 * 完整编译链：xelatex → (bibtex) → xelatex ×2
 * 注意 cwd 就是论文目录，**不能用 -output-directory**，否则 \input / \includegraphics 相对路径全失效。
 */
export async function compilePaper(opts: CompileOptions): Promise<CompileResult> {
  const cwd = path.join(opts.cwd, path.dirname(opts.mainFile))
  const mainFile = path.basename(opts.mainFile)
  if (!texExtension.test(mainFile) || !/^[^\\/:*?"<>|\r\n%-][^\\/:*?"<>|\r\n%]*$/.test(mainFile.replace(texExtension, ''))) {
    return { ok: false, rounds: 0, log: '', errors: [{ kind: 'other', message: '主文件名称不适合直接编译。' }] }
  }
  const engine: TexEngine = opts.engine ?? 'xelatex'
  const jobName = await prepareOutputName(cwd, mainFile, opts.sourceFiles)
  const base = jobName ?? mainFile.replace(texExtension, '')
  const logPath = path.join(cwd, `${base}.log`)
  const pdfFile = path.join(cwd, `${base}.pdf`)

  let priorPdf: Awaited<ReturnType<typeof outputStat>> = null
  let lastLog = ''
  let rounds = 0
  /** undefined 按需重试 MiKTeX 安装，显式 false 始终禁用。 */
  const installerRetries = new Set<string>()
  let interrupted = false
  let lists = opts.probeOnly ? undefined : await captureLists(cwd, base)
  async function attempt(draft: boolean, enableInstaller = !!opts.enableInstaller) {
    // A retry may inherit a PDF created just before the interrupted exit.
    // Compare against the start of this attempt, not the start of the job.
    if (!draft) priorPdf = await outputStat(pdfFile)
    return runLatex(engine, cwd, mainFile, {
      timeoutMs: opts.timeoutMs ?? 240_000, enableInstaller, draft, jobName,
    })
  }

  const runPass = async (label: string, draft = false) => {
    rounds++
    let r = await attempt(draft)
    lastLog = r.code === -1 ? r.stdout : await readLog(logPath, r.stdout)

    if (r.code !== 0 && r.code !== -1 && !r.timedOut && opts.enableInstaller === undefined) {
      const bin = resolveBin(engine)
      if (isMiKTeX(bin)) {
        const missing = parseLog(lastLog).find(e => e.kind === 'missing-package' || e.kind === 'missing-font')
        const file = /LaTeX Error: File [`'‘]([\w.+-]{1,96}\.(?:tex|def|fd|clo|cfg))['’] not found\./i.exec(lastLog)?.[1]
        const dependency = missing?.message || (file && await distributedFile(bin, file) ? file : undefined)
        // Limit installation to the actual retry. Later passes run locally.
        if (dependency && !installerRetries.has(dependency) && installerRetries.size < 2) {
          installerRetries.add(dependency)
          if (lists) await restoreLists(lists)
          r = await attempt(draft, true)
          lastLog = r.code === -1 ? r.stdout : await readLog(logPath, r.stdout)
        }
      }
    }

    if (!opts.probeOnly && !interrupted && interruptedPass(r, lastLog)) {
      interrupted = true
      if (lists) await restoreLists(lists)
      rounds++
      r = await attempt(draft)
      lastLog = r.code === -1 ? r.stdout : await readLog(logPath, r.stdout)
    }
    const noPages = /^No pages of output\./m.test(lastLog) && (!draft || !lastLog.includes('AZP:'))
    const ok = r.code === 0 && !r.timedOut && !noPages
    if (ok && lists && !interrupted) lists = await captureLists(cwd, base)
    if (!ok) lastLog = `[${label}] exit=${r.code} timedOut=${r.timedOut}\n${lastLog}\n${r.stdout}`
    return ok
  }

  // Restrict corrections to the generated main file, never the source
  // tree. A retry with a different engine measures its own font metrics.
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
  let draft = true
  let ok1 = await runPass('pass1', draft)
  if (!ok1 && /(?:unknown|unrecognized|invalid) (?:option|argument).*?(?:no-pdf|draftmode)/i.test(lastLog)) {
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

  // Prefix probes only test the first pass. Final output must still go
  // through the complete bibliography, layout and fresh-PDF checks.
  if (opts.probeOnly) return { ok: true, rounds, log: lastLog, errors: [] }

  if (opts.withBibtex ?? await needsBibtex(cwd, base, opts.cwd)) {
    await runBibtex(cwd, base, opts.enableInstaller !== false)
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
  const adjusted = () => !!(plan.size || equations.size || flowWrap || relaxLines || heights?.title || heights?.longTables.size || heights?.floats?.size)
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

  // A class can stop with exit code zero and leave a PDF that was copied
  // with the source or produced by an unsuccessful earlier attempt.
  const current = await outputStat(pdfFile)
  const before = priorPdf as Awaited<ReturnType<typeof outputStat>>
  let fresh = !!current?.isFile() && current.size > BigInt(8) && (!before ||
    current.mtimeNs !== before.mtimeNs || current.ctimeNs !== before.ctimeNs ||
    current.size !== before.size || current.ino !== before.ino)
  if (fresh && ok3 && current) {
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
  const ok = ok3 && fresh
  const errors = parseLog(lastLog)
  if (!ok && !errors.length) {
    errors.push({ kind: 'other', message: '本次编译未生成有效的新 PDF，请检查模板与依赖。' })
  }
  return { ok, rounds, log: lastLog, errors, pdfPath: ok ? pdfFile : undefined }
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
