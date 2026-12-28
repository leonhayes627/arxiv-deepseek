import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { compilerEnv, resolveBin } from './latex/compile'
import { PageStream } from './latex/pdf-audit'
import { joinCompounds, typesetCompounds } from './pdf-compounds'
import { briefExplanation } from './translation-selection'

const maxPages = 500
const maxParagraph = 1600
const noText = '没有提取到可靠的英文正文。扫描件、仅含公式或缺少文字映射的 PDF 暂不支持翻译。'

interface Line {
  x: number
  y: number
  right: number
  bottom: number
  text: string
  textHeight?: number
  columns?: [Line, Line]
  raised?: { sign: string; right: number; digits: Line }
}
interface Page { width: number; height: number; blocks: Line[][] }
interface Paragraph extends Line { heading: boolean }

// Poppler emits a fixed XHTML vocabulary. Decode only text in its word
// elements, never a DTD, an external resource or markup supplied by the PDF.
const entities: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'",
}
const ligatures = ['ff', 'fi', 'fl', 'ffi', 'ffl', 'st', 'st']
function plainWord(text: string) {
  return text.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, name) => entities[name])
    .replace(/[ﬀ-ﬆ]/g, ch => ligatures[ch.charCodeAt(0) - 0xfb00])
    .replace(/\uf0a0/g, ' ').replace(/ʼ/g, '’')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, '')
    .replace(/⟦/g, '〔').replace(/⟧/g, '〕').replace(/\s+/g, ' ').normalize('NFC').trim()
}

function coordinate(attributes: string, key: string) {
  const value = new RegExp('\\b' + key + '="(-?[\\d.]+)"').exec(attributes)
  return value ? Number(value[1]) : NaN
}

function lineText(words: string[]) {
  return words.filter(Boolean).join(' ')
    .replace(/([A-Za-z])\s*(['’])\s+(s|d|t|ll|re|ve|m)\b/g, '$1$2$3')
    // Some math fonts draw negation as a separate slash before "=".
    .replace(/\u0338\s*([=<>∈≤≥⊂⊃⊆⊇∣∥])|([=<>∈≤≥⊂⊃⊆⊇∣∥])\s*\u0338/g,
      (_, after, before) => ((after ?? before) + '\u0338').normalize('NFC'))
}

// A single inline symbol, fraction or superscript can make the line box
// twice as tall as the surrounding type. Use word boxes for type size and
// keep the original line coordinates for column order and spacing.
function textHeight(line: Line) {
  return line.textHeight ?? line.bottom - line.y
}

const scriptUnit = /^(?:[kMG]?(?:pc|yr)|[kcmμn]?m|[kMGT]?Hz|[mμn]?s)$/
const scriptNumber = /^[+−-]?\d{1,3}(?:\.\d{1,2})?$/
const powerOfTen = /(?:^|[×(\[∼–]\s*)10$/

// Only attach short numeric indices with both a touching right edge and
// vertical displacement. An ordinary "10 - 2" or a baseline "β 1" is not
// sufficient evidence of a power or subscript.
function numberScript(base: string, box: string, mark: Line) {
  if (!scriptNumber.test(mark.text)) return ''
  const variable = /^[α-ωΑ-Ω]$/.test(base)
  const ten = powerOfTen.test(base)
  if (!ten && (mark.text.includes('.') || !variable && !scriptUnit.test(base))) return ''
  const y = coordinate(box, 'yMin')
  const bottom = coordinate(box, 'yMax')
  const h = bottom - y
  const gap = mark.x - coordinate(box, 'xMax')
  const height = mark.bottom - mark.y
  if (!(h > 0 && gap > -0.10 * h && gap < 0.16 * h && height > 0.45 * h && height < 1.03 * h)) return ''
  const small = height < 0.83 * h
  const sub = small && variable && mark.y > y + h * 0.23 && mark.y < y + h * 0.70 && mark.bottom > bottom + h * 0.07
  const sup = mark.y < y + h * (ten ? 0.08 : -0.06) && mark.bottom > y + h * 0.20 && mark.bottom < bottom - h * 0.27 &&
    (small || /^[+−-]/.test(mark.text) && mark.y < y - h * 0.25)
  if (!sub && !sup) return ''
  // A narrow raised "0" in a legacy symbol font may actually be a prime.
  if (sup && mark.text === '0' && mark.right - mark.x < height * 0.40) return '\ufffd'
  const digits = sub ? '₀₁₂₃₄₅₆₇₈₉₊₋' : '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻․'
  return Array.from(mark.text, c => digits['0123456789+-.'.indexOf(c === '−' ? '-' : c)]).join('')
}

function attachNumericScripts(lines: Line[], fields: RegExpMatchArray[], content: string[]) {
  for (let i = 1; i < content.length; i++) {
    if (!scriptNumber.test(content[i])) continue
    const base = content[i - 1]
    if (!/^[α-ωΑ-Ω]$/.test(base) && !powerOfTen.test(base) && !scriptUnit.test(base)) continue
    const box = fields[i][1]
    const script = numberScript(base, fields[i - 1][1], {
      text: content[i], x: coordinate(box, 'xMin'), y: coordinate(box, 'yMin'),
      right: coordinate(box, 'xMax'), bottom: coordinate(box, 'yMax'),
    })
    if (script) {
      content[i - 1] += script
      content[i] = ''
    }
  }
  // A stacked comparison (e.g. > over ~) may split a single baseline
  // into two Poppler lines and leave the exponent on a third line before
  // them. A unit may also have a detached signed exponent. Restrict both
  // to the same block, with a unique raised digit in the exact open slot.
  if (!lines.length || !lines.slice(-4).some(l => l.raised || scriptNumber.test(l.text))) return
  for (let i = 0; i < content.length; i++) {
    const base = content[i]
    const ten = base === '10' && /[=<>≤≥×≈∼]$/.test(i ? content[i - 1] : lines.at(-1)?.text ?? '')
    if (!ten && !(i && /^\d/.test(content[i - 1]) && scriptUnit.test(base))) continue
    const candidates = lines.slice(-4).filter(l => {
      // Poppler can put the *top* of the comparison in the exponent's
      // line. Both sign halves must occupy exactly the same horizontal box.
      if (l.raised) {
        if (!ten || !i || !/^[∼=]$/.test(content[i - 1])) return false
        const lower = fields[i - 1][1]
        if (Math.abs(l.x - coordinate(lower, 'xMin')) > .25 ||
            Math.abs(l.raised.right - coordinate(lower, 'xMax')) > .25 || l.y >= coordinate(lower, 'yMin')) return false
      }
      const digits = l.raised?.digits ?? l
      return (ten ? scriptNumber.test(digits.text) : /^[+−-]\d{1,3}$/.test(digits.text)) &&
        (!fields[i + 1] || digits.right <= coordinate(fields[i + 1][1], 'xMin') + .2) &&
        numberScript(base, fields[i][1], digits)
    })
    if (candidates.length !== 1) continue
    const mark = candidates[0]
    const pos = lines.lastIndexOf(mark)
    if (lines.slice(pos + 1).some(l => l.x < mark.right && l.right > mark.x)) continue
    if (mark.raised) content[i - 1] = mark.raised.sign + ' ' + content[i - 1]
    content[i] += numberScript(base, fields[i][1], mark.raised?.digits ?? mark)
    lines.splice(pos, 1)
  }
}

// In tightly spaced two-column journals Poppler sometimes combines both
// columns in a block or even a line. A recurring right-column origin is a
// stronger signal than the largest space in a single justified sentence.
function columnBlocks(lines: Line[], width: number) {
  const starts = new Map<number, number>()
  let leftCount = 0
  for (const line of lines) {
    const right = line.columns?.[1] ?? line
    if (right.x > width * 0.46 && right.x < width * 0.58 && right.right > width * 0.73) {
      const x = Math.round(right.x)
      starts.set(x, (starts.get(x) ?? 0) + 1)
    }
    if (line.x < width * 0.28 && (line.columns?.[0] ?? line).right < width * 0.55) leftCount++
  }
  const column = [...starts].sort((a, b) => b[1] - a[1])[0]
  if (!column || column[1] < 2 || leftCount < 2) return [lines]
  const edge = column[0]
  const blocks: Line[][] = []
  let left: Line[] = [], right: Line[] = []
  function flush() {
    if (left.length) blocks.push(left)
    if (right.length) blocks.push(right)
    left = []; right = []
  }
  for (const line of lines) {
    if (line.columns && Math.abs(line.columns[1].x - edge) < width * 0.04) {
      left.push(line.columns[0])
      right.push(line.columns[1])
    } else if (line.x >= edge - width * 0.012) right.push(line)
    else if (line.right < edge) left.push(line)
    else {
      flush()
      blocks.push([line])
    }
  }
  flush()
  return blocks
}

// Long collaboration papers can place an unheaded bibliography, hundreds
// of names and numbered addresses after the text. Match only dense runs in
// the same Poppler block. Never turn off the rest of a page or an appendix.
function withoutLists(lines: Line[]) {
  if (lines.length < 2) return lines
  const names = lines.filter(l =>
    [...l.text.matchAll(/(?:^|\s)(?:[A-Z]\.\s*){1,4}(?:\p{Ll}{1,4}\s+){0,3}\p{Lu}[\p{L}’.'-]+,\s*\d{1,3}\b/gu)].length >= 2)
  if (names.length >= 2) {
    const remove = new Set(names)
    lines = lines.filter(l => !remove.has(l))
  }
  const consecutive = (ids: Array<{ i: number; n: number }>, gap: number) => ids.length >= 3 &&
    ids.every((id, k) => !k || id.n === ids[k - 1].n + 1 && id.i - ids[k - 1].i <= gap)
  const labels = lines.flatMap((l, i) => {
    const id = /^([1-9]\d{0,2})(?:$|(?=\s?\p{Lu}))/u.exec(l.text)
    return id ? [{ i, n: Number(id[1]) }] : []
  })
  const address = /\b(?:universit\p{L}*|institut\p{L}*|department|observator\p{L}*|college|laborator\p{L}*|cent(?:er|re)|school)\b/iu
  if (consecutive(labels, 4) && lines.filter(l => address.test(l.text) && l.text.includes(',')).length >=
      Math.max(3, Math.ceil(labels.length * 0.6))) {
    // The superscript at the top of a column may be in its own block.
    const start = labels[0].i
    const end = labels.at(-1)!.i
    lines = lines.filter((line, i) => {
      if (i >= start && i <= end) return /[.!?]$/.test(line.text) && prose(line.text) && !address.test(line.text)
      if (i > end + 1 || i < start - 2) return true
      return !(address.test(line.text) || /,\s*[^,]+\s*\d{4,6},/.test(line.text))
    })
  }
  const refs = lines.flatMap((l, i) => {
    const id = /^\[(\d{1,4})\]\s+/.exec(l.text)
    return id ? [{ i, n: Number(id[1]) }] : []
  })
  // Long author lists can wrap an entry onto seven or eight lines.
  if (consecutive(refs, refs.length >= 6 ? 8 : 6) &&
      refs.filter(m => /\b(?:[A-Z]\.\s+[A-Z]|et al\.|doi:)|\((?:19|20)\d{2}\)/.test(lines[m.i].text)).length >= Math.ceil(refs.length * 0.6)) {
    // A column can open on the tail of the previous citation. Discard it
    // only with a hanging indent and an explicit DOI or arXiv identifier.
    const start = refs[0].i
    const origin = lines[start].x
    const prefix = lines.slice(0, start)
    const continuation = start <= 3 && prefix.every(l => l.x > origin + 3) &&
      prefix.some(l => /(?:doi:\s*10\.|arxiv:\s*\d)/i.test(l.text))
    let end = refs.at(-1)!.i + 1
    while (end < lines.length && lines[end].x > origin + 3 &&
      !/^(?:appendix|supplementary|abstract)/i.test(lines[end].text) && !letterHeading.test(lines[end].text)) end++
    lines = continuation ? lines.slice(end) : [...prefix, ...lines.slice(end)]
  }
  return lines
}

// Do not flatten a program's indentation and side comments into sentences.
// Isolated arrows and "if" clauses in mathematical prose are insufficient.
function withoutPseudocode(lines: Line[]) {
  const control = /^(?:(?:while|for)\s+.+\s+do|if\s+.+\s+then|end\s+(?:if|for|while|function)|function\s+\w+\(.*\))$/i
  const numbered = lines.flatMap((l, i) => {
    const n = /^(\d{1,3}):\s*(.*)$/.exec(l.text)
    return n ? [{ i, n: Number(n[1]), text: n[2] }] : []
  })
  const first = numbered[0], last = numbered.at(-1)
  if (numbered.length >= 3 && last && control.test(first.text) && /^end\s+/i.test(last.text) &&
      numbered.every((entry, i) => entry.n === first.n + i)) {
    return [...lines.slice(0, first.i), ...lines.slice(last.i + 1)]
  }
  const marks = lines.flatMap((l, i) => control.test(l.text) || /^⊲|^[^.!?]{1,24}←/.test(l.text) ? [i] : [])
  if (marks.length < 3 || marks.length * 2 < marks.at(-1)! - marks[0] + 1 ||
      !marks.some(i => control.test(lines[i].text))) return lines
  return [...lines.slice(0, marks[0]), ...lines.slice(marks.at(-1)! + 1)]
}

interface PdfSourceInfo {
  pages: number
  textPages: number
  orientation?: 'preview' | 'unknown'
}

// Poppler's word coordinates include /Rotate, while some versions still
// report the unrotated CropBox as the page size. Only swap on a confirmed
// match. Rotations of 180 degrees leave the visible width and height intact.
async function orientPages(file: string, pages: Page[]): Promise<PdfSourceInfo['orientation']> {
  const binary = resolveBin('pdfinfo')
  if (binary) {
    try {
      const { stdout } = await promisify(execFile)(binary, ['-f', '1', '-l', String(pages.length), '-box', file], {
        cwd: path.dirname(file), env: compilerEnv(binary), windowsHide: true, timeout: 12_000,
        maxBuffer: 512 * 1024, encoding: 'utf8', killSignal: 'SIGKILL',
      })
      const pair = /^Page[ \t]+(\d{1,3})[ \t]+size:[ \t]+([\d.]+) x ([\d.]+) pts[^\r\n]{0,80}\r?\nPage[ \t]+\1[ \t]+rot:[ \t]+(-?(?:0|90|180|270))[ \t]*\r?$/gm
      const rows = [...stdout.matchAll(pair)]
      const matches = (page: Page, w: number, h: number) => Math.abs(page.width - w) < .1 && Math.abs(page.height - h) < .1
      if (rows.length === pages.length && rows.every(([, n, w, h, angle], i) =>
        +n === i + 1 && (matches(pages[i], +w, +h) || (+angle % 180 !== 0 && matches(pages[i], +h, +w))))) {
        for (const [i, page] of pages.entries()) {
          const [, , w, h, angle] = rows[i]
          if (+angle % 180 && matches(page, +w, +h)) {
            [page.width, page.height] = [page.height, page.width]
          }
        }
        return
      }
    } catch { /* Try the rendered CropBox if metadata is unavailable. */ }
  }

  // A tiny raster gives the visible orientation without guessing from
  // hidden text outside the crop. Check the full set before changing any page.
  const renderer = resolveBin('pdftoppm')
  if (renderer) {
    try {
      const { stdout } = await promisify(execFile)(renderer,
        ['-gray', '-cropbox', '-scale-to', '32', '-l', String(pages.length), file], {
          cwd: path.dirname(file), env: compilerEnv(renderer), windowsHide: true, timeout: 8_000,
          maxBuffer: 1024 * 1024, encoding: 'buffer', killSignal: 'SIGKILL',
        })
      const sizes: [number, number][] = []
      const stream = new PageStream((_, w, h) => sizes.push([w, h]))
      stream.feed(stdout)
      if (stream.complete() && sizes.length === pages.length) {
        let reliable = true
        for (const [i, page] of pages.entries()) {
          const [w, h] = sizes[i]
          const short = Math.max(w, h) * Math.min(page.width, page.height) / Math.max(page.width, page.height)
          if (Math.abs(Math.min(w, h) - short) >= 1.2 || (Math.abs(w - h) < 2 && Math.abs(page.width - page.height) > .1)) {
            reliable = false
          } else if ((w - h) * (page.width - page.height) < 0) {
            [page.width, page.height] = [page.height, page.width]
          }
        }
        return reliable ? 'preview' : 'unknown'
      }
    } catch { /* Keep the original page and signal the missing check. */ }
  }
  return 'unknown'
}

function landscape(page: Page) {
  return page.width > page.height * 1.15
}

async function extract(file: string) {
  const binary = resolveBin('pdftotext')
  if (!binary) throw new Error('没有找到 pdftotext。请安装包含此工具的 Poppler 或 MiKTeX。')
  let xml: string
  try {
    const result = await promisify(execFile)(binary, [
      '-l', String(maxPages + 1), '-bbox-layout', '-cropbox', '-enc', 'UTF-8', file, '-',
    ], {
      cwd: path.dirname(file), env: compilerEnv(binary), windowsHide: true, timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', killSignal: 'SIGKILL',
    })
    xml = result.stdout
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { killed?: boolean }
    if (err.killed || err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new Error('PDF 的文字布局过大或提取超时，已停止处理。')
    }
    throw new Error('无法读取 PDF 文字，请检查文件是否损坏、加密或禁止提取。')
  }
  const raw = [...xml.matchAll(/<page\b([^>]*)>([\s\S]*?)<\/page>/g)]
  if (raw.length > maxPages) throw new Error('仅提供 PDF 的论文最多支持 ' + maxPages + ' 页。')
  if (!raw.length || !xml.includes('</doc>')) throw new Error('无法读取完整的 PDF 页面结构。')
  const pages: Page[] = raw.map(([, attrs]) => {
    const width = coordinate(attrs, 'width')
    const height = coordinate(attrs, 'height')
    if (!(width > 0 && height > 0 && Number.isFinite(width + height))) throw new Error('PDF 页面尺寸无效。')
    return { width, height, blocks: [] }
  })
  const orientation = await orientPages(file, pages)
  for (const [index, page] of raw.entries()) {
    const { width, height, blocks } = pages[index]
    for (const block of page[2].matchAll(/<block\b[^>]*>([\s\S]*?)<\/block>/g)) {
      const lines: Line[] = []
      for (const line of block[1].matchAll(/<line\b([^>]*)>([\s\S]*?)<\/line>/g)) {
        const [x, y, right, bottom] = ['xMin', 'yMin', 'xMax', 'yMax'].map(key => coordinate(line[1], key))
        if (!(x < right && y < bottom) || x < -1 || right > width + 1 || y < -1 || bottom > height + 1) continue
        if (bottom - y > height / 10) continue // e.g. the rotated arXiv identifier
        const fields = [...line[2].matchAll(/<word\b([^>]*)>([^<]*)<\/word>/g)]
        const content = fields.map(m => plainWord(m[2]))
        joinCompounds(content, i => {
          const box = fields[i][1]
          return { x: coordinate(box, 'xMin'), right: coordinate(box, 'xMax'),
            y: coordinate(box, 'yMin'), bottom: coordinate(box, 'yMax') }
        })
        attachNumericScripts(lines, fields, content)
        // Legacy TeX math fonts sometimes expose the overprinted negation
        // slash as a zero-width “6”. Never replace a normally spaced digit.
        for (let i = 1; i < content.length; i++) {
          if (content[i - 1] !== '6' || !/^[=<>∈≤≥⊂⊃⊆⊇∣∥]$/.test(content[i])) continue
          const x = coordinate(fields[i - 1][1], 'xMin')
          if (x === coordinate(fields[i - 1][1], 'xMax') && x === coordinate(fields[i][1], 'xMin')) {
            content[i - 1] = '\u0338'
          }
        }
        // Small caps often alternate font sizes within a word. Rejoin only
        // adjacent capital runs whose physical gap is below a normal space.
        for (let i = 1; i < content.length; i++) {
          if (!/^[A-Z-]+$/.test(content[i - 1]) || !/^[-A-Z]+[:.]?$/.test(content[i])) continue
          const gap = coordinate(fields[i][1], 'xMin') - coordinate(fields[i - 1][1], 'xMax')
          if (gap > -1 && gap < (bottom - y) * 0.10) {
            content[i] = content[i - 1] + content[i]
            content[i - 1] = ''
          }
        }
        const text = lineText(content)
        if (!text || /^arXiv:\s*\S+\/?\d+/i.test(text)) continue
        const row: Line = { x, y, right, bottom, text }
        if (content.length === 2 && /^[<>]$/.test(content[0]) && scriptNumber.test(content[1])) {
          const box = fields[1][1]
          row.raised = { sign: content[0], right: coordinate(fields[0][1], 'xMax'),
            digits: { text: content[1], x: coordinate(box, 'xMin'), y: coordinate(box, 'yMin'),
              right: coordinate(box, 'xMax'), bottom: coordinate(box, 'yMax') } }
        }
        if (prose(text)) {
          const heights: number[] = []
          for (let i = 0; i < content.length; i++) {
            if (!/[A-Za-z]{2,}/.test(content[i])) continue
            const h = coordinate(fields[i][1], 'yMax') - coordinate(fields[i][1], 'yMin')
            if (h > 0 && h <= bottom - y + 0.01) heights.push(h)
          }
          if (heights.length >= 2) {
            heights.sort((a, b) => a - b)
            row.textHeight = heights[Math.floor(heights.length / 2)]
          }
        }
        if (x < width * 0.28 && right > width * 0.73) {
          for (let i = 1; i < fields.length; i++) {
            const start = coordinate(fields[i][1], 'xMin')
            if (start < width * 0.46 || start > width * 0.58) continue
            const end = coordinate(fields[i - 1][1], 'xMax')
            if (!(start - end > width * 0.013 && end > width * 0.31)) continue
            row.columns = [{ ...row, right: end, text: lineText(content.slice(0, i)) },
              { ...row, x: start, text: lineText(content.slice(i)) }]
            break
          }
        }
        lines.push(row)
      }
      const retained = withoutLists(lines)
      if (retained.length) blocks.push(...columnBlocks(retained, width))
    }
  }
  return { pages, orientation }
}

function marginKey(page: Page, line: Line) {
  if (line.y > page.height * 0.105 && line.bottom < page.height * 0.895) return ''
  // Page numbers vary at the edges. Replacing *all* numbers also erases
  // distinct lines of results when only the measurements differ.
  return (line.y < page.height / 2 ? 'top:' : 'bottom:') + line.text.toLowerCase()
    .replace(/^(?:page\s+)?\d+(?=\s|$)|(?:page\s+)?\b\d+(?:\s+of\s+\d+)?$/g, '#')
}

function runningMatter(pages: Page[]) {
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const page of pages) {
    const keys = new Set(page.blocks.flat().map(line => marginKey(page, line)).filter(Boolean))
    for (const key of keys) {
      if (seen.has(key)) repeated.add(key)
      seen.add(key)
    }
  }
  return repeated
}

function words(text: string) {
  return text.match(/[A-Za-z]{2,}/g) ?? []
}

function prose(text: string) {
  const terms = words(text)
  // Repeated two-letter variables can otherwise add up to a sentence.
  if (/[=∗∇∥≤≥±]/.test(text) && !terms.some(t => /[a-z]{4}/i.test(t)) && !connectsWords.test(text)) return false
  const lower = terms.filter(t => /^[a-z]/.test(t) && !/^(?:sin|cos|tan|log|exp|lim|prod|sum|frac|sqrt|min|max|det|mod)$/.test(t))
  return terms.length >= 4 && lower.length >= 2 && terms.join('').length >= 16
}

const connectsWords = /\b(?:we|our|the|this|these|that|and|for|from|with|which|is|are|was|were)\b/i
const measured = /[=≈]\s*\(?\d+(?:\.\d+)?\s*±\s*\d/
const omittedExpression = '\ufffc'

function continuesMeasurement(part: Line, next: Line, height: number, step: number) {
  if (!/[=≈]$/.test(part.text) || !prose(part.text) || Math.abs(next.x - part.x) > 2.2 * height ||
      next.y <= part.y || next.y - part.bottom > step || /[\p{Co}\ufffd]|[α-ωΑ-Ω]\s+\d/u.test(next.text)) return false
  // A wrapped parameter list or value with a unit can be nearly all
  // numbers. Require explicit syntax, not just a digit at the start.
  return /^[+−-]?(?:\d+(?:\.\d+)?|\.\d+)[,;]\s*[α-ωΑ-ΩA-Za-z][₀-₉]*\s*[=≈]\s*[+−-]?(?:\d|\.\d)/.test(next.text) ||
    /^[+−-]?\d+(?:\.\d+)?(?:\s*×\s*10[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+)?\s*(?:radians?|[kMG]?pc|[kcmμn]?m|[kMGT]?Hz|[mμn]?s)\b/.test(next.text)
}

function dataLine(text: string, inParagraph = false) {
  const operators = (text.match(/[=∑∫∏√∂∇±×÷≈≤≥∞∈∝∥⊂⊃⊕≡∧∨→∗^|]/g) ?? []).length
  const numbers = (text.match(/\d+(?:[.,]\d+)?/g) ?? []).length
  const terms = words(text)
  const numeric = operators >= 2 && terms.length < operators * 3 || numbers >= 3 && numbers >= terms.length
  // Quantitative prose often contains more numbers than words, e.g.
  // confidence intervals in abstracts or the shape of a predicted tensor.
  // Some legacy math fonts map equations to fractions and Icelandic letters.
  // Leave such ambiguous sequences on the original page.
  const narrative = numeric && (numbers > 0 || /\b[a-z]{4,}\b/.test(text)) &&
    (operators <= terms.length || operators <= terms.length * 2 && /\b(?:[a-z]{2,}\s+){2,}[a-z]{3,}\b/i.test(text)) &&
    prose(text) &&
    !/[¼½].*[ðÞþ]/.test(text) && connectsWords.test(text) &&
    terms.filter(t => /^[a-z]{3}/.test(t) && !/^(?:sin|cos|tan|log|exp|min|max|sqrt)$/.test(t)).length >= 2
  const measurement = inParagraph && measured.test(text) && !/[\p{Co}\uFFFD]/u.test(text)
  // A complete parameter statement may have only a few alphabetic words.
  // Only recognize an explicit reporting verb and an attached power of ten.
  const reported = /^We (?:use|adopt|set|choose|assume|measure|obtain|find) [a-zA-Zα-ω]+\s*[=≈]\s*[+\d−-]/.test(text) &&
    /×\s*10[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+/.test(text) && /[,;.]$/.test(text)
  return numeric && !narrative && !measurement && !reported ||
    /^(?:https?:\/\/|www\.|doi:|©)/i.test(text) ||
    /^(?:\d+\s+)?(?:print\(|def\s+\w+\(|(?:\w+\.)+\w+\(|\w+\s*=\s*[\w.]+\()/.test(text) ||
    /[\uE000-\uF8FF\uFFFD]{2,}/.test(text)
}

function joined(before: string, next: string) {
  if (!before) return next
  if (before.endsWith('\u00ad')) return before.slice(0, -1) + next
  if (identifierContinues(before, next)) return before + next
  if (/[a-zA-Z]{2}[-‐]$/.test(before) && /^[a-z]/.test(next)) {
    const compound = /\b(?:self|cross|real|well|non|high|low|fine|open|state|end|zero|few|large|small|long|short|one|two|three|part|full)-$/i
    const suffix = /^(?:[a-z]+-|(?:based|level|wise|related|free|driven|specific|trained|training|modal|scale|task|class|stage|view|label|resolution)\b)/
    return (compound.test(before) || suffix.test(next) ? before : before.slice(0, -1)) + next
  }
  return before + ' ' + next
}

function identifierContinues(before: string, next: string) {
  return /\b[A-Z][A-Z0-9]{1,15}-$/.test(before) && /^[A-Z]{0,4}\d[A-Z0-9-]{2,}\b/.test(next)
}

const bibliography = /^(?:\d+\.?\s+)?(?:references|bibliography|literature cited|r\s*eferences)\s*:?$/i
const subsectionNumber = /^(?:\d{1,2}|[A-Z])(?:\.\d{1,2}){1,3}\.?$/
const caption = /^(?:fig(?:ure)?\.?|table)\s+(?:[A-Z]?\d+(?:\.\d+)*|[IVXL]+)\s*[.:\u2013\u2014-]/i
const citation = /^(?:\[\d+\]\s+|\d+\.\s+[A-Z]\.|[\p{L}’'-]+,\s*[A-Z]\.)|\b(?:doi:|arxiv:|et al\.?\s*\(?(?:19|20)\d\d)/iu
const citationTail = /^(?:(?:\p{Lu}\.\s*){1,4}\p{Lu}[\p{L}’'-]+,\s*){2,}(?:and\s+)?et al\.,\s+\p{Lu}/u
const appendix = /^(?:(?:the )?appendi(?:x|ces)\b|supplement(?:ary)?\b|acknowledg(?:e)?ments?\b)/i
const letterHeading = /^[A-Z](?:\.\d+)*\.?\s+[A-Z][\p{L}\d ()'/:=-]{2,100}$/u
const headingText = /^(?:abstract|introduction|conclusions?|discussion|results?|related work|experiments?|methods?|background|evaluation|summary|limitations)$/i
const acknowledgments = /^(?:(?:[A-Z]|\d{1,2})(?:\.\d+)*\.?\s+)?acknowledg(?:e)?ments?[.:]?$/i
// A bare @ is also used in Recall@k, NDCG@10 and mAP@0.5.
const contact = /@\s*(?:[a-z\d_-]+\.)+[a-z]{2,}\b|orcid\.org\/|e-?mail:|correspondence to:|authors?[’']?\s+addresses:|ACM Reference Format:/i
const author = /[∗†‡¶]|,\s*\d{1,2}\b.{0,50},\s*\d{1,2}\b|\b(?:university|department of|institute (?:of|for)|laborator(?:ies|y)|school of|affiliations|collaboration)\b/i
const abstract = /^a\s*bstract\b/i
const imprint = /^(?:draft version|published (?:as|in)|journal of|printed |submitted |arxiv:|mon\. not\.|preprint|IEEE transactions|astronomy & astrophysics|the date of receipt)/i

// Consider only a prominent line spanning the centre of page one. Do not
// use the abstract as a title, or combine lines from separate text blocks.
function titleLines(page: Page, height: number, abstractY: number) {
  for (const block of page.blocks) {
    const top = block[0]
    const size = top.bottom - top.y
    if (top.y >= Math.min(abstractY, page.height * 0.30) || top.x > page.width * 0.45 ||
        top.right < page.width * 0.55 || top.right - top.x < page.width * 0.30 ||
        size < height * (Number.isFinite(abstractY) ? 0.95 : 1.15) ||
        words(top.text).length < 3 || contact.test(top.text) || author.test(top.text) ||
        imprint.test(top.text) || /^(?:fig(?:ure)?\.?|table|we|this|our)\s/i.test(top.text)) continue
    const result = [top]
    for (const line of block.slice(1, 4)) {
      if (line.y >= abstractY || line.y - result.at(-1)!.y > size * 2 ||
          Math.abs(line.bottom - line.y - size) > size * 0.14 ||
          (Math.abs(line.x - top.x) > size * 2 && Math.abs(line.x + line.right - page.width) > page.width * 0.15) ||
          contact.test(line.text) || author.test(line.text) || abstract.test(line.text) ||
          /^(?:we|this|our)\s/i.test(line.text)) break
      result.push(line)
    }
    return new Set(result)
  }
  return new Set<Line>()
}

// Manuals can contain entire pages of literal diagrams. The original
// page retains every line of code. Only omit commands in executable form,
// not sentences explaining a command or a mathematical construction.
function diagramCommand(text: string) {
  return /^(?:\d{1,3}\s+)?\\(?:feynmandiagram|diagram\*?|vertex|node|draw|path|tikzfeynmanset|tikzset|coordinate|filldraw)\s*(?:\*?\s*[[{(]|at\s*\()/.test(text) ||
    /--\s*\[(?:half|quarter)\s+(?:left|right)\]\s*\w+\s*--\s*\[/.test(text) ||
    /^(?:\{?\s*\[same layer\]\s*)?(?:\(?[a-z]\w{0,12}\)?\s*(?:\[[^\]]{1,128}\]\s*)?)?--\s*\[[^\]]{0,110}\b(?:fermion|photon|boson|gluon|scalar|edge label|momentum)\b/i.test(text)
}

function paragraphs(page: Page, repeated: Set<string>, first: boolean) {
  const parts: Paragraph[] = []
  const all = page.blocks.flat()
  const diagrams = all.some(line => diagramCommand(line.text))
  const indexPage = all.some(line => /\b(?:index|indices)\b/i.test(line.text)) &&
    all.filter(line => /\bkey\s*,\s*\d{1,3}$/.test(line.text)).length >= 2
  // Poster columns can be narrow relative to a wide sheet. Recover prose
  // and explicit figure captions without accepting short chart labels.
  const widePage = landscape(page)
  const measure = widePage ? Math.max(page.height, .60 * page.width) : page.width
  const samples = all.filter(l => l.right - l.x > measure * 0.20 && prose(l.text))
  const heights = samples.map(textHeight).sort((a, b) => a - b)
  const bodyHeight = heights[Math.floor(heights.length / 2)] ?? page.height * 0.012
  const boxes = samples.map(l => l.bottom - l.y).sort((a, b) => a - b)
  const boxHeight = boxes[Math.floor(boxes.length / 2)] ?? bodyHeight
  const abstractY = first ? Math.min(...all.filter(l => abstract.test(l.text)).map(l => l.y)) : Infinity
  const title = first ? titleLines(page, bodyHeight, abstractY) : new Set<Line>()
  // Font bounding boxes can be less than half the actual line spacing.
  // Use observed baselines to keep paragraphs intact in such templates.
  const steps = page.blocks.flatMap(block => block.slice(1).flatMap((line, i) => {
    const step = line.y - block[i].y
    // Compact numeric tables can contain hundreds of much shorter rows.
    return step >= boxHeight && step < page.height / 25 && (prose(line.text) || prose(block[i].text)) ? [step] : []
  })).sort((a, b) => a - b)
  const lineStep = steps[Math.floor(steps.length / 2)] ?? boxHeight * 1.35
  // Some templates set a subsection number and its title in separate
  // blocks at body size. A table value must not become a section number.
  const alignedSubsections = new Set(page.blocks.flatMap(block => {
    const n = block[0]
    return block.length === 1 && subsectionNumber.test(n.text) && n.bottom - n.y >= bodyHeight * 0.95 &&
      samples.some(l => Math.abs(l.x - n.x) < bodyHeight * 0.45) ? [n] : []
  }))
  const sectionNumbers = all.filter(l => /^(?:\d+|[A-Z])(?:\.\d+)*\.?$/.test(l.text) &&
    (l.bottom - l.y > bodyHeight * 1.04 || /^[A-Z]$/.test(l.text) || alignedSubsections.has(l)) && l.y > page.height * 0.06)
  const detachedLabels = all.filter(l => l.text.match(caption)?.[0] === l.text)
  for (const raw of page.blocks) {
    const block = withoutPseudocode(raw)
    if (!block.length) continue
    const titlePart = block.filter(l => title.has(l))
    if (titlePart.length) {
      const text = titlePart.map(l => l.text).reduce((s, t) =>
        /[A-Z]{3}-$/.test(s) && /^[A-Z]{2,}\b/.test(t) ? s.slice(0, -1) + t : joined(s, t))
      parts.push({ ...titlePart[0], text, heading: true })
    }
    const front = first && block[0].y < (Number.isFinite(abstractY) ? abstractY : page.height * 0.30)
    const byline = Number.isFinite(abstractY) && title.size && block.length <= 4 &&
      !/^(?:fig(?:ure)?\.?|table)\s/i.test(block[0].text) &&
      (!/[.!?]$/.test(block.at(-1)!.text) || !prose(block.map(l => l.text).join(' ')))
    const metadata = front && (byline || block.some(l => author.test(l.text) || imprint.test(l.text)))
    const hasContact = block.some(l => contact.test(l.text))
    const hasAbstract = block.some(l => abstract.test(l.text))
    if (hasContact && !hasAbstract) continue
    // A small numeric superscript touching a dense block at the bottom of
    // the page identifies a footnote. Its first and last lines can be much
    // smaller than the body type on equation-heavy pages.
    const note = block[0]
    const footnote = note.y > page.height * .70 && block.length >= 2 &&
      block.filter(l => prose(l.text)).length >= 2 && all.some(n =>
        /^\d{1,3}$/.test(n.text) && n.right <= note.x && note.x - n.right < bodyHeight * .40 &&
        n.y < note.y && note.y - n.y < bodyHeight * .45 && textHeight(n) < textHeight(note) * .85)
    // A list of measured parameters can wrap in the middle of a paragraph.
    // Detached error bars do not have a reliable linear reading order.
    const measurements = block.some(l => measured.test(l.text)) &&
      block.filter(l => prose(l.text)).length >= 2 && !block.some(l => /^\+\d+\.\d+$/.test(l.text))
    let part: Line | undefined
    let size = 0
    let firstX = 0
    let baseline = 0
    let omittedMath = false
    function flush() {
      if (!part) return
      let t = part.text.replace(/\u00ad/g, '').trim()
      if (detachedLabels.length && /^[A-Z]/.test(t) && !caption.test(t) && words(t).length >= 2) {
        const label = detachedLabels.find(l => l.right <= firstX && firstX - l.right < size * 2 &&
          !(l.x < page.width * .46 && firstX > page.width * .52) &&
          Math.abs(l.bottom - part!.y - size) < size * .25 && textHeight(l) >= size * .75)
        if (label) t = label.text + ' ' + t
      }
      // ACM appendices can use separate, small-cap A/B/C labels and titles.
      // Pair only tightly aligned blocks with the same text height.
      const uppercase = /^[A-Z][A-Z \d/-]{3,90}$/.test(t) && words(t).length >= 2
      const section = /^[A-Z]/.test(t) && sectionNumbers.find(l =>
        ((size > bodyHeight * 1.04 && l.bottom - l.y > bodyHeight * 1.04) ||
          (alignedSubsections.has(l) && part!.bottom - part!.y < size * 1.25 &&
            Math.abs(l.bottom - l.y - size) < size * 0.10 && !/[.!;:]$/.test(t) && /[a-zA-Z]{3}/.test(t)) ||
          (uppercase && /^[A-Z]$/.test(l.text) && Math.abs(l.bottom - l.y - size) < size * 0.15)) &&
        Math.abs(l.y - part!.y) < size * 0.3 && l.right <= part!.x && part!.x - l.right < size * 3)
      if (section) t = section.text + ' ' + t
      const sentence = prose(t) && (/^(?:[a-z]|Recall that\b|We\b|This\b|Our\b)/.test(t) || /[,;-]$/.test(t))
      const gridLabel = !section && size < bodyHeight * 1.05 && part.right - part.x < page.width * 0.20 &&
        /^(?:methods?|results?|\d+\s+[A-Z])/i.test(t) && all.filter(l =>
          (l.right <= part!.x || l.x >= part!.right) && Math.abs(l.y - part!.y) < size * 0.30).length >= 2
      const formula = !section && !appendix.test(t) && /^(?:\[|min\s+max\b|max\s+min\b)|[=∑∫∇±≈≤≥∈∥⊕≡→]/.test(t)
      const heading = t.length <= 220 && !gridLabel && !formula && !/^abstract\W+.+/i.test(t) &&
        (headingText.test(t) || bibliography.test(t) || acknowledgments.test(t) ||
        (!!section && (uppercase || alignedSubsections.has(section))) ||
        (!sentence && size > bodyHeight * 1.10 && words(t).length >= 1 && !/[=∑∫]|(?:[.,]\d+|\d{4})\b|[.!?]$/.test(t)
          && (part.right - part.x > page.width * 0.18 || !!section)) ||
        /^(?:appendi(?:x|ces)|supplementary)\b/i.test(t) ||
        (size > bodyHeight * 0.96 && /^(?:\d{1,2}|[A-Z])(?:\.\d+)*\.?\s+[A-Z][^,.]{1,82}$/.test(t)))
      const shortClause = formula && words(t).length >= 3 && /\b[a-z]{4,}\b/.test(t) &&
        (connectsWords.test(t) || /\b(?:if|when|by)\b/i.test(t))
      const panel = widePage && prose(t) && (caption.test(t) ? part.right - part.x > measure * .12 :
        part.right - part.x > measure * .18 && words(t).length >= 8 && connectsWords.test(t))
      const short = part.right - part.x > measure * .10 && briefExplanation(t)
      if (heading || panel || short || (part.right - part.x > page.width * 0.18 && (prose(t) || shortClause))) {
        parts.push({ ...part, text: t, heading })
      }
      part = undefined
    }
    for (const line of block) {
      const address = first && /^(?:depts?\.?|departments?)\s+of\b.+,/i.test(line.text) &&
        all.some(n => /^\d{1,3}$/.test(n.text) && n.right <= line.x && line.x - n.right < bodyHeight &&
          Math.abs(n.y - line.y) < bodyHeight * 0.5 && n.bottom - n.y < (line.bottom - line.y) * 0.8)
      if (diagrams && (diagramCommand(line.text) || /^%{1,3}\s+\D/.test(line.text)) ||
          indexPage && /\bkey\s*,\s*\d{1,3}$/.test(line.text) ||
          /^(?:execute at (?:begin|end)\s+[a-z]+|every\s+[a-z ]{1,60}\s+key)\s*,\s*\d{1,3}$/.test(line.text) ||
          address || title.has(line) || contact.test(line.text) || citationTail.test(line.text) ||
          (line.y < abstractY && (hasContact || metadata))) {
        flush()
        omittedMath = false
        continue
      }
      const height = line.bottom - line.y
      // Superscripts can increase the median line box on equation-heavy
      // pages. Keep normal prose near that threshold, but not tiny labels.
      const minHeight = caption.test(line.text) && (prose(line.text) || briefExplanation(line.text)) ? (widePage ? .45 : .55) :
        footnote && prose(line.text) ? .50 :
        connectsWords.test(line.text) && prose(line.text) && line.right - line.x > page.width * 0.25 ? 0.63 : 0.70
      const expected = /[A-Za-z]{3,}/.test(line.text) ? bodyHeight : boxHeight
      const continuedWord = part && /[a-z]{2}[-‐]$/.test(part.text) && /^[a-z]{3}/.test(line.text) &&
        prose(line.text) && line.y > baseline && line.y - baseline < lineStep * 1.5 &&
        Math.abs(line.x - part.x) < bodyHeight * 2 && !/[\p{Co}\uFFFD]/u.test(line.text)
      if ((!hasAbstract && repeated.has(marginKey(page, line))) || height < expected * minHeight ||
          (!continuedWord && !identifierContinues(part?.text ?? '', line.text) && (dataLine(line.text, measurements) || /^[\d .–-]+$/.test(line.text)) &&
            !(part && continuesMeasurement(part, line, bodyHeight, lineStep)))) {
        // A stacked fraction or display can be detached from the clause
        // it completes. Mark a gap only where the punctuation confirms it.
        const unfinished = part && /[=≈≤≥∈]$/.test(part.text)
        omittedMath = (/[=−∑∫∇±≈≤≥∈∥∗]/.test(line.text) || !!unfinished && /^[+\-−]?\d/.test(line.text)) && !prose(line.text)
        if (omittedMath && part && unfinished) part.text += ' ' + omittedExpression
        flush()
        continue
      }
      if (part && (abstract.test(line.text) || /^abstract$/i.test(part.text) ||
          line.y - baseline > lineStep * 1.55 || line.y < part.y - bodyHeight ||
          (line.x - part.x > bodyHeight && /[.!?]$/.test(part.text)))) flush()
      baseline = line.y
      if (!part) {
        part = { ...line }
        firstX = line.x
        if (omittedMath && /^[.,]\s/.test(line.text)) {
          const previous = parts.at(-1)
          if (previous?.text.endsWith(omittedExpression)) {
            previous.text += line.text[0]
            part.text = line.text.slice(1).trimStart()
          } else part.text = omittedExpression + line.text
        }
        size = textHeight(line)
      } else {
        // A detached right-hand side above a short sentence on the left
        // cannot be linearized by simply concatenating their glyphs.
        if (part.x > line.right && /^=/.test(part.text) && !prose(part.text) && prose(line.text)) {
          part.text = omittedExpression
        }
        part.text = joined(part.text, line.text)
        part.x = Math.min(part.x, line.x)
        part.right = Math.max(part.right, line.right)
        part.bottom = Math.max(part.bottom, line.bottom)
      }
      omittedMath = false
    }
    flush()
  }
  // A bold first line of a caption can be a separate PDF block. It may
  // even end mid-word. Rejoin only after ordering columns, and only at
  // the next baseline with the same left edge and an unfinished phrase.
  const ordered: Paragraph[] = []
  for (const item of readingOrder(parts, page.width)) {
    const prev = ordered.at(-1)
    if (prev && !item.heading && caption.test(prev.text) && /[a-zA-Z\-‐]$/.test(prev.text) &&
        /^[a-z]/.test(item.text) && Math.abs(prev.x - item.x) < bodyHeight * .5 &&
        item.y > prev.y && item.y - prev.bottom > -bodyHeight * .25 && item.y - prev.bottom < bodyHeight * .85) {
      prev.text = joined(prev.text, item.text)
      prev.bottom = item.bottom
      prev.right = Math.max(prev.right, item.right)
    } else ordered.push(item)
  }
  return ordered
}

// Full-width titles and captions are boundaries. Within each band, finish
// the left column before starting the right one, regardless of PDF draw order.
function readingOrder(parts: Paragraph[], width: number) {
  const sorted = parts.sort((a, b) => a.y - b.y || a.x - b.x)
  const wide = (p: Paragraph) => p.x < width * 0.45 && p.right > width * 0.55
  const left = (p: Paragraph) => (p.x + p.right) / 2 < width / 2
  const narrow = sorted.filter(p => !wide(p) && p.right - p.x >= width * 0.21 && !p.heading)
  if (!narrow.some(left) || !narrow.some(p => !left(p))) return sorted
  const out: Paragraph[] = []
  let band: Paragraph[] = []
  function flush() {
    out.push(...band.filter(left), ...band.filter(p => !left(p)))
    band = []
  }
  for (const item of sorted) {
    if (wide(item)) {
      flush()
      out.push(item)
    } else band.push(item)
  }
  flush()
  return out
}

function splitLong(text: string) {
  const result: string[] = []
  while (text.length > maxParagraph) {
    const first = text.slice(0, maxParagraph)
    const sentence = Math.max(first.lastIndexOf('. '), first.lastIndexOf('? '), first.lastIndexOf('! '))
    const space = first.lastIndexOf(' ')
    const end = sentence > maxParagraph / 2 ? sentence + 1 : space > 0 ? space : maxParagraph
    result.push(text.slice(0, end))
    text = text.slice(end).trimStart()
  }
  return [...result, text]
}

// No PDF string goes into a command name, option, path, label or comment.
// Escape carets individually, before TeX can reinterpret a ^^ sequence.
const escapes: Record<string, string> = {
  '\\': '\\textbackslash{}', '^': '\\textasciicircum{}', '~': '\\textasciitilde{}',
  '%': '\\%', '$': '\\$', '&': '\\&', '_': '\\_', '#': '\\#', '{': '\\{', '}': '\\}',
}

// Fixed math commands work with the default XeTeX fonts. Each math run
// becomes a protected token before any text is sent for translation.
const symbols: Record<string, string> = {
  'α': 'alpha', 'β': 'beta', 'γ': 'gamma', 'δ': 'delta', 'ε': 'varepsilon', 'ϵ': 'epsilon',
  'ζ': 'zeta', 'η': 'eta', 'θ': 'theta', 'ϑ': 'vartheta', 'ι': 'iota', 'κ': 'kappa', 'λ': 'lambda',
  'μ': 'mu', 'µ': 'mu', 'ν': 'nu', 'ξ': 'xi', 'ο': 'mathrm{o}', 'π': 'pi', 'ϖ': 'varpi',
  'ρ': 'rho', 'ϱ': 'varrho', 'ς': 'varsigma', 'σ': 'sigma', 'τ': 'tau', 'υ': 'upsilon',
  'φ': 'varphi', 'ϕ': 'phi', 'χ': 'chi', 'ψ': 'psi', 'ω': 'omega', 'Ω': 'Omega',
  'Α': 'mathrm{A}', 'Β': 'mathrm{B}', 'Γ': 'Gamma', 'Δ': 'Delta', '∆': 'Delta', 'Ε': 'mathrm{E}',
  'Ζ': 'mathrm{Z}', 'Η': 'mathrm{H}', 'Θ': 'Theta', 'Ι': 'mathrm{I}', 'Κ': 'mathrm{K}',
  'Λ': 'Lambda', 'Μ': 'mathrm{M}', 'Ν': 'mathrm{N}', 'Ξ': 'Xi', 'Ο': 'mathrm{O}', 'Π': 'Pi',
  'Ρ': 'mathrm{P}', 'Σ': 'Sigma', 'Τ': 'mathrm{T}', 'Υ': 'Upsilon', 'Φ': 'Phi', 'Χ': 'mathrm{X}',
  'Ψ': 'Psi', 'Ω': 'Omega', 'ℏ': 'hbar', 'ℓ': 'ell', 'ℵ': 'aleph', 'ℜ': 'Re', 'ℑ': 'Im',
  '≤': 'leq', '≥': 'geq', '≪': 'll', '≫': 'gg', '≠': 'neq', '≈': 'approx', '≡': 'equiv',
  '≮': 'nless', '≯': 'ngtr', '≰': 'nleq', '≱': 'ngeq', '⊄': 'not\\subset', '⊅': 'not\\supset',
  '⊈': 'nsubseteq', '⊉': 'nsupseteq', '∤': 'nmid', '∦': 'nparallel',
  '≃': 'simeq', '≅': 'cong', '≲': 'lesssim', '≳': 'gtrsim', '∝': 'propto', '∼': 'sim',
  '∈': 'in', '∉': 'notin', '∋': 'ni', '∅': 'emptyset', '⊂': 'subset', '⊃': 'supset',
  '⊆': 'subseteq', '⊇': 'supseteq', '∩': 'cap', '∪': 'cup', '∀': 'forall', '∃': 'exists',
  '⊕': 'oplus', '⊗': 'otimes', '⊙': 'odot', '⊥': 'perp', '⊤': 'top', '⊢': 'vdash',
  '∣': 'mid', '∥': 'parallel', '‖': 'Vert', '×': 'times', '÷': 'div', '±': 'pm', '∓': 'mp',
  '∧': 'wedge', '∨': 'vee', '¬': 'neg', '∗': 'ast', '·': 'cdot', '◦': 'circ', '∙': 'bullet',
  '√': 'surd', '∂': 'partial', '∇': 'nabla', '∞': 'infty', '∑': 'sum', '∏': 'prod',
  '∫': 'int', '∬': 'iint', '∭': 'iiint', '∮': 'oint', '∠': 'angle', '△': 'triangle',
  '→': 'rightarrow', '←': 'leftarrow', '↑': 'uparrow', '↓': 'downarrow', '↔': 'leftrightarrow',
  '⇒': 'Rightarrow', '⇐': 'Leftarrow', '⇔': 'Leftrightarrow', '↦': 'mapsto', '⟶': 'longrightarrow',
  '⟨': 'langle', '⟩': 'rangle', '⌊': 'lfloor', '⌋': 'rfloor', '⌈': 'lceil', '⌉': 'rceil',
  '′': 'prime', '″': 'prime\\prime', '†': 'dagger', '‡': 'ddagger', '✓': 'checkmark',
  '⋯': 'cdots', '⋮': 'vdots', '⋱': 'ddots', '□': 'square', '■': 'blacksquare',
  '\u0300': 'grave{}', '\u0301': 'acute{}', '\u0302': 'hat{}', '\u0303': 'tilde{}', '\u0304': 'bar{}',
  '\u0306': 'breve{}', '\u0307': 'dot{}', '\u0308': 'ddot{}', '\u030c': 'check{}',
}
function escapeGlyph(ch: string): string {
  if (escapes[ch]) return escapes[ch]
  if (ch === omittedExpression) return '\\nolinkurl{〔公式见原页〕}'
  if (ch === '−') return '\\(-\\)'
  if (ch === '°') return '\\({}^{\\circ}\\)'
  const script = /^([α-ωΑ-Ω]|10)?([⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻]+(?:․[⁰¹²³⁴⁵⁶⁷⁸⁹]+)?|[₀-₉₊₋]+)$/u.exec(ch)
  if (script) {
    const atom = script[1]
    if (atom && atom !== '10' && !symbols[atom]) return escapeGlyph(atom) + escapeGlyph(script[2])
    const base = atom === '10' ? '10' : atom ? '\\' + symbols[atom] : '{}'
    const digit = script[2].normalize('NFKC').replaceAll('−', '-')
    return '\\(' + base + (/[₀-₉₊₋]/u.test(script[2]) ? '_' : '^') + '{' + digit + '}\\)'
  }
  const alphabet = /[\u{1d400}-\u{1d7ff}ℂℍℎℕℙℚℝℤ]/u.test(ch)
  const base = alphabet ? ch.normalize('NFKC') : ch
  if (symbols[base]) return '\\(\\' + symbols[base] + '\\)'
  if (/[\u1e00-\u1fff]/u.test(ch)) {
    const [letter, mark, extra] = ch.normalize('NFD')
    const value = symbols[letter] ? '\\' + symbols[letter] : /^[A-Za-z]$/.test(letter) ? letter : ''
    if (!extra && value && symbols[mark]?.endsWith('{}')) {
      return '\\(\\' + symbols[mark].slice(0, -2) + '{' + value + '}\\)'
    }
  }
  if (alphabet && /^[A-Za-z0-9]$/.test(base)) {
    const font = /[\u{1d538}-\u{1d56b}\u{1d7d8}-\u{1d7e1}ℂℍℕℙℚℝℤ]/u.test(ch) ? 'mathbb'
      : /[\u{1d400}-\u{1d433}\u{1d7ce}-\u{1d7d7}]/u.test(ch) ? 'mathbf' : 'mathit'
    return '\\(\\' + font + '{' + base + '}\\)'
  }
  // A private font code or a large delimiter fragment does not define a
  // recoverable mathematical value. Flag it instead of guessing its meaning.
  if (/[\p{Co}\p{Cs}\u0338\u239b-\u23af\uFFFD]/u.test(ch) || (ch.charCodeAt(0) > 127 && /\p{Sm}/u.test(ch))) {
    return '\\nolinkurl{〔符号见原页〕}'
  }
  return ch
}

function latex(text: string) {
  return typesetCompounds(text, escapeProse)
}

function escapeProse(text: string) {
  return text.split(/(\S{55,})/u).map((s, i) => (i % 2 ? s.match(/.{1,36}/gu)! : [s])
    .map(chunk => chunk.replace(/(?:[α-ωΑ-Ω]|(?<![\w.])10)?(?:[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]{1,3}(?:․[⁰¹²³⁴⁵⁶⁷⁸⁹]{1,2})?|[₊₋]?[₀-₉]{1,3})|[\\^~%$&_#{}]|[^\x00-\x7f]/gu, escapeGlyph))
    .join('\\allowbreak{}')).join('')
    .replace(/\[\d{1,5}(?:\s*(?:,|;|[-–—]{1,2})\s*\d{1,5}){0,12}\]/g, ref => '\\nolinkurl{' + ref + '}')
}

const start = String.raw`% arxiv-reader-pdf-v1
\documentclass[11pt,a4paper]{article}
\usepackage[includehead,headheight=16pt,headsep=5mm,left=16mm,right=16mm,top=11mm,bottom=14mm]{geometry}
\usepackage{graphicx,xcolor,amsmath,amssymb}
\definecolor{readerBlue}{HTML}{34548B}
\providecommand{\nolinkurl}[1]{\textnormal{#1}}
\setlength{\parindent}{0pt}
\setlength{\parskip}{0.55em plus 0.1em minus 0.1em}
\setlength{\emergencystretch}{3em}
\pagestyle{myheadings}
\raggedbottom
\raggedright
\begin{document}`

// Only rotate the original sheet. A manually placed running head keeps
// its page number upright. Keep a portrait fallback on minimal TeX installs.
const widePages = String.raw`\IfFileExists{pdflscape.sty}{\IfFileExists{lscape.sty}{\usepackage{pdflscape}}{}}{}
\ifdefined\landscape
  \newcommand{\readerWideStart}[1]{\begin{landscape}\thispagestyle{empty}\noindent\hbox to\linewidth{#1\hfil\normalfont\color{black}\thepage}\par\nobreak}
  \newcommand{\readerWideHeight}{\dimexpr\textwidth-2\baselineskip\relax}
  \newcommand{\readerWideEnd}{\end{landscape}}
\else
  \newcommand{\readerWideStart}[1]{\markright{#1}}
  \newcommand{\readerWideHeight}{.975\textheight}
  \newcommand{\readerWideEnd}{}
\fi`

function document(pages: Page[]) {
  const repeated = runningMatter(pages)
  const out = [pages.some(landscape) ? start.replace('\\begin{document}', widePages + '\n\\begin{document}') : start]
  let textPages = 0
  let references = false
  for (const [index, page] of pages.entries()) {
    const n = index + 1
    const parts = paragraphs(page, repeated, index === 0)
    // Journals can place plates after the bibliography. Keep a caption
    // and its continuation without enabling citations on subsequent pages.
    const plates = references && parts.some(p => caption.test(p.text)) &&
      !parts.some(p => bibliography.test(p.text) || citation.test(p.text))
    const content = parts.filter(p => {
      if (bibliography.test(p.text)) references = true
      else if (references && (appendix.test(p.text) || p.heading && (letterHeading.test(p.text) || acknowledgments.test(p.text)))) references = false
      return !references || plates || caption.test(p.text)
    })
    const hasBody = content.some(p => (!p.heading || caption.test(p.text)) && (prose(p.text) || briefExplanation(p.text)))
    const wide = landscape(page)
    const label = (kind: string, command = 'markright') =>
      `\\${command}{\\normalfont\\color{readerBlue}\\bfseries 原文第 ${n} 页\\quad ${kind}}`
    const height = wide ? '\\readerWideHeight' : '.975\\textheight'
    out.push(label(hasBody ? '原始版面' : '原始版面（本页未提取正文）', wide ? 'readerWideStart' : 'markright'),
      `\\noindent\\makebox[\\linewidth]{\\includegraphics[page=${n},width=\\linewidth,height=${height},keepaspectratio]{original.pdf}}\\par` +
      (wide ? '\\readerWideEnd' : ''))
    if (hasBody) {
      textPages++
      out.push('\\clearpage', label('正文译读'), '')
      for (const p of content) {
        if (p.heading) out.push('\\subsection*{' + latex(p.text) + '}', '')
        else for (const chunk of splitLong(p.text)) out.push(latex(chunk), '')
      }
    }
    if (n < pages.length) out.push('\\clearpage')
  }
  if (!textPages) throw new Error(noText)
  out.push('\\end{document}', '')
  return { tex: out.join('\n'), textPages }
}

/** Called only for a PDF with no usable TeX source. The input file remains
 * byte-for-byte intact. Every page is embedded once, with prose on separate,
 * naturally paginated reading pages so it cannot obscure charts or equations. */
export async function createPdfSource(pdf: Buffer, emptyDir: string): Promise<PdfSourceInfo> {
  if (pdf.length > 150 * 1024 * 1024) throw new Error('原始 PDF 超过 150 MB，已停止处理。')
  if (!/^%PDF-[12]\.\d/.test(pdf.subarray(0, 8).toString('ascii'))) throw new Error('文件不是有效的 PDF。')
  const dir = path.resolve(emptyDir)
  if (!(await fs.lstat(dir)).isDirectory() || (await fs.readdir(dir)).length) throw new Error('PDF 转换需要独立的空目录。')
  const original = path.join(dir, 'original.pdf')
  const main = path.join(dir, 'main.tex')
  const created: string[] = []
  async function write(file: string, data: string | Buffer) {
    const handle = await fs.open(file, 'wx', 0o600)
    created.push(file)
    try { await handle.writeFile(data) } finally { await handle.close() }
  }
  try {
    await write(original, pdf)
    const { pages, orientation } = await extract(original)
    const result = document(pages)
    await write(main, result.tex)
    return { pages: pages.length, textPages: result.textPages, ...(orientation ? { orientation } : {}) }
  } catch (err) {
    await Promise.allSettled(created.map(file => fs.unlink(file)))
    throw err
  }
}
