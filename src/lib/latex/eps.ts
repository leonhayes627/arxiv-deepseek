import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { toolRoot } from './compile'

const exec = promisify(execFile)
const maxBytes = 64 * 1024 * 1024

/** Resolve legacy EPS explicitly. TeX must never need shell escape. The
 * interpreter only sees a fixed input/output name in a new empty directory.
 * Keep existing PDF assets, and leave unconvertible figures for the normal
 * compile diagnostic (an unused illustration should not block a paper). */
export async function prepareEps(build: string, files: string[], signal?: AbortSignal) {
  signal?.throwIfAborted()
  const candidates = files.filter(file => /\.(?:eps|ps)$/i.test(file) && file.length <= 1024 &&
    !/[\\:\x00-\x1f]|^\/|(?:^|\/)\.{1,2}(?:\/|$)/.test(file))
  const original = { files, converted: 0 }
  if (!candidates.length || process.platform !== 'win32') return original
  const work = await fs.mkdtemp(path.join(path.dirname(build), 'arxiv-eps-'))
  try {
    return await toolRoot(work, async location => {
      if (!location) return original
      const home = path.resolve(work, location, 'tlpkg', 'tlgs')
      const bin = path.join(home, 'bin', 'gswin64c.exe')
      if (!(await fs.stat(bin).catch(() => null))?.isFile()) return original
      const win = process.env.SystemRoot ?? 'C:\\Windows'
      const env: NodeJS.ProcessEnv = {
        NODE_ENV: process.env.NODE_ENV, SystemRoot: win, WINDIR: win, TEMP: work, TMP: work,
        PATH: path.dirname(bin) + ';' + path.join(win, 'System32'),
        GS_LIB: ['Resource/Init', 'lib', 'kanji', 'Resource/Font', 'Resource']
          .map(dir => path.join(home, dir).replaceAll('\\', '/')).join(';'),
      }
      const known = new Set(files.map(f => f.toLowerCase()))
      const rendered = new Map<string, string>()
      const reserved = new Set<string>()
      const until = Date.now() + 120_000
      let cursor = 0
      async function worker() {
        while (cursor < Math.min(400, candidates.length) && Date.now() < until) {
          signal?.throwIfAborted()
          const index = cursor++
          const file = candidates[index]
          const base = file.replace(/\.(?:eps|ps)$/i, '')
          const pdf = base + '.pdf'
          const key = pdf.toLowerCase()
          if (known.has(key) || known.has(base.toLowerCase() + '-eps-converted-to.pdf')) {
            // Prefer the author's PDF version, even with an explicit .eps suffix.
            rendered.set(file, '')
            continue
          }
          if (reserved.has(key)) continue
          reserved.add(key)
          const dir = path.join(work, String(index))
          const input = path.join(build, file)
          try {
            const st = await fs.lstat(input)
            if (!st.isFile() || st.size > maxBytes || st.size < 16) continue
            const source = await fs.readFile(input)
            if (!source.subarray(0, 4096).toString('latin1').trimStart().startsWith('%!PS')) continue
            await fs.mkdir(dir)
            await fs.writeFile(path.join(dir, 'in.eps'), source)
            await exec(bin, ['-P-', '-dSAFER', '-dBATCH', '-dNOPAUSE', '-dEPSCrop', '-q',
              '-sDEVICE=pdfwrite', '-sOutputFile=out.pdf', '-f', 'in.eps'],
            { env, cwd: dir, signal, windowsHide: true, timeout: 20_000, maxBuffer: 128 * 1024 })
            const output = path.join(dir, 'out.pdf')
            const stat = await fs.lstat(output)
            if (!stat.isFile() || stat.size > maxBytes || stat.size < 32) continue
            const fd = await fs.open(output)
            const head = Buffer.alloc(5)
            try { await fd.read(head, 0, 5, 0) } finally { await fd.close() }
            if (head.toString('ascii') !== '%PDF-') continue
            await fs.copyFile(output, path.join(build, pdf), constants.COPYFILE_EXCL)
            rendered.set(file, pdf)
          } catch {
            signal?.throwIfAborted()
          }
        }
      }
      const results = await Promise.allSettled([worker(), worker()])
      signal?.throwIfAborted()
      for (const item of results) if (item.status === 'rejected') throw item.reason
      const added = [...rendered.values()].filter(Boolean)
      return { files: files.filter(file => !rendered.has(file)).concat(added), converted: added.length }
    })
  } finally {
    await fs.rm(work, { force: true, recursive: true, maxRetries: 3 })
  }
}
