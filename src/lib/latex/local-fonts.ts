import path from 'node:path'
import { argumentStart, visibleSource } from './lex'

/** fontspec looks up a family name in the OS. A paper may instead
 * supply a local Regular/Bold pair. Only use an unambiguous, complete
 * pair below the main file's directory. Never install a system font. */
export function localFonts(files: string[], main: string) {
  const unsafe = /(?:^|\/)\.{1,2}(?:\/|$)|^\/|[\\:\0]|\/\//
  if (unsafe.test(main)) return (text: string) => text
  const known = new Set(files.filter(file => !unsafe.test(file)))
  const base = path.posix.dirname(main)
  const candidates = new Map<string, string | null>()
  for (const file of known) {
    const rel = path.posix.relative(base, file)
    const match = /^((?:[a-zA-Z0-9_-]+\/)*)([a-zA-Z][a-zA-Z0-9-]{0,59})-Regular\.(ttf|otf)$/.exec(rel)
    if (!match || !known.has(file.replace('-Regular.', '-Bold.'))) continue
    const [, dir, family, extension] = match
    if (candidates.has(family)) { candidates.set(family, null); continue }
    const options = ['Path=' + (dir || './'), 'Extension=.' + extension, 'UprightFont=*-Regular', 'BoldFont=*-Bold']
    for (const variant of ['Italic', 'BoldItalic']) {
      if (known.has(file.replace('-Regular.', '-' + variant + '.'))) options.push(variant + 'Font=*-' + variant)
    }
    candidates.set(family, options.join(','))
  }
  return (text: string) => {
    if (!candidates.size || !/\\set(?:main|sans|mono)font\b/.test(text)) return text
    const visible = visibleSource(text)
    const plain = /(?<!\\)\\set(?:main|sans|mono)font\s*\{([A-Za-z][A-Za-z0-9-]{0,59})\}(?!\s*\[)/g
    return text.replace(plain, (raw, family: string, at: number) => {
      const options = candidates.get(family)
      if (!options || !visible.startsWith(raw, at) || visible[argumentStart(visible, at + raw.length)] === '[') return raw
      return raw.replace('{', '[' + options + ']{')
    })
  }
}
