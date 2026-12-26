type Piece = { type: 'text' | 'math'; value: string; display?: boolean }

/**
 * Scan the same boundaries when protecting the source and rendering a row.
 * In particular, the dollars in \text{if $x$} belong to the enclosing group.
 * Escaped braces are visible glyphs, not TeX groups.
 */
export function mathBoundary(input: string, offset: number) {
  const command = input[offset] === '\\'
  const display = input[offset + 1] === (command ? '[' : '$')
  const closer = command ? (display ? '\\]' : '\\)') : display ? '$$' : '$'
  const start = offset + closer.length
  let i = start, depth = 0, fallback = -1
  while (i < input.length) {
    if (input.startsWith(closer, i)) {
      if (!depth) return { start, close: i, end: i + closer.length, display }
      if (fallback === -1) fallback = i
      i += closer.length
      continue
    }
    const c = input[i]
    if (c === '\\') { i += 2; continue }
    if (c === '%') {
      const newline = input.indexOf('\n', i)
      if (newline < 0) { i = input.length; break }
      i = newline + 1
      continue
    }
    if (c === '{') depth++
    if (c === '}' && depth > 0) {
      depth--
      if (!depth) fallback = -1
    }
    if (c === '\n' && !display && !command) {
      let next = i + 1
      while (input[next] === ' ' || input[next] === '\t' || input[next] === '\r') next++
      if (input[next] === '\n') break
    }
    i++
  }
  if (fallback !== -1) return { start, close: fallback, end: fallback + closer.length, display }
  return { start, close: -1, end: Math.min(i, input.length), display }
}

export function splitMath(input: string): Piece[] {
  const pieces: Piece[] = []
  let i = 0, text = ''
  while (i < input.length) {
    if (input[i] === '\\' && input[i + 1] === '$') {
      text += '$'
      i += 2
      continue
    }
    if (input[i] === '$' || input.startsWith('\\(', i) || input.startsWith('\\[', i)) {
      const { start, close, end, display } = mathBoundary(input, i)
      if (close > start) {
        if (text) pieces.push({ type: 'text', value: text })
        text = ''
        pieces.push({ type: 'math', value: input.slice(start, close), display })
        i = end
        continue
      }
    }
    text += input[i++]
  }
  if (text) pieces.push({ type: 'text', value: text })
  return pieces
}
