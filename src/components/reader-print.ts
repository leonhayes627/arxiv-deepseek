import type { ReaderSegment } from './reader-state'
import { readBraceGroup, skipSpaces } from '@/lib/latex/lex'
import { renderFormula } from '@/lib/latex/render-math'
import { displayTitle } from '@/lib/latex/title'

const displaySources = new WeakMap<HTMLElement, string>()

// Keep the display source out of the rendered HTML, clipboard and exports.
export function rememberDisplay(element: HTMLElement | null, source: string) {
  if (element) displaySources.set(element, source)
}

// The metadata in an old library may predate manual corrections. Prefer a
// reviewed title only when its source is the same as the heading. A second
// title or subtitle in the manuscript must still appear as a separate row.
export function readerTitles(meta: { title?: string; titleZh?: string }, rows: ReaderSegment[]) {
  const title = rows.find(row => row.kind === 'title')
  const en = displayTitle(meta.title ?? '') || title?.en
  const revised = title?.reviewed && title.status === 'done' && title.en.trim() === en?.trim() && title.zh?.trim()
  const zh = revised || meta.titleZh?.trim() || rows.find(row => row.kind === 'title' && row.zh && row.zh !== row.en)?.zh
  return { en, zh }
}

// Font loading can outlive a filter, reading mode or even the paper.
// A queued print belongs to just one view. A second click must not enqueue
// another system dialog, and an old callback cannot clear a newer request.
export function readerPrintRequest() {
  let pending: object | undefined
  return {
    cancel() { pending = undefined },
    async start(ready: Promise<unknown>, print: () => void) {
      if (pending) return
      const token = pending = {}
      try {
        await ready
        if (pending === token) print()
      } finally {
        if (pending === token) pending = undefined
      }
    },
  }
}

// Leave the on-screen rows, IDs, filters and export data untouched. Suppress
// a first title on paper only if both versions are already in the header.
export function printRow(row: ReaderSegment, onlyZh: boolean, heading?: { en?: string; zh?: string | null }) {
  if (row.kind === 'title' && row.status === 'done' && !row.review && !row.equation &&
    !row.pdfFallback && heading?.en?.trim() && row.en.trim() === heading.en.trim() &&
    row.zh?.trim() === (heading.zh || heading.en).trim()) return 'repeat-title'

  // Very long paragraphs cannot stay on one sheet. Allow them to start in
  // the available space, but keep typical short bilingual pairs together.
  const length = (onlyZh ? 0 : row.en.length) + (row.zh ?? (onlyZh ? row.en : '')).length
  if (row.kind !== 'heading' && row.kind !== 'title' && length >= 1800) return 'flow'
}

// The print sheet is A4 with 16 mm side margins. KaTeX can wrap a sum at
// top-level operators, but an array, root or fraction is one indivisible box.
// Measure actual glyphs only when printing. Never resize the screen reader.
export function fitReaderMath() {
  clearPrintMath()
  const mm = 96 / 25.4
  const changes: Array<[HTMLElement, number]> = []
  const prepare: Array<() => void> = []
  for (const formula of document.querySelectorAll<HTMLElement>(':is(.reader-cell, .paper-title, .paper-title-zh) .katex')) {
    const font = parseFloat(getComputedStyle(formula).fontSize)
    if (!font) continue
    const cell = formula.closest('.reader-cell, .paper-title, .paper-title-zh')!
    // Match globals.css, including the larger type for headings.
    const pt = cell.classList.contains('paper-title') ? 18 : cell.classList.contains('paper-title-zh') ? 11 :
      cell.classList.contains('h') ? 12 : cell.classList.contains('en') ? 10 : 10.5
    const printFont = pt * 96 / 72 * 1.08
    let width = 0, height = 0
    for (const atom of formula.querySelectorAll(':scope > .katex-html > :is(.katex-base, .base)')) {
      const box = atom.getBoundingClientRect()
      width = Math.max(width, box.width)
      height = Math.max(height, box.height)
    }
    if (!width || !height) continue
    const widthFit = 174 * mm * font / (printFont * width)
    const heightFit = 245 * mm * font / (printFont * height)
    const factor = Math.min(1, widthFit, heightFit)
    if (factor < 1 || formula.style.getPropertyValue('--reader-fit')) changes.push([formula, factor])
    const host = formula.parentElement?.parentElement
    if (host && cell.classList.contains('reader-cell') && factor < .62) {
      const source = displaySources.get(host)
      if (source) prepare.push(() => insertPrintMath(formula, source, printFont, widthFit, heightFit))
    }
  }
  // Keep DOM reads separate from writes, particularly for long reviews
  // with several thousand mathematical expressions.
  for (const [element, factor] of changes) {
    if (factor === 1) element.style.removeProperty('--reader-fit')
    else element.style.setProperty('--reader-fit', factor.toFixed(5))
  }
  for (const layout of prepare) layout()
}

interface PrintPart { tex: string; caption?: string }

// A row break is safe only at a binary + outside all groups. Leave nested
// delimiters, control sequences, optional arguments and unary signs intact.
function wrapSum(value: string, fit: number) {
  if (/\\(?:left|right|middle|begin|end|color|displaystyle|textstyle|scriptstyle|over|above)\b|\\[{}\\]|&/.test(value)) return value
  const starts = [0]
  const stack: string[] = []
  for (let i = 0; i < value.length; i++) {
    const c = value[i]
    if (c === '{') {
      const group = readBraceGroup(value, i)
      if (!group || value[group.ce] !== '}') return value
      i = group.end - 1
    } else if (c === '\\') i++
    else if (c === '(' || c === '[') stack.push(c === '(' ? ')' : ']')
    else if (c === ')' || c === ']') {
      if (c !== stack.pop()) return value
    } else if (c === '+' && !stack.length) {
      let previous = i - 1
      while (previous >= 0 && /\s/.test(value[previous])) previous--
      if (previous < 0 || !/[A-Za-z0-9})\]]/.test(value[previous])) continue
      if (/[a-zA-Z]/.test(value[previous])) {
        while (previous >= 0 && /[a-zA-Z]/.test(value[previous])) previous--
        if (value[previous] === '\\') continue
      }
      // Keep the binary plus with its left term. A leading sign, x^+,
      // or a + in the exponent of a number must never start a new line.
      if (!/\d[eE]$/.test(value.slice(i - 2, i)) && i + 1 < value.length) starts.push(i + 1)
    }
  }
  if (stack.length || starts.length < 4) return value
  const stride = Math.max(1, Math.floor(starts.length * fit * .8))
  const lines: string[] = []
  for (let i = 0; i < starts.length; i += stride) lines.push(value.slice(starts[i], starts[i + stride]))
  if (lines.length > 30) return value
  return '\\begin{gathered}' + lines.join('{}\\\\') + '\\end{gathered}'
}

export function reflowDisplay(source: string, width: number, height: number): PrintPart[] | undefined {
  const tex = source.trim()
  if (tex.length > 24000 || !(width > 0 && height > 0) || Math.min(width, height) >= .62) return
  if (/%|\\(?:tag|def|let|gdef|renewcommand|newcommand|label|verb|nonumber|cr|rowcolor|hdotsfor)\b/.test(tex)) return
  const start = /^(?:[\w\s]+=\s*)?\\(frac|dfrac|sqrt)\s*(?=\{)/.exec(tex)
  if (start && width < .62) {
    if (/\\(?:begin|end)\b|\\\\/.test(tex)) return
    let at = start[0].length, output = start[0]
    for (let i = 0; i < (start[1] === 'sqrt' ? 1 : 2); i++) {
      const group = readBraceGroup(tex, at)
      if (!group || tex[group.ce] !== '}') return
      output += '{' + wrapSum(tex.slice(group.cs, group.ce), width) + '}'
      at = skipSpaces(tex, group.end)
    }
    const suffix = tex.slice(at)
    if (/^[.,;]?$/.test(suffix) && output.includes('\\begin{gathered}')) return [{ tex: output + suffix }]
    return
  }
  // Split only standalone, rectangular environments. Label each band so a
  // continued matrix cannot be mistaken for a sequence of smaller matrices.
  const group = /^\\begin\{(aligned|gathered|bmatrix|pmatrix|matrix)\}([\s\S]*?)\\end\{\1\}$/.exec(tex)
  if (!group || /\\(?:begin|end|left|right|hline|color)\b|\\[&{}]|\\\\\s*[\[*]/.test(group[2])) return
  const [, name, body] = group
  const lines = body.split('\\\\')
  if (lines.some(line => !line.trim())) return
  const matrix = name.endsWith('matrix')
  if (!matrix && lines.some(line => line.split('&').length !== (name === 'aligned' ? 2 : 1))) return
  const cells = lines.map(line => matrix ? line.split('&') : [line])
  const cols = cells[0].length
  if (cells.some(line => line.length !== cols)) return
  const perRow = height < .7 ? Math.max(1, Math.floor(lines.length * height * .84)) : lines.length
  const perCol = width < .7 ? Math.max(1, Math.floor(cols * width * .82)) : cols
  const count = Math.ceil(lines.length / perRow) * Math.ceil(cols / perCol)
  if (count <= 1 || count > 32) return
  const pieces: PrintPart[] = []
  for (let i = 0; i < lines.length; i += perRow) {
    const band = cells.slice(i, i + perRow)
    for (let j = 0; j < cols; j += perCol) {
      const content = band.map(row => row.slice(j, j + perCol).join('&')).join('\\\\')
      const range = '第 ' + (i + 1) + '–' + (i + band.length) + ' 行'
      const caption = matrix
        ? '同一 ' + lines.length + ' × ' + cols + ' 矩阵 · ' + range + '，第 ' + (j + 1) + '–' + Math.min(j + perCol, cols) + ' 列'
        : '同一公式 · ' + range + '（共 ' + lines.length + ' 行）'
      pieces.push({ tex: '\\begin{' + name + '}' + content + '\\end{' + name + '}', caption })
    }
  }
  return pieces
}

const inserted = new Set<HTMLElement>()

export function clearPrintMath() {
  for (const copy of inserted) copy.remove()
  inserted.clear()
}

// Try the alternative at print scale before suppressing the original. If
// it cannot be safely recomposed, keep the full scaled display and provide
// the exact readable source too. No cached segment or screen math changes.
function insertPrintMath(formula: HTMLElement, source: string, font: number, width: number, height: number) {
  const parent = formula.parentElement
  if (!parent?.classList.contains('katex-display') || !parent.parentElement) return
  const parts = reflowDisplay(source, width, height)
  const copy = document.createElement('span')
  if (parts) {
    try {
      for (const part of parts) {
        const group = document.createElement('span')
        group.innerHTML = renderFormula(part.tex, true)
        if (part.caption) {
          const caption = document.createElement('span')
          caption.textContent = part.caption
          group.prepend(caption)
        }
        copy.append(group)
      }
      copy.style.cssText = 'position:fixed;visibility:hidden;display:block;top:0;left:0;width:174mm'
      document.body.append(copy)
      let fit = 1
      const formulas = copy.querySelectorAll<HTMLElement>('.katex')
      for (const item of formulas) {
        const actual = parseFloat(getComputedStyle(item).fontSize)
        for (const base of item.querySelectorAll(':scope > .katex-html > :is(.katex-base, .base)')) {
          const box = base.getBoundingClientRect()
          fit = Math.min(fit, 174 * 96 / 25.4 * actual / (font * box.width), 228 * 96 / 25.4 * actual / (font * box.height))
        }
      }
      if (fit >= .68 && formulas.length === parts.length) {
        for (const item of formulas) item.style.setProperty('--reader-fit', fit.toFixed(5))
        copy.className = 'reader-print-pieces'
      }
    } catch { /* Preserve the original equation if alternate typesetting fails. */ }
    finally { copy.remove(); copy.removeAttribute('style') }
  }
  if (!copy.className) {
    copy.className = 'reader-print-source'
    copy.textContent = '公式源码'
    // Preserve the exact string. CSS can expose the author's row breaks
    // without inserting extra characters into commands or alignment tags.
    const lines = source.split(/(?<=\\\\)(?=\S)/)
    for (const text of lines.length > 512 ? [source] : lines) {
      const line = document.createElement('span')
      line.textContent = text
      copy.append(line)
    }
  }
  parent.after(copy)
  inserted.add(copy)
}
