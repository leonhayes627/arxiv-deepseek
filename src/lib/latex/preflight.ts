import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { listFiles, rmrf } from '../fsx'
import type { CompileResult } from '../types'
import { ENGINE, installedEngines, missingDependency, resolveBin } from './compile'
import { niceMatrixVersionError } from './optional-package'
import { prepareLayout, type LayoutInput } from './paper-layout'
import { fillLayoutSample } from './sample'
import { decodeTex } from './source'
import { privateRoot } from './tex-runtime'

// No PDF, source text or credential is stored here. A new process or a custom
// TeX tree always gets a new check. Only successful runs may populate the map.
const globalCache = globalThis as typeof globalThis & { __ARXIV_LAYOUT_CHECKS__?: Map<string, number> }
const checked = globalCache.__ARXIV_LAYOUT_CHECKS__ ??= new Map<string, number>()
const lifetime = 15 * 60_000

export function rememberLayout(key: string | undefined) {
  if (!key) return
  checked.delete(key)
  if (checked.size >= 32) checked.delete(checked.keys().next().value!)
  checked.set(key, performance.now())
}

/** Manual samples may be in a different directory. Compare the bytes of
 * every input, including figures, local styles, bibliographies and the
 * actual restored Chinese sample, before reusing a recent success. */
export async function layoutKey(input: LayoutInput) {
  const root = privateRoot()
  if (!root || process.env.ARXIV_TEXMF) return
  const hash = createHash('sha256')
  hash.update(JSON.stringify([root, input.main.rel, input.originalPages, input.files.length]))
  const runtime = [resolveBin(ENGINE), ...['texmf.cnf', 'texmf-dist/web2c/texmf.cnf',
    'texmf-dist/ls-R', 'texmf-var/web2c/pdftex/pdflatex.fmt'].map(rel => path.join(root, rel))]
  for (const file of runtime) {
    const stat = await fs.stat(file, { bigint: true }).catch(() => null)
    if (!stat?.isFile()) return
    hash.update(JSON.stringify([file, String(stat.ino), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)]))
  }
  for (const rel of [...input.files].sort()) {
    input.signal.throwIfAborted()
    const source = input.sources.get(rel)
    if (source !== undefined) {
      hash.update(JSON.stringify([rel, source]))
      continue
    }
    const file = path.join(input.srcDir, rel)
    const stat = await fs.lstat(file)
    if (!stat.isFile()) return
    hash.update(JSON.stringify([rel, stat.size]))
    for await (const chunk of createReadStream(file, { signal: input.signal })) hash.update(chunk)
  }
  for (const row of input.all) hash.update(JSON.stringify([row.file, row.start, row.end, row.status, row.zhLatex]))
  return hash.digest('hex')
}

export class LayoutBlocked extends Error {
  constructor(reason: string, readonly textAllowed = true) {
    super('免费排版预检未通过，本次未调用 DeepSeek。' + reason)
  }
}

export function preflightReason(result: CompileResult) {
  const file = missingDependency(result.errors)
  const first = result.errors[0]
  if (file) return '缺少或无法加载 ' + file + '，请补齐依赖后重试。'
  if (first?.kind === 'disk-full') return '磁盘空间不足，请清理后重试。'
  if (first?.kind === 'font-map' || first?.kind === 'missing-font') return '字体加载失败，请在首页运行排版自检。'
  if (/timedOut=true/.test(result.log)) return '试编译超时，请在本机空闲时重试。'
  if (/\[spawn error\]|I can't find the format file/.test(result.log)) return '无法启动 hjfy-pdflatex，请在首页运行排版自检。'
  if (niceMatrixVersionError(result.log)) return '模板需要不同版本的 nicematrix 宏包。'
  const location = first?.line ? '（编译副本第 ' + first.line + ' 行）' : ''
  if (first?.kind === 'missing-file') return '缺少模板引用的图片或文件' + location + '。'
  if (first?.kind === 'undefined') return '模板包含无法识别的 LaTeX 命令' + location + '。'
  return '当前模板未能生成完整的中文 PDF' + location + '，可先免费试排查看详情。'
}

// The per-paper writer lock protects this slot, including recovery after a
// crash. Delete only our marked scratch tree, never src, build or a symlink.
const owner = 'arxiv-reader-layout-check-v1\n'
async function retire(directory: string) {
  const info = await fs.lstat(directory).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!info) return
  const marker = path.join(directory, 'owner')
  const work = path.join(directory, 'work')
  if (!info.isDirectory() || info.isSymbolicLink()) throw new LayoutBlocked('预检目录异常，已保留。请检查该论文的 .layout-check 目录。', false)
  const entries = await fs.readdir(directory)
  // A crash can leave an empty slot before writing or after removing the
  // receipt. rmdir never touches files that appeared after readdir.
  if (!entries.length) return fs.rmdir(directory)
  const markerStat = await fs.lstat(marker).catch(() => null)
  if (!markerStat || !markerStat.isFile() || markerStat.size !== owner.length ||
      await fs.readFile(marker, 'utf8') !== owner || entries.some(s => s !== 'owner' && s !== 'work')) {
    throw new LayoutBlocked('该论文的 .layout-check 目录中有未知文件，已保留。请移走该目录后重试。', false)
  }
  const entry = await fs.lstat(work).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (entry) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new LayoutBlocked('预检目录异常，已保留。请检查该论文的 .layout-check 目录。', false)
    await rmrf(work)
    // Preserve the receipt on Windows when a file is still locked.
    if ((await fs.readdir(directory)).includes('work')) throw new LayoutBlocked('预检文件仍被占用，请关闭正在使用它的程序后重试。', false)
  }
  await fs.unlink(marker)
  await fs.rmdir(directory)
}

// A user or another app can replace a source while the local render runs.
// Re-read the text about to be billed and check the complete file inventory,
// including non-text assets, before allowing the first network request.
async function currentInputs(input: LayoutInput, verify: boolean) {
  const changed = new LayoutBlocked('预检期间原稿发生变化，请核对源码后重试。', false)
  const files = verify ? await listFiles(input.srcDir) : input.files
  if (input.files.length !== files.length) throw changed
  const entries: string[] = []
  for (let i = 0; i < files.length; i += 8) {
    input.signal.throwIfAborted()
    const part = await Promise.all(files.slice(i, i + 8).map(async rel => {
      const file = path.join(input.srcDir, rel)
      const stat = await fs.lstat(file, { bigint: true })
      if (!stat.isFile()) throw changed
      if (verify && input.sources.has(rel) && decodeTex(await fs.readFile(file)) !== input.sources.get(rel)) throw changed
      return JSON.stringify([rel, String(stat.ino), String(stat.size), String(stat.ctimeNs), String(stat.mtimeNs)])
    }))
    entries.push(...part)
  }
  return entries.sort().join('\n')
}

async function check(input: LayoutInput, notes: string[]) {
  const { signal } = input
  signal.throwIfAborted()
  if (!installedEngines().length) throw new LayoutBlocked('未找到 hjfy-pdflatex 或配套格式文件，请检查排版组件。')
  const dir = path.join(path.dirname(input.srcDir), '.layout-check')
  await retire(dir)
  // Clone the graph as a unit. all and byFile must share the very same rows
  // during assembly, but no sample text can reach the progress writer.
  const sample = { ...input, ...structuredClone({ all: input.all, byFile: input.byFile }) }
  fillLayoutSample(sample.all, 'normal')
  const before = await currentInputs(input, false)
  const key = await layoutKey(sample)
  const verify = async () => {
    if (before !== await currentInputs(input, true)) {
      throw new LayoutBlocked('预检期间原稿或插图发生变化，请核对后重试。', false)
    }
  }
  signal.throwIfAborted()
  const prior = key && checked.get(key)
  if (typeof prior === 'number' && performance.now() - prior < lifetime) {
    await verify()
    notes.push('已核对原稿、插图与排版组件，复用本次启动后 15 分钟内通过的免费试编译。')
    return
  }

  await fs.mkdir(dir)
  await fs.writeFile(path.join(dir, 'owner'), owner, { flag: 'wx' })
  try {
    const layout = await prepareLayout(sample, path.join(dir, 'work'), [])
    if (layout.unsupported) throw new LayoutBlocked(layout.unsupported + '。')
    const result = await layout.compile({ preflight: true })
    signal.throwIfAborted()
    if (!result.ok || !result.pdfPath) throw new LayoutBlocked(preflightReason(result), result.errors[0]?.kind !== 'disk-full')
    await verify()
    rememberLayout(key)
    notes.push('已在本机用中文占位文字试编译，生成了完整的临时 PDF。')
  } finally {
    await retire(dir).catch(() => notes.push('部分预检文件仍被占用，下次预检时会重试清理。'))
  }
}

export async function checkBeforeTranslation(input: LayoutInput, notes: string[]) {
  try {
    await check(input, notes)
    input.signal.throwIfAborted()
  } catch (error) {
    input.signal.throwIfAborted()
    if (error instanceof LayoutBlocked) throw error
    if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') throw new LayoutBlocked('磁盘空间不足，请清理后重试。', false)
    throw new LayoutBlocked('无法完成本地试编译，请检查论文缓存、目录权限和可用空间。', false)
  }
}
