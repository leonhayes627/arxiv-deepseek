import path from 'node:path'
import { argumentStart, visibleSource } from './lex'

/** A legacy T1 family can point to a bundled TrueType file via a pdfTeX
 * map. TU cannot use that map. Bind only a matching, unambiguous upright
 * shape to the same local file once fontspec has loaded. */
function mappedTrueType(text: string, files: Set<string>, base: string) {
  if (!text.includes('\\pdfmapline') || !text.includes('\\DeclareFontShape') ||
      text.includes('ArxivZhMappedFont') || /\\(?:setsansfont|setmainfont|newfontfamily)\b/.test(text)) return text
  const code = visibleSource(text)
  const maps = new Map<string, { dir: string; file: string } | null>()
  for (const m of code.matchAll(/\\pdfmapline\s*\{\+([a-zA-Z]{1,30})\s+<\s*((?:[a-zA-Z0-9_-]+\/)*)([\w-]+\.ttf)\s+<[\w.-]+\.enc\s*\}/g)) {
    const [, family, dir, file] = m
    const valid = !maps.has(family) && files.has(path.posix.join(base, dir + file)) &&
      files.has(path.posix.join(base, dir + family + '.tfm'))
    maps.set(family, valid ? { dir, file } : null)
  }
  if (!maps.size) return text
  const shape = /^([ \t]*\\DeclareFontShape\{T1\}\{([a-zA-Z]{1,30})\}\{m\}\{n\}\{<->\s*s\s*\*\s*\[1\]\s*([\w/-]+)\}\{\})(?=[ \t]*(?:%[^\n]*)?\r?$)/gm
  return text.replace(shape, (raw, _decl, family: string, metric: string, at: number) => {
    const map = maps.get(family)
    if (!map || metric !== map.dir + family || !code.startsWith(raw, at) ||
        !code.includes('\\DeclareFontFamily{T1}{' + family + '}{}') ||
        code.split('\\DeclareFontShape{T1}{' + family + '}').length !== 2) return raw
    const sans = code.includes('\\renewcommand{\\sfdefault}{' + family + '}')
    const command = sans ? '\\setsansfont' : '\\newfontfamily\\ArxivZhMappedFont' + family
    const options = 'Path=' + (map.dir || './') + ',NFSSFamily=' + family +
      (sans && /(?:^|-)Bold\.ttf$/.test(map.file) ? ',BoldFont=' + map.file : '')
    return raw + '\\AddToHook{begindocument/before}{\\ifdefined\\setsansfont' +
      '\\IfFontExistsTF{[' + map.dir + map.file + ']}{' +
      command + '[' + options + ']{' + map.file + '}}{}\\fi}'
  })
}

// zi4's T1-only default falls back to proportional roman under TU. Use
// the package's matching OpenType files when both shapes are available.
export function unicodeCodeFont(source: string) {
  if (!source.includes('{zi4}')) return source
  const visible = visibleSource(source)
  if (/\\(?:setmonofont|ttdefault)\b/.test(visible)) return source
  const load = /^(?:[ \t]*)\\(?:RequirePackage|usepackage)(?:\[scaled=(0?\.\d{1,3}|1(?:\.0+)?)\])?\{zi4\}(?=[ \t]*(?:%[^\n]*)?\r?$)/gm
  return source.replace(load, (raw, scale, at: number) => {
    if (!visible.startsWith(raw, at) || scale && Number(scale) < 0.5) return raw
    return raw + '\\AddToHook{begindocument/before}{\\ifdefined\\setmonofont' +
      '\\IfFontExistsTF{Inconsolatazi4-Regular.otf}{\\IfFontExistsTF{Inconsolatazi4-Bold.otf}{' +
      '\\setmonofont[Scale=' + (scale || '1') + ',BoldFont=Inconsolatazi4-Bold.otf]{Inconsolatazi4-Regular.otf}' +
      '}{}}{}\\fi}'
  })
}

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
    text = mappedTrueType(unicodeCodeFont(text), known, base)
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
