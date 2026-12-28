import { activeSource } from './inputs'
import { readBraceGroup, readOptional, skipSpaces } from './lex'

const customized = /\\(?:pdf)?pxdimen(?![A-Za-z@])/
const pixel = /^([+-]?(?:\d{1,5}(?:\.\d{0,8})?|\.\d{1,8}))[ \t]*px$/
const coordinate = /^[+-]?(?:\d{1,5}(?:\.\d{0,8})?|\.\d{1,8})(?:px|bp|pt|pc|in|mm|cm|dd|cc|sp|em|ex)?$/

// LuaTeX uses the current px dimension, which an author can change. Its
// default is a dimension register holding 1bp: 360 times that register
// differs from the single literal 360bp by several hundred scaled points.
// Braced macro arguments preserve the spaces separating crop coordinates.
export function graphicPixelSupport(main: string) {
  const native = '\\providecommand{\\ArxivZhGraphicPx}[1]{#1px}'
  if (customized.test(main)) return native
  return '\\ifdefined\\XeTeXversion\\providecommand{\\ArxivZhGraphicPx}[1]{#1\\dimexpr1bp\\relax}' +
    '\\else' + native + '\\fi{}'
}

function dimension(key: string, value: string, raw: string) {
  if (/^(?:width|height|totalheight)$/.test(key)) {
    const unit = pixel.exec(value)
    return unit && raw === value ? '\\ArxivZhGraphicPx{' + unit[1] + '}' : raw
  }
  const fields = value.split(/\s+/)
  if (fields.length !== 4 || !fields.every(v => coordinate.test(v))) return raw
  // The mask can contain a commented-out coordinate between real ones.
  // Rewrite by offset, leaving the comment and its line break intact.
  let cursor = 0, result = ''
  for (const token of value.matchAll(/\S+/g)) {
    const px = pixel.exec(token[0])
    if (!px || !raw.startsWith(token[0], token.index)) continue
    result += raw.slice(cursor, token.index) + '\\ArxivZhGraphicPx{' + px[1] + '}'
    cursor = token.index + token[0].length
  }
  return result + raw.slice(cursor)
}

/** Rewrite literal dimensions in graphicx options only. In particular,
 * 224px may be part of a model, filename, citation key or code sample.
 * A macro can still forward the filename while fixing the crop itself. */
export function graphicPixels(source: string) {
  if (!source.includes('px') || !source.includes('\\includegraphics')) return source
  const text = activeSource(source)
  if (customized.test(text)) return source
  const command = /\\([A-Za-z@]+|.)/g
  const out: string[] = []
  let cursor = 0
  for (let m; (m = command.exec(text));) {
    if (/^(?:detokenize|url|nolinkurl|path)$/.test(m[1])) {
      const g = readBraceGroup(text, skipSpaces(text, command.lastIndex))
      if (g) command.lastIndex = g.end
      continue
    }
    if (m[1] !== 'includegraphics' || /\\(?:string|noexpand)\s*$/.test(text.slice(Math.max(0, m.index - 32), m.index))) continue
    let at = skipSpaces(text, command.lastIndex)
    if (text[at] === '*') at = skipSpaces(text, at + 1)
    if (text[at] !== '[') continue
    const chunk = text.slice(at, at + 8192)
    const end = readOptional(chunk, 0)
    if (!end) continue
    const pathAt = skipSpaces(text, at + end)
    const file = readBraceGroup(text.slice(pathAt, pathAt + 4096), 0)
    if (!file || text[pathAt + file.ce] !== '}') continue
    command.lastIndex = pathAt + file.end
    const options = chunk.slice(1, end - 1)
    if (!options.includes('px')) continue
    let start = 0
    for (let i = 0; i <= options.length; i++) {
      if (options[i] === '\\') { i++; continue }
      if (options[i] === '{') {
        const group = readBraceGroup(options, i)
        if (!group) break
        i = group.end - 1
        continue
      }
      if (i !== options.length && options[i] !== ',') continue
      const entry = options.slice(start, i)
      const offset = at + 1 + start
      start = i + 1
      const field = /^\s*(width|height|totalheight|trim|viewport|bb)\s*=/.exec(entry)
      if (!field) continue
      let first = skipSpaces(entry, field[0].length)
      let last = entry.trimEnd().length
      if (entry[first] === '{') {
        if (entry[last - 1] !== '}') continue
        first = skipSpaces(entry, first + 1)
        last = entry.slice(0, last - 1).trimEnd().length
      }
      const value = entry.slice(first, last)
      const pos = offset + first
      const raw = source.slice(pos, pos + value.length)
      const replacement = dimension(field[1], value, raw)
      if (replacement === raw) continue
      out.push(source.slice(cursor, pos), replacement)
      cursor = pos + value.length
    }
  }
  if (!cursor) return source
  return out.join('') + source.slice(cursor)
}
