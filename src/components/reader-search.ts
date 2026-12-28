import { splitMath } from '../lib/latex/math-delimiters'

export const searchable = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()

// Matches are row positions in reading order. Saved IDs need not be consecutive.
export function nextMatch(matches: readonly number[], current: number, back: boolean) {
  if (!matches.length) return
  let lo = 0, hi = matches.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (matches[mid] < current || (!back && matches[mid] === current)) lo = mid + 1
    else hi = mid
  }
  return back ? matches[(lo || matches.length) - 1] : matches[lo % matches.length]
}

// Only the chosen paragraph needs a DOM position. Normalization can
// contract spaces or expand a ligature, so a normalized offset is not a
// safe index into the original text node or the editable translation.
export function matchOffset(value: string, needle: string) {
  if (!needle) return -1
  const normalized = searchable(value)
  const at = normalized.indexOf(needle)
  if (at < 0 || (value.length === normalized.length && value.toLowerCase() === normalized)) return at
  let lo = 0, hi = value.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (searchable(value.slice(0, mid)).length <= at) lo = mid + 1
    else hi = mid
  }
  return Math.max(0, lo - 1)
}

// MathText emits a span per text or formula piece. A search can include
// both prose and TeX delimiters. Count source characters until the first
// matched one, accounting for the escaped dollars displayed as just "$".
export function originalPosition(value: string, needle: string) {
  const at = matchOffset(value, needle)
  if (at < 0) return
  const pieces = splitMath(value)
  let pos = 0
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i]
    if (piece.type === 'math') {
      pos += piece.value.length + (piece.display || value[pos] === '\\' ? 4 : 2)
      if (at < pos) return { index: i }
    } else {
      for (let offset = 0; offset < piece.value.length; offset++) {
        pos += value.startsWith('\\$', pos) ? 2 : 1
        if (at < pos) return { index: i, offset }
      }
    }
  }
}

export function revealOriginal(frame: HTMLElement, value: string, needle: string) {
  if (frame.scrollHeight <= frame.clientHeight) return
  const hit = originalPosition(value, needle)
  if (!hit) return
  const span = frame.children[hit.index]
  if (!span) return
  const node = span.firstChild
  let rect: DOMRect
  if (hit.offset !== undefined && node?.nodeType === Node.TEXT_NODE && hit.offset < (node.textContent?.length ?? 0)) {
    const range = document.createRange()
    range.setStart(node, hit.offset)
    range.setEnd(node, hit.offset + 1)
    rect = range.getBoundingClientRect()
  } else rect = span.getBoundingClientRect()
  frame.scrollTop += rect.top - frame.getBoundingClientRect().top - Math.max(0, (frame.clientHeight - rect.height) / 2)
}

// Wrapping depends on font metrics, width and the scrollbar. Measure a
// temporary, non-interactive prefix using the same textarea. Never focus
// the editor, alter a selection or copy unsaved changes into this view.
export function revealTranslation(field: HTMLTextAreaElement, needle: string) {
  if (field.scrollHeight <= field.clientHeight || field === document.activeElement) return
  const at = matchOffset(field.value, needle)
  if (at < 0) return
  const measure = field.cloneNode(false) as HTMLTextAreaElement
  measure.removeAttribute('id')
  measure.tabIndex = -1
  measure.setAttribute('aria-hidden', 'true')
  Object.assign(measure.style, {
    position: 'absolute', visibility: 'hidden', pointerEvents: 'none', margin: '0',
    top: '0', left: '0', height: '0', minHeight: '0', width: field.offsetWidth + 'px', overflowY: 'scroll',
  })
  measure.value = field.value.slice(0, at + 1)
  field.after(measure)
  try {
    field.scrollTop = measure.scrollHeight - field.clientHeight / 2 - (parseFloat(getComputedStyle(field).lineHeight) || 0) / 2
  } finally { measure.remove() }
}
