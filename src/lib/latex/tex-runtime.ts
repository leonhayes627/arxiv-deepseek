import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

// Removed or emulated in sanitizePreamble. These do not need to be
// installed in the runtime for a source-based translation.
export const DROP_PACKAGES = ['CJK', 'CJKutf8', 'auto-pst-pdf', 'pst-pdf', 'minted']

export function privateRoot(): string | undefined {
  const selected = process.env.ARXIV_PDFTEX_ROOT
  if (selected) return path.resolve(selected)
  if (process.env.HJFY_BIN) return
  const prepared = path.resolve('.cache', '_desktop', 'pdftex')
  if (existsSync(path.join(prepared, 'texmf.cnf'))) return prepared
}

let catalog: { file: string; size: number; modified: number; files: ReadonlySet<string> } | undefined

/** Only use the bundled, indexed distribution. A system installation or
 * custom tree can resolve files outside this index. Missing or incomplete
 * metadata is never evidence that a paper cannot be compiled. */
export async function bundledTexFiles(): Promise<ReadonlySet<string> | undefined> {
  const root = privateRoot()
  if (!root || process.env.ARXIV_TEXMF) return
  const file = path.join(root, 'texmf-dist', 'ls-R')
  try {
    const stat = await fs.stat(file)
    if (!stat.isFile() || stat.size > 8_000_000) return
    if (catalog?.file === file && catalog.size === stat.size && catalog.modified === stat.mtimeMs) return catalog.files
    await Promise.all(['texmf.cnf', 'texmf-var/web2c/pdftex/pdflatex.fmt'].map(f => fs.access(path.join(root, f))))
    const listing = await fs.readFile(file, 'utf8')
    if (!listing.startsWith('% ls-R -- filename database for kpathsea')) return
    const files = new Set<string>()
    for (const line of listing.split(/\r?\n/)) {
      if (/^[\w.-]+\.(?:cls|sty)$/i.test(line)) files.add(line.toLowerCase())
    }
    if (!['article.cls', 'graphicx.sty', 'amsmath.sty', 'hyperref.sty'].every(name => files.has(name))) return
    catalog = { file, size: stat.size, modified: stat.mtimeMs, files }
    return files
  } catch { return }
}
