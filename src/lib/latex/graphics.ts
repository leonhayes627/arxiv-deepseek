import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { compilerEnv, resolveBin } from './compile'
import { readBraceGroup, readOptional, skipSpaces, visibleSource } from './lex'

/** arXiv sometimes ships converted graphics but leaves explicit EPS
 * extensions in the TeX. Resolve only literal paths inside the supplied
 * file list. No directory-wide basename search and no shell conversion. */
export function graphicResolver(files: string[], main: string, root: string) {
  const known = new Set(files)
  const base = path.posix.dirname(main)
  const paths = new Set<string>([base])
  for (const m of visibleSource(root).matchAll(/\\graphicspath\s*\{((?:\s*\{[^{}\\#%\n]*\}\s*)+)\}/g)) {
    for (const folder of m[1].matchAll(/\{([^{}]+)\}/g)) {
      const rel = folder[1].trim()
      if (!rel || /^(?:\/|[A-Za-z]:)/.test(rel)) continue
      const dir = path.posix.join(base, rel)
      if (dir !== '..' && !dir.startsWith('../')) paths.add(dir)
    }
  }
  const folders = [...paths]
  const present = (name: string) => folders.some(folder => known.has(path.posix.join(folder, name)))
  // A file reference which works on Windows can fail on Linux (or when
  // exact case is required by a graphics driver). Never guess between two
  // variants, or use a matching basename outside the declared directories.
  const folded = new Map<string, string | null>()
  const picture = /\.(?:pdf|png|jpe?g|mps|eps|ps)$/i
  for (const file of known) {
    if (!picture.test(file) || /[\\{}%#:$\n\r]|^\/|(?:^|\/)\.\.(?:\/|$)/.test(file)) continue
    const key = file.toLowerCase()
    folded.set(key, folded.has(key) ? null : file)
  }
  function exactCase(name: string) {
    const options = picture.test(name) ? [name] :
      ['.pdf', '.png', '.jpg', '.jpeg'].map(ext => name + ext)
    let match: string | undefined, selected: string | undefined
    for (const folder of folders) {
      for (const option of options) {
        const request = path.posix.join(folder, option)
        if (known.has(request)) return
        const file = folded.get(request.toLowerCase())
        if (file === null || (file && selected && file !== selected)) return null
        if (file === undefined) continue
        const relative = path.posix.relative(folder, file)
        const target = relative.startsWith('../') ? path.posix.relative(base, file) : relative
        if (target.startsWith('../') || (match && match !== target)) return null
        selected = file
        match = target
      }
    }
    return match
  }
  return (source: string) => {
    if (!source.includes('\\includegraphics') && !source.includes('\\plotone')) return { text: source, count: 0 }
    const masked = visibleSource(source)
    let count = 0, text = '', cursor = 0
    for (const m of masked.matchAll(/(?<!\\)\\(?:includegraphics|plotone)\b\*?/g)) {
      let i = skipSpaces(masked, m.index + m[0].length)
      for (let j = 0; j < 2 && masked[i] === '['; j++) i = skipSpaces(masked, readOptional(masked, i) ?? i)
      const group = readBraceGroup(masked, i)
      if (!group || masked[group.ce] !== '}' || group.cs < cursor) continue
      const raw = source.slice(group.cs, group.ce)
      const name = raw.trim()
      if (!name || name.length > 1024 || /[\\{}%#:$\n\r]|^\/|(?:^|\/)\.\.(?:\/|$)/.test(name) || present(name)) continue
      let resolved = exactCase(name)
      if (resolved === null) continue
      if (!resolved && /\.(?:eps|ps)$/i.test(name)) {
        const stem = name.replace(/\.(?:eps|ps)$/i, '')
        const alternatives = [stem + '.pdf', stem + '-eps-converted-to.pdf']
        resolved = alternatives.find(present) ?? exactCase(alternatives[0]) ?? exactCase(alternatives[1])
      }
      if (!resolved) continue
      text += source.slice(cursor, group.cs) + raw.replace(name, resolved)
      cursor = group.ce
      count++
    }
    return { text: text + source.slice(cursor), count }
  }
}

type Size = { width: number; height: number }

/** Old drafts sometimes leave a raster bounding box (in pixels) on a
 * replacement PDF. The result is a tiny picture in one corner of a large
 * blank area. Require the same aspect ratio, an origin of (0,0), and a
 * large mismatch in both directions. Never touch intentional cropping. */
export async function fitPdfBoxes(source: string, measure: (name: string) => Promise<Size | undefined>) {
  if (!source.includes('bb') || !source.includes('\\includegraphics')) return { text: source, count: 0 }
  const visible = visibleSource(source)
  const pattern = /\\includegraphics[ \t]*\[([^\r\n\]%]{1,512})\][ \t]*\{([\w .()/+-]{1,512}\.pdf)\}/gi
  let text = '', cursor = 0, count = 0
  for (const m of source.matchAll(pattern)) {
    if (visible[m.index] !== '\\' || source[m.index - 1] === '\\' || /(^\/|(?:^|\/)\.\.(?:\/|$))/.test(m[2])) continue
    const opts = m[1].split(',')
    const boxes = opts.filter(opt => /^\s*bb\s*=/.test(opt))
    const box = /^\s*bb\s*=\s*0\s+0\s+(\d{1,5}(?:\.\d+)?)\s+(\d{1,5}(?:\.\d+)?)\s*$/.exec(boxes[0] ?? '')
    if (boxes.length !== 1 || !box) continue
    const rest = opts.filter(opt => opt !== boxes[0])
    if (!rest.every(opt => /^\s*width\s*=\s*(?:[\d.]+\s*)?\\(?:line|text|column)width\s*$/.test(opt))) continue
    const actual = await measure(m[2])
    if (!actual || !(actual.width > 0 && actual.height > 0)) continue
    const x = Number(box[1]) / actual.width, y = Number(box[2]) / actual.height
    if (Math.min(x, y) < 1.5 || Math.abs(x / y - 1) > .03) continue
    const start = m.index + m[0].indexOf('[')
    text += source.slice(cursor, start) + (rest.length ? '[' + rest.join(',') + ']' : '')
    cursor = start + m[1].length + 2
    count++
  }
  return { text: text + source.slice(cursor), count }
}

export function pdfBoxResolver(build: string, files: string[], main: string, signal?: AbortSignal) {
  const known = new Set(files)
  const sizes = new Map<string, Size | undefined>()
  const base = path.posix.dirname(main)
  let tool: string | undefined
  return (source: string) => fitPdfBoxes(source, async name => {
    const file = path.posix.join(base, name)
    if (!known.has(file) || sizes.has(file) || sizes.size >= 48) return sizes.get(file)
    sizes.set(file, undefined)
    tool ??= resolveBin('pdfinfo')
    if (!tool) return
    signal?.throwIfAborted()
    try {
      const { stdout } = await promisify(execFile)(tool, ['-box', '-f', '1', '-l', '1', path.resolve(build, file)],
        { windowsHide: true, env: compilerEnv(tool), signal, timeout: 3000, maxBuffer: 65536 })
      const box = /^Page +1 CropBox: +0(?:\.0+)? +0(?:\.0+)? +([\d.]+) +([\d.]+)\s*$/m.exec(stdout)
      if (!box || !/^Page +1 rot: +0\s*$/m.test(stdout)) return
      const size = { width: Number(box[1]), height: Number(box[2]) }
      sizes.set(file, size)
      return size
    } catch { signal?.throwIfAborted() }
  })
}
