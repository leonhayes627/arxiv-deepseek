import crypto from 'node:crypto'
import os from 'node:os'
import { realpathSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * 缓存根目录。
 *
 * 源码版默认使用项目下的 .cache，窗口版通过 ARXIV_CACHE_ROOT 复用本机论文库。
 * 如果项目被挪到含 `&` `%` 等 TeX 特殊字符的路径，可用 ARXIV_CACHE_ROOT 指到 C:\arxiv-cache。
 */
// 在运行时统一解析缓存路径。单独拼接一个静态默认路径会使构建器
// 递归追踪本机的论文、临时编译文件和设置，历史越多，构建越慢。
function cacheRoot() {
  const configured = process.env.ARXIV_CACHE_ROOT
  if (!process.env.NODE_TEST_CONTEXT) return path.resolve(configured || '.cache')
  // An early import can otherwise capture the desktop library before a
  // fixture has set its temporary path. Ignore inherited non-test roots.
  const temp = realpathSync.native(os.tmpdir())
  if (configured && /^arxiv-/.test(path.basename(configured))) {
    try {
      if (path.dirname(realpathSync.native(configured)) === temp) return path.resolve(configured)
    } catch { /* An uncreated test root cannot contain a fixture. */ }
  }
  return path.join(temp, 'arxiv-test-' + crypto.randomUUID())
}
export const CACHE_ROOT = cacheRoot()

export function paperKey(arxivId: string): string {
  return crypto.createHash('sha1').update(arxivId).digest('hex').slice(0, 12)
}

export const paperDir = (id: string) => path.join(CACHE_ROOT, paperKey(id))
export const srcDir = (id: string) => path.join(paperDir(id), 'src')
export const wrappedPdfDir = (id: string) => path.join(paperDir(id), '.pdf-wrapper')

// Old downloads can consist solely of a TeX cover plus a complete PDF.
// Keep that original tree untouched and resolve its published conversion
// consistently for translation, the reader, deduplication, and later edits.
export async function activeSourceDir(id: string) {
  const derived = wrappedPdfDir(id)
  const item = await fs.lstat(derived).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!item) return srcDir(id)
  if (!item.isDirectory() || item.isSymbolicLink() ||
      !(await fs.lstat(path.join(derived, 'pdf-source.json')).catch(() => undefined))?.isFile()) {
    throw new Error('原页对照目录异常，已保留所有文件并停止处理。')
  }
  return derived
}
export const buildDir = (id: string) => path.join(paperDir(id), 'build')
export const statePath = (id: string) => path.join(paperDir(id), 'state.json')
export const segmentsPath = (id: string) => path.join(paperDir(id), 'segments.json')
export const pdfPath = (id: string) => path.join(paperDir(id), 'paper.pdf')
export const backupPath = (id: string) => path.join(paperDir(id), 'previous.json')
export const backupSegmentsPath = (id: string) => path.join(paperDir(id), 'previous-segments.json')

export const backupPdfPath = (id: string) => path.join(paperDir(id), 'previous.pdf')
