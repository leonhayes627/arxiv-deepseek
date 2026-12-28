import fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export async function ensureDir(p: string) {
  await fs.mkdir(p, { recursive: true })
}

/**
 * 按路径串行化。并发写同一文件必须排队，否则 rename 会互相踩踏，
 * 表现为莫名其妙的 EPERM / ENOENT。
 */
const chains = new Map<string, Promise<unknown>>()

function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  const pending = run.catch(() => undefined)
  chains.set(key, pending)
  void pending.then(() => {
    if (chains.get(key) === pending) chains.delete(key)
  })
  return run
}

let tmpSeq = 0

// Windows 读取器或文件索引器可能暂时占用目标。只重试同一次本地操作，
// 不重新执行翻译、编译或下载。等待期间始终保留上一份完整文件。
async function retryFileAccess<T>(operation: () => Promise<T>) {
  const delays = [20, 45, 90, 180, 320, 500]
  for (let i = 0; ; i++) {
    try {
      return await operation()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (!code || !['EPERM', 'EBUSY', 'EACCES'].includes(code) || i >= delays.length) throw error
      await delay(delays[i])
    }
  }
}

// An open file on Windows can prevent a writer from replacing that name.
// Read through a short-lived hard link so a slow response retains its bytes
// without pinning the published path. No copy of a large PDF is required.
export async function openPublishedFile(file: string) {
  const read = (name: string) => retryFileAccess(() => fs.open(name, 'r'))
  if (process.platform !== 'win32') return read(file)
  const alias = file + '.' + randomUUID() + '.view'
  try { await fs.link(file, alias) }
  catch { return read(file) } // read-only cache or a volume without hard links
  const unlink = () => retryFileAccess(() => fs.unlink(alias))
  let handle
  try { handle = await read(alias) }
  catch (error) {
    await unlink().catch(() => {})
    throw error
  }
  try {
    await unlink()
    return handle
  } catch {
    // Some file systems can remove the alias only after the reader closes.
    await handle.close()
    await unlink().catch(() => {})
    return read(file)
  }
}

export function renameWithRetry(from: string, to: string) {
  return retryFileAccess(() => fs.rename(from, to))
}

async function publishFile(p: string, create: (tmp: string) => Promise<void>) {
  return serialize(p, async () => {
    await ensureDir(path.dirname(p))
    const tmp = `${p}.${process.pid}-${Date.now().toString(36)}-${tmpSeq++}.tmp`
    try {
      await create(tmp)
      await renameWithRetry(tmp, p)
    } catch (e) {
      await retryFileAccess(() => fs.rm(tmp, { force: true })).catch(() => undefined)
      throw e
    }
  })
}

export function writeFileAtomic(p: string, data: string | Buffer) {
  return publishFile(p, tmp => fs.writeFile(tmp, data, { mode: 0o600 }))
}

export function copyFileAtomic(from: string, to: string) {
  return publishFile(to, tmp => retryFileAccess(() => fs.copyFile(from, tmp)))
}

export async function writeJson(p: string, data: unknown) {
  await writeFileAtomic(p, JSON.stringify(data))
}

export async function readJson<T>(p: string, fallback: T, strict = false): Promise<T> {
  try {
    return JSON.parse(await retryFileAccess(() => fs.readFile(p, 'utf8'))) as T
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('无法读取本地 ' + path.basename(p) + '。为避免覆盖已有记录或重复计费，本次操作已停止。')
    }
    return fallback
  }
}

export async function exists(p: string) {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

/**
 * 逐文件删除，不用 fs.rm(recursive)。
 * 原因：批量递归删除在部分环境会被安全策略拦截，Windows 上也容易因句柄占用整批失败。
 */
export async function rmrf(p: string) {
  let stat
  try {
    stat = await fs.lstat(p)
  } catch {
    return
  }

  if (!stat.isDirectory()) {
    await fs.rm(p, { force: true }).catch(() => undefined)
    return
  }

  const walk = async (dir: string) => {
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        await walk(full)
      } else {
        await fs.rm(full, { force: true, maxRetries: 2, retryDelay: 50 }).catch(() => undefined)
      }
    }
    await fs.rmdir(dir).catch(() => undefined)
  }

  await walk(p)
}

/** 递归复制目录（跳过符号链接，避免 arXiv 包里的陷阱） */
export async function copyDir(src: string, dest: string, filter?: (rel: string) => boolean) {
  await ensureDir(dest)
  const entries = await retryFileAccess(() => fs.readdir(src, { withFileTypes: true }))
  for (const e of entries) {
    const from = path.join(src, e.name)
    const to = path.join(dest, e.name)
    const rel = path.relative(src, from)
    if (filter && !filter(rel)) continue
    if (e.isSymbolicLink()) continue
    if (e.isDirectory()) {
      await copyDir(from, to, filter)
    } else if (e.isFile()) {
      await retryFileAccess(() => fs.copyFile(from, to))
    }
  }
}

/** 递归列出文件（返回相对路径，统一用 / 分隔） */
export async function listFiles(root: string, rel = ''): Promise<string[]> {
  const out: string[] = []
  const entries = await retryFileAccess(() => fs.readdir(path.join(root, rel), { withFileTypes: true }))
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) out.push(...(await listFiles(root, r)))
    else if (e.isFile()) out.push(r)
  }
  return out
}
