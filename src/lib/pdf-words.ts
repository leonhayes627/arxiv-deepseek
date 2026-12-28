// Use spellings actually printed in this article to distinguish a wrapped
// word (experi- / ment) from a compound (semi- / supervised). Never make
// a choice between two different spellings if both occur in the paper.
export function printedWords(lines: Iterable<string>) {
  const found = new Set<string>()
  for (const line of lines) {
    for (const m of line.matchAll(/\b[A-Za-z]{2,40}(?:-[A-Za-z]{1,32}){0,5}\b/g)) {
      if (m[0].length > 4) found.add(m[0].toLowerCase())
      if (found.size >= 100_000) return found
    }
  }
  return found
}

const prefix = /\b([a-zA-Z]{2,40})[-‐]$/
const suffix = /^([a-z]{2,32}(?:-[a-z]{1,32}){0,5})(?=$|[.,;:?!’'”)\s])/

export function breakSpelling(left: string, right: string, words: ReadonlySet<string>) {
  const a = left.match(prefix)?.[1]
  const b = right.match(suffix)?.[1]
  if (!a || !b) return
  const plain = words.has(a.toLowerCase() + b)
  const compound = words.has(a.toLowerCase() + '-' + b)
  if (plain === compound) return
  return { a, b, compound }
}

interface Part {
  x: number
  right: number
  y: number
  bottom: number
  heading: boolean
  text: string
}

// Finish a word on a new column or page. Never move a figure caption,
// a heading or a whole paragraph between pages. Only look past adjacent
// illustrations, and require comparable column widths on both sides.
export function restoreWrappedWords(pages: Part[][], words: ReadonlySet<string>, caption: RegExp) {
  for (const [n, parts] of pages.entries()) {
    for (let i = 0; i < parts.length; i++) {
      const prev = parts[i]
      if (prev.heading || !prefix.test(prev.text) || caption.test(prev.text)) continue
      let next: Part | undefined
      let same = false
      for (let j = i + 1; j <= i + 4; j++) {
        same = j < parts.length
        next = same ? parts[j] : pages[n + 1]?.[j - parts.length]
        if (!next || !caption.test(next.text)) break
      }
      if (!next || next.heading || caption.test(next.text)) continue
      const width = prev.right - prev.x
      if (width <= 0 || Math.abs(next.right - next.x - width) > width * .22) continue
      const term = breakSpelling(prev.text, next.text, words)
      if (!term) continue
      const left = prev.text.slice(0, -term.a.length - 1)
      if (!/\s$/.test(left)) continue
      const complete = term.a + (term.compound ? '-' : '') + term.b
      const tail = next.text.slice(term.b.length)
      if (same && next === parts[i + 1]) {
        prev.text = left + complete + tail
        prev.right = next.right
        prev.x = next.x
        prev.bottom = next.bottom
        parts.splice(i + 1, 1)
        i--
      } else if (/^[.!?,;:]\s+[A-Za-z]/.test(tail) && tail.length > 42) {
        prev.text = left + complete + tail[0]
        next.text = tail.slice(1).trimStart()
      } else if (left.length > 42) {
        prev.text = left.trimEnd()
        next.text = complete + tail
      }
    }
  }
}
