import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { CACHE_ROOT, paperKey } from './paths'

// The window, a CLI and the source web app may point at the same local
// library. The in-process queue alone cannot tell one writer about another.
const root = path.join(CACHE_ROOT, '_writers')
const lockDir = (id: string) => path.join(root, paperKey(id))
const busy = '另一个应用实例正在处理这篇论文，请在原窗口查看进度。'

async function owner(dir: string) {
  const files = await fs.readdir(dir).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return []
  })
  if (!files.length) return
  const match = /^([1-9]\d{0,9})-[a-f0-9-]{36}$/.exec(files[0])
  if (!match || files.length !== 1 || Number(match[1]) > 0x7fffffff) throw new Error('无法核实写入状态，请先关闭其他实例。')
  const pid = Number(match[1])
  let active = true
  try { process.kill(pid, 0) }
  catch (error) { active = (error as NodeJS.ErrnoException).code !== 'ESRCH' }
  return { active, pid, token: files[0] }
}

export async function writingElsewhere(id: string) {
  const info = await owner(lockDir(id))
  return info?.active && info.pid !== process.pid
}

// Never remove a new writer's directory. Its unique file will make rmdir
// fail even if another contender has already reclaimed our old directory.
async function release(dir: string, token: string) {
  for (let i = 0; i < 4; i++) {
    try {
      await fs.unlink(path.join(dir, token))
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      if (i === 3) return
      await delay(25 * (i + 1))
    }
  }
  await fs.rmdir(dir).catch(() => {})
}

export function acquireWriter(id: string) {
  return claim(lockDir(id), new Error(busy))
}

// Paper directories are hexadecimal. Settings have a separate, short-lived
// lock for the final revision check and atomic save, never for network I/O.
export function acquireSettingsWriter(conflict: Error) {
  return claim(path.join(root, 'settings'), conflict)
}

// The automatic and explicit original-page jobs have different state
// directories. Serialize only identical source bytes of the same edition.
export function acquirePdfWriter(edition: string, digest: string, conflict: Error) {
  return claim(path.join(root, 'pdf-' + paperKey(edition + ':' + digest)), conflict)
}

async function claim(dir: string, conflict: Error) {
  const token = process.pid + '-' + randomUUID()
  await fs.mkdir(root, { recursive: true })
  // Publish a nonempty directory as one rename. A crash cannot strand an
  // anonymous lock between creating the directory and recording its owner.
  const staging = await fs.mkdtemp(path.join(root, 'new-'))
  let held = false
  try {
    await fs.writeFile(path.join(staging, token), '', { flag: 'wx' })
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await owner(dir)
      if (current?.active) throw conflict
      if (current) await release(dir, current.token)
      else await fs.rmdir(dir).catch(() => {})
      try {
        await fs.rename(staging, dir)
        held = true
        return () => release(dir, token)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (!code || !['EEXIST', 'ENOTEMPTY', 'EPERM', 'EBUSY', 'EACCES'].includes(code)) throw error
        await delay(10 * (attempt + 1))
      }
    }
    throw new Error('无法取得写入权限，请关闭其他窗口并检查缓存目录。')
  } finally {
    if (!held) {
      await fs.unlink(path.join(staging, token)).catch(() => {})
      await fs.rmdir(staging).catch(() => {})
    }
  }
}
