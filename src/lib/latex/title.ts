import { argumentStart, readBraceGroup, readOptional } from './lex'
import { mathBoundary } from './math-delimiters'

// Titles are shown on one line in the library. Never normalize a matrix row
// separator, a TeX group, or spacing inside a formula in the process.
function outsideMath(input: string, convert: (text: string) => string) {
  let out = '', from = 0
  for (let i = 0; i < input.length; i++) {
    if (input[i] === '\\' && !['(', '['].includes(input[i + 1])) { i++; continue }
    if (input[i] !== '$' && input[i] !== '\\') continue
    const { close, end } = mathBoundary(input, i)
    if (close < 0) break
    out += convert(input.slice(from, i)) + input.slice(i, end)
    from = end
    i = end - 1
  }
  return (out + convert(input.slice(from))).trim()
}

function oneLine(text: string) {
  return text.replace(/\\\\\*?(?:[ \t]*\[\s*[+-]?(?:\d*\.)?\d+\s*(?:pt|bp|cm|mm|in|em|ex)\s*\])?/g, ' ')
    .replace(/\\(?:centering|bfseries|itshape|sffamily|rmfamily|bf|it|sc|large|Large|LARGE|small|huge|Huge|normalsize|boldmath|newline|linebreak|par)\b|\\ /g, ' ')
    .replace(/(?<=\p{L})~(?=[\p{L}\d])/gu, ' ')
    .replace(/\s+/g, ' ')
}

// Old records can still contain the author's line breaks. Format a copy
// without changing the cached title used to validate a resumed request.
export function displayTitle(text: string) {
  return outsideMath(text, oneLine)
}

// Skip only complete, balanced notes or layout arguments in the source.
// In particular, keep a raisebox's second argument (its actual contents).
function withoutDecorations(text: string) {
  const command = /\$|\\(?:[\\$[(]|(?:thanks|footnote(?:text)?|[vh]space|color|textcolor|raisebox|includegraphics)\b\*?)/g
  let from = 0, out = ''
  for (let m; (m = command.exec(text));) {
    if (m[0] === '\\\\' || m[0] === '\\$') continue
    if (m[0].length <= 2) {
      const math = mathBoundary(text, m.index)
      if (math.close < 0) break
      command.lastIndex = math.end
      continue
    }
    let at = argumentStart(text, command.lastIndex)
    const option = readOptional(text, at)
    if (option !== null) at = argumentStart(text, option)
    const group = readBraceGroup(text, at)
    if (!group) continue
    if (text[group.ce] !== '}') break
    out += text.slice(from, m.index)
    if (m[0].startsWith('\\hspace')) out += ' '
    from = command.lastIndex = group.end
  }
  return out + text.slice(from)
}

function unwrap(text: string) {
  return text.replace(/\\par\s*$/, '')
    .replace(/\\[a-zA-Z]+\*?(\[[^\]]*\])?\{([^{}]*)\}/g, '$2')
    .replace(/[{}]/g, '')
}

export function titleText(source: string, stripNotes = true, names?: ReadonlyMap<string, string>) {
  // Reproduce the old spelling only to recognize automatically generated
  // metadata. A supplied title must never be replaced by a guess.
  if (!stripNotes) return unwrap(source).trim()
  return outsideMath(withoutDecorations(source), text => {
    // Strip layout commands before expanding names so a command immediately
    // followed by a macro cannot merge into a new control sequence.
    const chunk = oneLine(text)
      .replace(/\\(?:textbf|textit|textrm|textsf|textsc|emph|texttt)(?=\{)/g, '')
      .replace(/\\begin\{tcolorbox\}(?:\[[^\]]*\])?|\\end\{tcolorbox\}/g, ' ')
      .replace(/\\(?:vglue|vskip)\s*[+-]?(?:\d*\.)?\d+\s*(?:pt|bp|mm|cm|in|em|ex)/g, ' ')
      .replace(/\\icon(?=[\\{])/g, '')
    const resolved = names?.size ? chunk.replace(/\\([A-Za-z]+)\b(?:\{\})?/g,
      (raw, key: string) => names.get(key) ?? raw) : chunk
    return oneLine(unwrap(resolved))
  })
}
