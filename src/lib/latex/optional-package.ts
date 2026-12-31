import { documentStart, visibleSource } from './lex'

// Only accept natbib's own numeric fallback at the end of an aux read.
// Undefined citations or ordinary author/year warnings are not a trigger.
export function needsNumericCitations(log: string) {
  return /Package natbib Error:\s*Bibliography not compatible with author-year\s+citations\./.test(log) &&
    /\\NAT@force@numbers\b/.test(log) && /Press <return> to continue in numerical citation style/.test(log)
}

export function numericCitations(source: string) {
  const at = documentStart(source)
  if (at < 0) return source
  const setup = '\\makeatletter\\@ifpackageloaded{natbib}{\\setcitestyle{numbers}}{}\\makeatother\n'
  if (source.slice(0, at).endsWith(setup)) return source
  return source.slice(0, at) + setup + source.slice(at)
}

/** Triggered only by an actual version error. A recent nicematrix can
 * require a newer LaTeX format than a working XeTeX installation. */
export function niceMatrixVersionError(log: string) {
  const unwrapped = log.replace(/\r?\n\(nicematrix\)\s*/g, ' ')
  return /(?:Critical\s+)?Package\s+nicematrix\s+Error:\s+Your\s+(?:LaTeX\s+release|version\s+of\s+['`]?array['`]?)\s+is\s+too\s+old/i.test(unwrapped)
}

// Limit removal to simple, option-free, explicit dependencies. Preserve
// comments, line numbers and other packages, including their load order.
export function omitNiceMatrixDeclaration(source: string) {
  if (!source.includes('nicematrix')) return source
  const masked = visibleSource(source)
  let out = '', cursor = 0
  const packages = /(?<!\\)\\(?:RequirePackage|usepackage)\s*\{([a-zA-Z0-9._,\s-]+)\}(?!\s*\[)/g
  for (const m of masked.matchAll(packages)) {
    const parts = m[1].split(',')
    const names = parts.map(s => s.trim())
    if (!names.includes('nicematrix') || names.some(s => !/^[\w.-]+$/.test(s))) continue
    const end = m.index + m[0].length
    // Work on offsets in the masked copy. Never reconstruct a whole line:
    // package lists often have comments (including commas) between names.
    const drop = new Set<number>()
    const start = m[0].indexOf('{') + 1
    let pos = start, kept = false
    for (const [i, part] of parts.entries()) {
      const remove = names[i] === 'nicematrix'
      if (i && (!kept || remove)) drop.add(pos - 1)
      if (remove) {
        const index = pos + part.indexOf(names[i])
        for (let j = 0; j < names[i].length; j++) drop.add(index + j)
      } else kept = true
      pos += part.length + 1
    }
    if (!kept) {
      for (let i = 0; i < start; i++) if (!/\s/.test(m[0][i])) drop.add(i)
      drop.add(m[0].length - 1)
    }
    const raw = source.slice(m.index, end)
    out += source.slice(cursor, m.index) + raw.split('').filter((_, i) => !drop.has(i)).join('')
    cursor = end
  }
  return out + source.slice(cursor)
}

/** Check all supplied source units first. When the package is used, let
 * the original dependency stand and report the incompatible installation. */
export function canOmitNiceMatrix(sources: Iterable<string>) {
  let found = false
  for (const source of sources) {
    const changed = omitNiceMatrixDeclaration(source)
    if (changed !== source) found = true
    // filecontents is literal during the first read, but the generated
    // file can subsequently be loaded by the paper as real TeX.
    const code = visibleSource(changed.replace(/\\begin\s*\{filecontents\*?\}/g, '\\begin{generatedfile}'))
    if (/nicematrix|Nice(?:Tabular|Matrix|Array)|TabularNote|\\(?:tabularnote|Block|SubMatrix|CodeBefore|CodeAfter|RowStyle|RowColor|ColumnColor|RectangleColor|Body|Cdots|Ldots|Vdots|Ddots|Iddots|iddots|Hdotsfor|Vdotsfor|OnlyMainNiceMatrix)\b/.test(code)) return false
  }
  return found
}

// Only retry after Babel itself reports an unavailable secondary Latin
// option. English must still be the default. Never discard a language
// selected by an environment, a macro or a supplied supporting file.
export function omitSecondaryLatin(source: string) {
  if (!source.includes('babel') || !source.includes('latin')) return source
  const visible = visibleSource(source)
  return source.replace(/(?<!\\)\\(?:RequirePackage|usepackage)[ \t]*\[[ \t]*latin[ \t]*,[ \t]*english[ \t]*\][ \t]*\{babel\}/g,
    (raw, index: number) => visible.startsWith(raw, index) ? raw.replace(/latin[ \t]*,[ \t]*/, '') : raw)
}

export function canOmitSecondaryLatin(sources: Iterable<string>) {
  let found = false
  for (const source of sources) {
    const changed = omitSecondaryLatin(source)
    if (changed !== source) found = true
    const code = visibleSource(changed.replace(/\\begin\s*\{filecontents\*?\}/g, '\\begin{generatedfile}'))
    if (/\\(?:selectlanguage|foreignlanguage|babelprovide|babeltags|babelhyphenation|setotherlanguage|setmainlanguage|PassOptionsToPackage\s*\{[^{}]*latin|[a-zA-Z@]*latin[a-zA-Z@]*)\b|\\(?:begin|end)\s*\{(?:otherlanguage\*?|latin)\}|[\[{,]\s*latin\s*[\]},]/i.test(code)) return false
  }
  return found
}
