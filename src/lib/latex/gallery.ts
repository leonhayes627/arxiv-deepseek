import { activeSource } from './inputs'
import { readBraceGroup } from './lex'

type Macro = { text: boolean; args: number; width: number; override: string; offset: number }
type Cell = { macro: Macro; call: string; gap: string; length: number }

const widthName = '\\ArxivZhPanelWidth'
const size = '\\fontsize{7}{8.54}\\selectfont{}'
const finish = '\\end{figure*}'
const opening = /^\\begin\{subfigure\}\[t\]\{(0?\.2[2-4]\d?)\\textwidth\}/
const closing = /\\end\{subfigure\}(?:\s*\\vspace\{[01](?:\.\d)?mm\})?(?:\s*\\hspace\{[01](?:\.\d)?mm\})?$/
const unsafe = /\\(?:label|refstepcounter|stepcounter|setcounter|addtocounter|footnote|index|write|input|include|newcommand|renewcommand|[egx]?def|let|ContinuedFloat)\b/

// Override the panel helpers only inside the affected float. Their image
// commands, filenames, crop options and argument order stay untouched.
function panelMacros(src: string, masked: string) {
  const macros = new Map<string, Macro>()
  const declarations = /\\newcommand\s*\{(\\[A-Za-z]{1,64})\}\s*\[([23])\]\s*(?=\{\s*\\begin\{subfigure\})/g
  for (const m of masked.matchAll(declarations)) {
    const pos = m.index + m[0].length
    const group = readBraceGroup(masked.slice(pos, pos + 1400), 0)
    if (!group || masked[pos + group.ce] !== '}') continue
    const raw = src.slice(pos + group.cs, pos + group.ce)
    if (raw !== masked.slice(pos + group.cs, pos + group.ce) || unsafe.test(raw) || /\n\s*\n/.test(raw)) continue
    const body = raw.trim().replace(/[ \t]*\r?\n[ \t]*/g, ' ')
    const start = opening.exec(body), end = closing.exec(body)
    if (!start || !end) continue
    const inner = body.slice(start[0].length, end.index)
    const small = /\\fontsize\{[234](?:\.0)?\}\{[\d.]{1,5}\}\\selectfont\s*#2/.exec(inner)
    const title = /\\caption\*\{\\tiny\s*#([123])\}\s*$/.exec(inner)
    if (!title || title[1] !== (small ? '1' : m[2])) continue
    const images = inner.match(/\\includegraphics\b/g)?.length ?? 0
    if (small ? m[2] !== '2' || images !== 0 : images !== +m[2] - 1) continue
    if (/\\(?:caption|hspace|kern|hskip|subfigure)\b/.test(inner.slice(0, title.index))) continue
    const content = (small ? inner.replace(small[0], size + '#2') : inner).replace(/\\tiny\s*(?=#[123])/, size)
    const width = small ? widthName : start[1]
    const override = '\\renewcommand{' + m[1] + '}[' + m[2] + ']{\\begin{subfigure}[t]{' + width +
      '\\textwidth}\\vspace{0pt}' + content + '\\end{subfigure}}'
    macros.set(m[1], { text: !!small, args: +m[2], width: Number(start[1]), override, offset: m.index })
  }
  // A redefinition could otherwise make a local copy restore a stale
  // picture path or replace an unrelated command with the same name.
  if (macros.size) {
    for (const m of masked.matchAll(/\\(?:renewcommand|providecommand|[egx]?def|let)\*?\s*\{?\s*(\\[A-Za-z]{1,64})/g)) {
      macros.delete(m[1])
    }
  }
  return macros
}

// Suppress interword glue while leaving every call and all following
// paragraphs on their original source lines for compiler diagnostics.
function breaks(gap: string) {
  return (gap.match(/\r?\n/g) ?? []).map(nl => '%' + nl).join('')
}

function arrange(cells: Cell[]) {
  const rows: Cell[][] = []
  for (let start = 0; start < cells.length;) {
    const text = cells[start].macro.text
    let stop = start + 1
    while (stop < cells.length && stop - start < (text ? 3 : 4) && cells[stop].macro.text === text) stop++
    // Use the remaining columns of a lone image for the next prose block.
    if (!text && stop === start + 1 && stop < cells.length) stop++
    rows.push(cells.slice(start, stop))
    start = stop
  }
  // Lists occupy more room than equal-width pictures. Split near half
  // the estimated content, without reordering cells or splitting a row.
  const weights = rows.map(row => row.reduce((n, c) => n + (c.macro.text ? 2.5 : 1), 0))
  const middle = weights.reduce((a, b) => a + b, 0) / 2
  let cut = 1, total = 0, best = Infinity
  for (let i = 1; i < rows.length; i++) {
    total += weights[i - 1]
    const delta = Math.abs(total - middle)
    if (delta < best) { cut = i; best = delta }
  }
  return [rows.slice(0, cut), rows.slice(cut)]
}

function composeRow(row: Cell[]) {
  const texts = row.filter(c => c.macro.text)
  const remaining = 1 - (row.length - texts.length) * row[0].macro.width - .014 * (row.length - 1)
  const sum = texts.reduce((n, c) => n + Math.max(200, c.length), 0)
  const space = texts.length || row.length === 4 ? '\\hfill' : '\\hspace{.014\\textwidth}'
  return row.map(c => {
    const fraction = c.macro.text ? (remaining * Math.max(200, c.length) / sum).toFixed(5) : ''
    return breaks(c.gap) + (fraction ? '\\def' + widthName + '{' + fraction + '}' : '') + c.call
  }).join(space)
}

function splitGallery(body: string, position: number, macros: Map<string, Macro>) {
  const cells: Cell[] = []
  const used = new Set<Macro>()
  const next = /(\s*(?:\\\\\s*)?)(\\[A-Za-z]{1,64})(?=\s*\{)/y
  let at = 0, translated = false
  while (cells.length <= 24) {
    next.lastIndex = at
    const token = next.exec(body)
    const macro = token && macros.get(token[2])
    if (!macro || !token || macro.offset >= position) break
    const gap = token[1]
    // A bare row end belongs to the old four-column grid. Leave explicit
    // vertical offsets, blank paragraphs and other manual layouts alone.
    if (/\n[ \t]*\r?\n/.test(gap) || (gap.includes('\\\\') && cells.length % 4 !== 0)) return
    const start = at + gap.length
    at = next.lastIndex
    let length = 0
    for (let i = 0; i < macro.args; i++) {
      while (/\s/.test(body[at] ?? '')) at++
      const group = readBraceGroup(body, at)
      if (!group || body[group.ce] !== '}') return
      length = group.ce - group.cs
      if (length > (macro.text && i === 1 ? 1200 : 280)) return
      at = group.end
    }
    const call = body.slice(start, at)
    if (unsafe.test(call) || /\\(?:caption|includegraphics|hspace|vspace|(?:begin|end)\s*\{(?!itemize\}))/.test(call)) return
    if (macro.text && (call.match(/[\u3400-\u9fff]/g)?.length ?? 0) >= 90) translated = true
    used.add(macro)
    cells.push({ macro, call, gap, length })
  }
  if (!translated || cells.length < 16 || cells.length > 24 || !cells.some(c => !c.macro.text) ||
      cells.some(c => c.macro.width !== cells[0].macro.width)) return
  const tail = body.slice(at)
  if (tail.length > 900 || /\n\s*\n/.test(tail)) return
  const title = /^\s*(?:\\\\\s*)?(?:\\vspace\{-[0-6](?:\.\d)?mm\}\s*)?(\\caption\s*)(?=\{)/.exec(tail)
  const group = title && readBraceGroup(tail, title[0].length)
  if (!title || !group || tail[group.ce] !== '}' || unsafe.test(tail.slice(group.cs, group.ce))) return
  if (!/^\s*\\label\{[^{}#\s]{1,160}\}\s*(?:\\vspace\{-[0-6](?:\.\d)?mm\})?\s*$/.test(tail.slice(group.end))) return
  const caption = tail.slice(title[0].length - title[1].length).trim().replace(/[ \t]*\r?\n[ \t]*/g, ' ')
  const [first, second] = arrange(cells)
  const grid = (rows: Cell[][]) => rows.map(composeRow).join('\\par\\smallskip')
  return '\\begingroup' + [...used].map(m => m.override).join('') +
    '\\begin{figure*}[p]\\centering' + grid(first) + '\\par' + caption + finish +
    '\\begin{figure*}[p]\\ContinuedFloat\\centering' + grid(second) + '\\par\\caption[]{（续）}' +
    breaks(tail) + finish + '\\endgroup '
}

/** Reflow four-column galleries of tiny translated instructions into a
 * continued figure. Skip ordinary photos, individually labelled panels,
 * manual layouts and any input that isn't a complete sequence of calls. */
export function flowSmallPanels(src: string): string {
  if (!src.includes('\\fontsize') || !src.includes('\\begin{subfigure}') ||
      !src.includes('\\caption*') || src.includes(widthName)) return src
  const masked = activeSource(src)
  if (!/\\usepackage(?:\[[^\]\n]{0,250}\])?\{(?:[^{}]{0,300},)?\s*subcaption\s*[,}]/.test(masked)) return src
  const macros = panelMacros(src, masked)
  if (![...macros.values()].some(m => m.text)) return src
  const begin = masked.indexOf('\\begin{document}')
  const stop = masked.indexOf('\\end{document}')
  let out = '', last = 0
  for (const m of masked.matchAll(/^[ \t]*\\begin\{figure\*\}(?=\s*\\[A-Za-z])/gm)) {
    if (m.index < last || m.index < begin || (stop >= 0 && m.index >= stop)) continue
    const start = m.index + m[0].length
    const length = masked.slice(start, start + 36000).indexOf(finish)
    if (length < 0) continue
    const end = start + length + finish.length
    if (!/^[ \t]*(?:\r?\n|$)/.test(src.slice(end)) || src.slice(m.index, end) !== masked.slice(m.index, end)) continue
    const result = splitGallery(src.slice(start, start + length), start, macros)
    if (!result) continue
    out += src.slice(last, m.index) + result
    last = end
  }
  return last ? out + src.slice(last) : src
}
