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
  if (name === 'fbox') {
    const body = readBraceGroup(s, argumentStart(s, start + name.length + 1))
    if (!body || s[body.ce] !== '}') return
    const image = artwork(s, argumentStart(s, body.cs))
    if (!image || argumentStart(s, image.end) !== body.ce) return
    return { width: image.width, end: body.end }
  }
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

// Work in the local measure of a single-column float. A starred float
// already spans the whole page: preserve the author's width there.
function rowEdits(s: string, start: number, wide: boolean) {
  const name = /^\\(includegraphics|subcaptionbox|subfloat|subfigure|fbox)\b/.exec(s.slice(start))?.[1]
  if (!name) return
  let at = start, sum = 0, spread = false
  let basis = ''
  const widths: Edit[] = [], spaces: Edit[] = [], gaps: number[] = []
  const fit = (width: Width) => {
    sum += width.fraction
    if (!wide && width.basis === 'textwidth') {
      const pos = width.offset
      widths.push({ start: pos, end: pos + '\\textwidth'.length, text: '\\linewidth' })
    }
  }
  for (let i = 0; i < 8; i++) {
    const item = panel(s, at, name, spaces)
    if (!item || s.slice(at, item.end).includes('#')) return
    if (basis && basis !== item.width.basis) return
    basis = item.width.basis
    fit(item.width)
    if (sum > 1.000001) return
    at = item.end
    const space = argumentStart(s, at)
    const paragraph = /\n[ \t]*\r?\n/.test(s.slice(at, space))
    let next = s[at] === '%' && !paragraph ? space : at
    if (!paragraph && next !== space && /^\\hfill\b/.test(s.slice(space))) {
      spaces.push({ start: at, end: at, text: '\\ignorespaces' })
      next = space
    }
    const glue = /^\\(hfill|hspace)\b/.exec(s.slice(next))
    if (glue) {
      const position = next
      next = argumentStart(s, next + glue[0].length)
      if (/\n[ \t]*\r?\n/.test(s.slice(position, next))) return
      if (glue[1] === 'hspace') {
        const group = readBraceGroup(s, next)
        if (!group || s[group.ce] !== '}') return
        const gap = relativeWidth(s.slice(group.cs, group.ce), group.cs)
        if (!gap || gap.basis !== basis || gap.fraction > .1) return
        fit(gap)
        gaps.push(position)
        next = group.end
        if (s[next] === '%') {
          const end = argumentStart(s, next)
          if (/\n[ \t]*\r?\n/.test(s.slice(next, end))) return
          next = end
        }
      } else spread = true
    }
    if (!s.startsWith('\\' + name, next)) {
      if (glue) return
      if (i < 1 || sum < .85) return
      const edits = sum >= .95 ? [...widths, ...spaces] : widths
      // Each decimal dimension rounds separately in TeX. At exactly
      // 100%, even 0.003pt can force the last panel onto its own row.
      if (name !== 'fbox' && Math.abs(sum - 1) < .000001) {
        for (const pos of gaps) edits.push({ start: pos, end: pos, text: '\\nobreak' })
      }
      if (name === 'fbox') {
        // Two individually fitting frames can overrun by twice the
        // borders and padding. Measure them together, shrinking only
        // when necessary. Do not scale captions or arbitrary material.
        const box = spread ? '\\ArxivZhGraphicSpread{' : '\\ArxivZhGraphicBox{'
        edits.push({ start, end: start, text: box }, { start: at, end: at, text: '}' })
      }
      return { end: at, edits }
    }
    at = next
  }
}

function skipCaption(s: string, start: number) {
  let at = start
  for (let n = 0; n < 3; n++) {
    const cmd = /^\\(caption|label)\b\*?/.exec(s.slice(at))
    if (!cmd) break
    at = argumentStart(s, at + cmd[0].length)
    if (cmd[1] === 'caption') at = argumentStart(s, readOptional(s, at) ?? at)
    const group = readBraceGroup(s, at)
    if (!group || s[group.ce] !== '}') return start
    at = argumentStart(s, group.end)
  }
  return at
}

// Only controls that cannot change the panel's horizontal measure.
// The commands, skips, comments and caption remain in their original
// positions. A macro, negative skip or deliberate overlay ends the scan.
const vertical = /^\\vspace\*?\s*\{\s*(?:\d{1,3}(?:\.\d{1,6})?|\.\d{1,6})\s*(?:pt|bp|em|ex|mm|cm|in)\s*\}/
const style = /^(?:\\(?:small|footnotesize|scriptsize|normalsize|centering|raggedright|raggedleft|noindent|par)\b|\\begin\s*\{center\}|\\setlength\s*\{\s*\\tabcolsep\s*\}\s*\{\s*[\d.]{1,9}\s*(?:pt|bp|mm|em)\s*\})/

function rowStart(s: string, start: number) {
  let at = argumentStart(s, start)
  for (let i = 0; i < 10; i++) {
    const next = skipCaption(s, at)
    const command = style.exec(s.slice(next)) ?? vertical.exec(s.slice(next))
    if (!command) return next
    at = argumentStart(s, next + command[0].length)
  }
  return at
}

/** A whole grid can contain independent rows separated by paragraph
 * breaks, not just one row immediately followed by a caption. Never
 * remove the breaks themselves. A single newline can intentionally
 * stack two large pictures; plain whitespace is not a tie. */
export function tiedPanelEdits(s: string, wide = false) {
  const edits: Edit[] = []
  let at = rowStart(s, 0)
  const inner = /^\\begin\s*\{minipage\}\s*\{\s*\\linewidth\s*\}/.exec(s.slice(at))
  if (inner) at = rowStart(s, at + inner[0].length)
  for (let n = 0; n < 12; n++) {
    const wrapper = /^\\(?:makebox\s*\[\s*\\(line|column|text)width\s*\]\s*(?:\[c\]\s*)?|(?:mbox|hbox|centerline)\s*)\{\s*/.exec(s.slice(at))
    if (wrapper) {
      if (!wide && !inner && wrapper[1] === 'text') {
        const pos = at + wrapper[0].indexOf('\\textwidth')
        edits.push({ start: pos, end: pos + '\\textwidth'.length, text: '\\linewidth' })
      }
      at = argumentStart(s, at + wrapper[0].length)
    }
    const row = rowEdits(s, at, wide)
    if (!row) return
    edits.push(...row.edits)
    at = argumentStart(s, row.end)
    if (wrapper) {
      if (s[at] !== '}') return
      at = argumentStart(s, at + 1)
    }
    if (inner) {
      const close = /^\\end\s*\{minipage\}/.exec(s.slice(at))
      if (close) at = argumentStart(s, at + close[0].length)
    }
    const skip = vertical.exec(s.slice(at))
    if (skip) at = argumentStart(s, at + skip[0].length)
    const next = skipCaption(s, at)
    if (/^\\end\s*\{(?:center|figure\*?)\}/.test(s.slice(next))) return edits.length ? edits : undefined
    const caption = /^\\caption\b/.test(s.slice(at))
    at = next
    const br = /^(?:\\\\\*?(?:[ \t]*\[[^\]#\n]{1,64}\])?|\\par\b)(?:\s*\\(?:small|med|big)skip\b)?/.exec(s.slice(at))
    if (!br && !caption && !/\n[ \t]*\r?\n/.test(s.slice(row.end, at))) return
    at = rowStart(s, at + (br?.[0].length ?? 0))
  }
}
