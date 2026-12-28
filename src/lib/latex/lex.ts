export function readBraceGroup(src: string, i: number): { cs: number; ce: number; end: number } | null {
  if (src[i] !== '{') return null
  let depth = 1
  let j = i + 1
  const cs = j
  while (j < src.length) {
    const c = src[j]
    if (c === '\\') {
      j += 2
      continue
    }
    if (c === '%') {
      const nl = src.indexOf('\n', j)
      if (nl < 0) return { cs, ce: src.length, end: src.length }
      j = nl + 1
      continue
    }
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return { cs, ce: j, end: j + 1 }
    }
    j++
  }
  return { cs, ce: src.length, end: src.length }
}

export function skipSpaces(src: string, i: number) {
  while (i < src.length && /[ \t\r\n]/.test(src[i])) i++
  return i
}

/** TeX ignores the rest of a commented line, including its line break.
 * Only advance past this space if a required argument actually follows. */
export function argumentStart(src: string, start: number) {
  let i = skipSpaces(src, start)
  while (src[i] === '%') {
    const nl = src.indexOf('\n', i)
    if (nl < 0) return src.length
    i = skipSpaces(src, nl + 1)
  }
  return i
}

/** In verbatim input, percent is literal. A malformed inline snippet
 * should never swallow subsequent paragraphs or sections. */
export function readCode(src: string, start: number, braced = true) {
  const left = src[start]
  let depth = 1
  for (let i = start + 1; i < src.length && src[i] !== '\n'; i++) {
    if (left !== '{' || !braced) {
      if (src[i] === left) return i + 1
    } else if (src[i] === '{') depth++
    else if (src[i] === '}' && --depth === 0) return i + 1
  }
  return start
}

export function readOptional(src: string, i: number, left = '[', right = ']'): number | null {
  if (src[i] !== left) return null
  let depth = 1
  let j = i + 1
  while (j < src.length) {
    const c = src[j]
    if (c === '\\') {
      j += 2
      continue
    }
    if (c === '{') {
      const group = readBraceGroup(src, j)!
      if (src[group.ce] !== '}') return null
      j = group.end
      continue
    }
    if (c === '%') {
      const nl = src.indexOf('\n', j)
      if (nl < 0) return null
      j = nl + 1
      continue
    }
    if (c === left) depth++
    else if (c === right) {
      depth--
      if (depth === 0) return j + 1
    }
    j++
  }
  return null
}

/** Hide comments and literal code without changing any offsets. A sample
 * in a listing must never turn into an active package, a figure or a macro.
 * Skip escaped backslashes and percents. A bad inline command is bounded
 * by its line and cannot obscure the rest of the document. */
export function visibleSource(source: string): string {
  return maskCode(source)
}

/** Positions of complete, literal verbatim blocks outside code samples,
 * comments and inline verb commands. The content itself is never parsed. */
export function plainVerbatim(source: string) {
  const blocks: { start: number; end: number }[] = []
  if (source.includes('verbatim')) maskCode(source, (start, end) => blocks.push({ start, end }))
  return blocks
}

function maskCode(source: string, onVerbatim?: (start: number, end: number) => void) {
  const special = /\\begin\s*\{(verbatim\*?|[BL]?Verbatim\*?|lstlisting|minted|alltt|comment|filecontents\*?|tcblisting|luacode\*?)\}|\\(verb\*?|lstinline\*?|mintinline|mint)(?![A-Za-z@])|\\[\s\S]|%[^\n]*/g
  let start = 0, out = ''
  let m: RegExpExecArray | null
  while ((m = special.exec(source))) {
    let end = special.lastIndex
    if (m[1]) {
      const close = new RegExp('\\\\end\\s*\\{' + m[1].replace('*', '\\*') + '\\}', 'g')
      close.lastIndex = end
      if (close.test(source)) {
        end = close.lastIndex
        if (m[1] === 'verbatim') onVerbatim?.(m.index, end)
      } else end = source.length
    } else if (m[2]) {
      let code = end
      if (!m[2].startsWith('verb')) {
        code = skipSpaces(source, code)
        if (source[code] === '[') code = skipSpaces(source, readOptional(source, code) ?? code)
        if (m[2].startsWith('mint')) {
          const language = readBraceGroup(source, code)
          if (!language || source[language.ce] !== '}') continue
          code = skipSpaces(source, language.end)
        }
      }
      if (!source[code] || /\s/.test(source[code])) continue
      end = readCode(source, code, !m[2].startsWith('verb'))
      if (end <= code) continue
    } else if (m[0][0] !== '%') continue
    out += source.slice(start, m.index) + source.slice(m.index, end).replace(/[^\n\r]/g, ' ')
    special.lastIndex = start = end
  }
  return start ? out + source.slice(start) : source
}

/** Some submissions keep a separate document start in each publisher
 * branch. TeX must see the layout hooks regardless of the active branch.
 * Inserting definitions inside an argument also breaks parameter tokens. */
export function documentStart(tex: string) {
  const masked = visibleSource(tex)
  const begin = /\\begin\s*\{document\}/.exec(masked)
  if (!begin) return -1
  for (const c of masked.matchAll(/\\(?:ifthenelse|IfFileExists|IfBooleanTF)\b/g)) {
    if (c.index >= begin.index) break
    let pos = c.index + c[0].length
    for (let n = 0; n < 3; n++) {
      const group = readBraceGroup(masked, skipSpaces(masked, pos))
      if (!group || masked[group.ce] !== '}') break
      if (n > 0 && group.cs <= begin.index && begin.index < group.ce) return c.index
      pos = group.end
    }
  }
  return begin.index
}
