import crypto from 'node:crypto'
import os from 'node:os'
import { realpathSync } from 'node:fs'
import path from 'node:path'

/**
 * 缓存根目录。
 *
 * 实测 MiKTeX 25.12 在含中文的 Windows 路径下编译正常，所以默认放在项目内，
 * 好处是自包含、可写、用户容易检查和清理。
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
export const buildDir = (id: string) => path.join(paperDir(id), 'build')
export const statePath = (id: string) => path.join(paperDir(id), 'state.json')
export const segmentsPath = (id: string) => path.join(paperDir(id), 'segments.json')
export const pdfPath = (id: string) => path.join(paperDir(id), 'paper.pdf')
export const backupPath = (id: string) => path.join(paperDir(id), 'previous.json')
export const backupSegmentsPath = (id: string) => path.join(paperDir(id), 'previous-segments.json')

export const backupPdfPath = (id: string) => path.join(paperDir(id), 'previous.pdf')
