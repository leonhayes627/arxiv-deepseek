import { argumentStart, readBraceGroup, readOptional } from './lex'

type Width = { offset: number; fraction: number; basis: string }
type Edit = { start: number; end: number; text: string }

function relativeWidth(value: string, start: number): Width | undefined {
  const number = value.trim().replace(/^\{([^{}]*)\}$/, '$1')
  const m = /^\s*(0?\.\d{1,7})\s*\\(textwidth|linewidth|columnwidth)\s*$/.exec(number)
  if (m && Number(m[1]) > 0) return { offset: start + value.indexOf('\\'), fraction: Number(m[1]), basis: m[2] }
}

// Deliberately narrow: a width plus crop/page options has a predictable
// horizontal measure. An angle, height, second width or macro does not.
function artwork(s: string, start: number, outer?: Width) {
  const graphic = /^\\includegraphics\*?\s*(?=\[)/.exec(s.slice(start))
  if (!graphic) return
  const opt = start + graphic[0].length
  const end = readOptional(s, opt)
  if (!end || end - opt > 1024) return
  let width: Width | undefined
  for (const option of s.slice(opt + 1, end - 1).matchAll(/[^,]+/g)) {
    const key = /^\s*width\s*=\s*/.exec(option[0])
    if (!key) {
      if (!/^\s*(?:(?:clip|keepaspectratio)(?:\s*=\s*(?:true|false))?|page\s*=\s*\d+|(?:trim|viewport)\s*=\s*[\d. +{}a-z-]+)\s*$/.test(option[0])) return
      continue
    }
    if (width) return
    const value = option[0].slice(key[0].length)
    width = outer && /^1?\\linewidth\s*$/.test(value) ? outer :
      !outer ? relativeWidth(value, opt + 1 + option.index + key[0].length) : undefined
    if (!width) return
  }
  const file = readBraceGroup(s, argumentStart(s, end))
  if (!width || !file || s[file.ce] !== '}' || /[\\{}#%\r\n]/.test(s.slice(file.cs, file.ce))) return
  return { width, end: file.end }
}

function panel(s: string, start: number, name: string, edits: Edit[]) {
  if (name === 'includegraphics') return artwork(s, start)
  let at = argumentStart(s, start + name.length + 1)
  const box = name === 'subcaptionbox'
  let width: Width | undefined
  for (let n = 0; n < (box ? 1 : 2); n++) {
    const option = readOptional(s, at)
    if (!option) break
    at = argumentStart(s, option)
  }
  if (box) {
    const caption = readBraceGroup(s, at)
    if (!caption || s[caption.ce] !== '}') return
    at = argumentStart(s, caption.end)
    const size = readOptional(s, at)
    if (size) {
      width = relativeWidth(s.slice(at + 1, size - 1), at + 1)
      if (!width) return
      at = argumentStart(s, size)
      at = argumentStart(s, readOptional(s, at) ?? at)
    }
  }
  const body = readBraceGroup(s, at)
  if (!body || s[body.ce] !== '}') return
  // In a boxed panel, whitespace before or after the picture is real
  // horizontal glue. Keep line numbers, labels and actual comments.
  const skipSpace = (pos: number) => {
    const end = argumentStart(s, pos)
    const raw = s.slice(pos, end)
    if (raw && /^\s+$/.test(raw)) {
      edits.push({ start: pos, end, text: raw.replace(/[ \t]/g, '').replace(/\r?\n/g, '%$&') })
    }
    return end
  }
  const skipLabel = (pos: number) => {
    const next = skipSpace(pos)
    const label = /^\\label\s*\{[^{}#%\n]{1,200}\}/.exec(s.slice(next))
    return label ? skipSpace(next + label[0].length) : next
  }
  const image = artwork(s, skipLabel(body.cs), width)
  if (!image || skipLabel(image.end) !== body.ce) return
  return { width: image.width, end: body.end }
}

/** In a one-column float of a two-column paper, two 0.5\textwidth
 * panels occupy both columns. Only rebase an entire row joined by
 * adjacency, comments or \hfill. Ordinary whitespace can intentionally
 * place two large images above and below one another. */
export function tiedPanelEdits(s: string) {
  const name = /^\\(includegraphics|subcaptionbox|subfloat|subfigure)\b/.exec(s)?.[1]
  if (!name) return
  let at = 0, sum = 0
  let basis = ''
  const widths: Edit[] = [], spaces: Edit[] = []
  for (let i = 0; i < 8; i++) {
    if (!s.startsWith('\\' + name, at)) return
    const item = panel(s, at, name, spaces)
    if (!item || s.slice(at, item.end).includes('#')) return
    if (basis && basis !== item.width.basis) return
    basis = item.width.basis
    if (basis !== 'textwidth' && name !== 'subcaptionbox') return
    sum += item.width.fraction
    if (sum > 1.000001) return
    const start = item.width.offset
    if (basis === 'textwidth') widths.push({ start, end: start + '\\textwidth'.length, text: '\\linewidth' })
    at = item.end
    if (/^\s*\\(?:caption\b|end\s*\{(?:center|figure)\})/.test(s.slice(at))) {
      if (i < 1 || sum < .85) return
      return sum >= .95 ? [...widths, ...spaces] : widths
    }
    const gap = /^(?:%[^\n]*\n[ \t]*)?(?:\\hfill\b[ \t]*(?:\r?\n[ \t]*)?)?/.exec(s.slice(at))![0]
    at += gap.length
  }
}
