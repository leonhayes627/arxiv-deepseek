import type { Segment } from '../types'
import { readBraceGroup, visibleSource } from './lex'

// The engine supplies break points between adjacent CJK characters. A run
// of Latin identifiers separated by ideographic commas can still be one
// unbreakable box. Change only the typeset copy of translated prose.
export function pdftexProse(row: Segment, value: string) {
  // A comma in inline math normally prohibits a line break. In a long
  // list of coordinate pairs, break only between complete pairs. Respect
  // grouped delimiters and keep all signs, values, and spacing commands.
  if (value.includes('),') && value.includes('\\,')) {
    for (const token of row.tokens) {
      if (token.kind !== 'math' || !/^(?:\\\(|\$[^$])/.test(token.raw) ||
          /\\(?:left|right|begin|end)\b/.test(token.raw) || token.raw.length > 4096) continue
      const point = /\(\s*-?\d+\s*,\s*\\,\s*-?\d+\s*\),\s*\\,\s*(?=\(\s*-?\d+\s*,\s*\\,)/g
      if ((token.raw.match(point)?.length ?? 0) < 4) continue
      value = value.replaceAll(token.raw, () => token.raw.replace(point, '$&\\allowbreak{}'))
    }
  }
  // Legacy cached prose may leave a loose Latin accent on a translated
  // ideograph. Keep the complete glyph and change only the PDF copy.
  if (row.tokens.some(t => t.kind === 'cmd' && /^\\['"\x60^~.]$/.test(t.raw))) {
    const visible = visibleSource(value)
    value = value.replace(/(?<!\\)\\['"\x60^~.](?=\p{Script=Han})/gu,
      (raw, index: number) => visible[index] === '\\' ? '' : raw)
  }
  if (!value.includes('、')) return value
  if (!row.reviewed && row.origLatex) value = restoreContacts(row.origLatex, value)
  if (!value.includes('、')) return value
  const visible = visibleSource(value)
  const protectedSpans: [number, number][] = []
  const fields = /\\(?:url|nolinkurl|href|label|ref|eqref|pageref|cite\w*|input|include|includegraphics|texttt|path|verb|code|lstinline|operatorname|ensuremath|detokenize|textsf|ttfamily)\*?\s*(?:\[[^\]\n]*\]\s*)?(?=\{)/g
  for (let m; (m = fields.exec(visible));) {
    const field = readBraceGroup(visible, fields.lastIndex)
    if (!field || visible[field.ce] !== '}') return value
    protectedSpans.push([m.index, field.end])
    fields.lastIndex = field.end
  }
  // Math, references, opaque commands and code were already protected by
  // the scanner. Their original spelling may occur more than once.
  for (const token of row.tokens) {
    if (!token.raw.includes('、')) continue
    let i = 0
    while ((i = value.indexOf(token.raw, i)) !== -1) {
      if (protectedSpans.length >= 2048) return value
      protectedSpans.push([i, i + token.raw.length])
      i += token.raw.length
    }
  }
  return value.replace(/(?<=[A-Za-z0-9}])、(?=[A-Za-z0-9]|\\(?:texttt|textbf|emph|mbox|textsf)\{)/gu,
    (comma, i: number) => visible[i] === '、' && !protectedSpans.some(([start, end]) => start <= i && i < end)
      ? '、\\allowbreak{}' : comma)
}

// Older cached translations localized commas inside a grouped address and
// between boxed names. Restore only a byte-for-byte match modulo separator
// punctuation. Intentional edits, new names and other prose stay intact.
function restoreContacts(source: string, value: string) {
  if (!source.includes('@') && !source.includes('\\mbox{')) return value
  const emails = /\\texttt\{\\\{[\w.+-]+(?:,\s*[\w.+-]+)+\\\}@[\w.-]+\.[A-Za-z]{2,}\}/g
  for (const m of source.matchAll(emails)) {
    const address = m[0], localized = address.replace(/,\s*/g, '、')
    if (value.includes(localized) && value.indexOf(localized) === value.lastIndexOf(localized)) {
      value = value.replace(localized, () => address)
    }
  }
  const names = /\\mbox\{[^{}\r\n]+\}(?:,\s*\\mbox\{[^{}\r\n]+\}){2,}/g
  for (const m of source.matchAll(names)) {
    const list = m[0], localized = list.replace(/\},\s*(?=\\mbox\{)/g, '}、')
    if (value.includes(localized)) value = value.replace(localized, () => list)
  }
  return value
}
