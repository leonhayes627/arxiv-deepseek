import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { compilerEnv, resolveBin } from './latex/compile'
import { PageStream } from './latex/pdf-audit'
import { textTables } from './pdf-text-table'
import { joinCompounds, typesetCompounds } from './pdf-compounds'
import { joinIndexedRadicals, stitchRadicalLines, typesetRadicals } from './pdf-radicals'
import { indexMark, joinOffsetOperators, joinStackedComparisons, joinUncertainties, joinVariableIndices, legacyMath, scriptDigits } from './pdf-source-scripts'
import { briefExplanation } from './translation-selection'
import { breakSpelling, printedWords, restoreWrappedWords } from './pdf-words'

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
  noteMark?: string
  smallNote?: boolean
  columns?: [Line, Line]
  raised?: { sign: string; right: number; digits: Line; unit?: string }
}
interface Page { width: number; height: number; blocks: Line[][]; legacy?: boolean }
interface Paragraph extends Line { heading: boolean; tableRow?: boolean }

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
    .replaceAll(indexMark, '\ufffd').replace(/⟦/g, '〔').replace(/⟧/g, '〕').replace(/\s+/g, ' ').normalize('NFC').trim()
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

const scriptUnit = /^(?:\d+(?:\.\d+)?)?(?:[kMG]?(?:pc|yr)|[kcmμn]?m|[kMGT]?Hz|[mμn]?s|mol|deg)$/
const scriptVariable = /^[α-ωΑ-ΩA-Za-z]$/
const scriptNumber = /^[+−-]?\d{1,3}(?:\.\d{1,2})?$/
const powerOfTen = /(?:^[-−]?|[×·(\[∼–]\s*)10$/

// Only attach short numeric indices with both a touching right edge and
// vertical displacement. An ordinary "10 - 2" or a baseline "β 1" is not
// sufficient evidence of a power or subscript.
function numberScript(base: string, box: string, mark: Line, before = '') {
  if (!scriptNumber.test(mark.text)) return ''
  const variable = scriptVariable.test(base)
  const ten = powerOfTen.test(base)
  if (!ten && !variable && (mark.text.includes('.') || !scriptUnit.test(base))) return ''
  const y = coordinate(box, 'yMin')
  const bottom = coordinate(box, 'yMax')
  const h = bottom - y
  const gap = mark.x - coordinate(box, 'xMax')
  const height = mark.bottom - mark.y
  if (!(h > 0 && gap > -0.10 * h && gap < 0.16 * h && height > 0.45 * h)) return ''
  // The mathematical minus in some Computer Modern PDFs has an unusually
  // deep box. Require a multiplication/comparison, raised top, exact join
  // and script-sized advances, so ordinary subtraction is left alone.
  if (height >= 1.03 * h) {
    const advance = (mark.right - mark.x) / (mark.text.length + .5)
    return ten && /^−\d{1,3}$/.test(mark.text) && /[×·=≈<>≤≥]$/.test(base === '10' ? before : base.slice(0, -2)) &&
      Math.abs(gap) < h * .02 && height > h * 1.07 && height < h * 1.45 &&
      mark.y < y - h * .12 && mark.y > y - h * .30 && mark.bottom < bottom + h * .15 &&
      advance > h * .33 && advance < h * .45 ? scriptDigits(mark.text, false) : ''
  }
  const small = height < 0.83 * h
  const touching = Math.abs(gap) < h * .05
  const sub = small && variable && mark.y > y + h * 0.23 && mark.y < y + h * 0.74 &&
    (mark.bottom > bottom + h * 0.07 || touching && mark.y > y + h * .33 && mark.bottom > bottom - h * .06)
  const squareOrCube = /^[23]$/.test(mark.text) && Math.abs(gap) < h * .02 &&
    mark.y < y - h * .03 && mark.bottom < bottom - h * .25 && (small || base === 'deg')
  const sup = mark.bottom > y + h * 0.20 && (squareOrCube ||
    mark.y < y + h * (ten ? 0.08 : -0.06) && mark.bottom < bottom - h * .27 &&
      (small || /^[+−-]/.test(mark.text) && mark.y < y - h * 0.25) ||
    touching && small && mark.text !== '0' && mark.y < y + h * .11 && mark.bottom < bottom - h * .33)
  if (!sub && !sup) return ''
  // A narrow raised "0" in a legacy symbol font may actually be a prime.
  if (sup && mark.text === '0' && mark.right - mark.x < height * 0.40) return '\ufffd'
  return scriptDigits(mark.text, sub)
}

function attachNumericScripts(lines: Line[], fields: RegExpMatchArray[], content: string[]) {
  for (let i = 1; i < content.length; i++) {
    if (!scriptNumber.test(content[i])) continue
    const base = content[i - 1]
    if (!scriptVariable.test(base) && !powerOfTen.test(base) && !scriptUnit.test(base)) continue
    const box = fields[i][1]
    const script = numberScript(base, fields[i - 1][1], {
      text: content[i], x: coordinate(box, 'xMin'), y: coordinate(box, 'yMin'),
      right: coordinate(box, 'xMax'), bottom: coordinate(box, 'yMax'),
    }, content[i - 2])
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
    const ten = base === '10' && /[=<>≤≥×·≈∼]$/.test(i ? content[i - 1] : lines.at(-1)?.text ?? '')
    const variable = scriptVariable.test(base)
    const unit = i && /^\d/.test(content[i - 1]) && scriptUnit.test(base)
    if (!ten && !unit && !variable) continue
    const candidates = lines.slice(-4).filter(l => {
      // Poppler can put the *top* of the comparison in the exponent's
      // line. Both sign halves must occupy exactly the same horizontal box.
      if (l.raised?.unit) {
        if (!ten || i !== content.length - 1) return false
      } else if (l.raised) {
        if (!ten || !i || !/^[∼=]$/.test(content[i - 1])) return false
        const lower = fields[i - 1][1]
        if (Math.abs(l.x - coordinate(lower, 'xMin')) > .25 ||
            Math.abs(l.raised.right - coordinate(lower, 'xMax')) > .25 || l.y >= coordinate(lower, 'yMin')) return false
      }
      const digits = l.raised?.digits ?? l
      return (ten ? scriptNumber.test(digits.text) : unit && /^[+−-]\d{1,3}$/.test(digits.text) ||
        (variable || base === 'deg') && /^[23]$/.test(digits.text) &&
          Math.abs(digits.x - coordinate(fields[i][1], 'xMax')) < .25) &&
        (!fields[i + 1] || digits.right <= coordinate(fields[i + 1][1], 'xMin') + .2) &&
        numberScript(base, fields[i][1], digits)
    })
    if (candidates.length !== 1) continue
    const mark = candidates[0]
    const pos = lines.lastIndexOf(mark)
    if (lines.slice(pos + 1).some(l => l.x < mark.right && l.right > mark.x)) continue
    if (mark.raised?.sign) content[i - 1] = mark.raised.sign + ' ' + content[i - 1]
    content[i] += numberScript(base, fields[i][1], mark.raised?.digits ?? mark)
    if (mark.raised?.unit) content[i] += ' ' + mark.raised.unit
    lines.splice(pos, 1)
  }
}

// A narrow inset beside a paragraph need not share the midpoint of the
// page. Require a caption label, repeated gutter and readable text on
// both sides before pulling it out of the surrounding paragraph.
function insetCaptions(lines: Line[], candidates: Map<Line, [Line, Line]>) {
  const result: Line[][] = []
  if (candidates.size < 2) return result
  for (let i = 0; i < lines.length; i++) {
    const first = candidates.get(lines[i])
    if (!first) continue
    const side = caption.test(first[0].text) ? 0 : 1
    const body = 1 - side
    const title = first[side]
    const h = textHeight(title)
    if (!caption.test(title.text) || caption.test(first[body].text) ||
        title.right - title.x > (first[body].right - first[body].x) * .8 ||
        (Math.abs(first[0].y - first[1].y) < h * .12 && !/^[^:]{1,20}:/.test(title.text))) continue
    const run = [first]
    for (let j = i + 1; j < lines.length; j++) {
      const next = candidates.get(lines[j])
      if (!next || Math.abs(next[1].x - first[1].x) > h * .35 ||
          Math.abs(next[0].x - first[0].x) > h * .5 || caption.test(next[side].text)) break
      const dy = next[side].y - run.at(-1)![side].y
      if (dy < h * .65 || dy > h * 1.8) break
      run.push(next)
    }
    if (run.length < 2 || !prose(run.map(r => r[body].text).join(' '))) continue
    const label = run.map(r => r[side].text).reduce((s, t) => joined(s, t))
    if (!(prose(label) || briefExplanation(label))) continue
    result.push(run.map(r => r[side]))
    for (const pair of run) lines[i++] = pair[body]
    i--
  }
  return result
}

// In tightly spaced two-column journals Poppler sometimes combines both
// columns in a block or even a line. A recurring right-column origin is a
// stronger signal than the largest space in a single justified sentence.
function columnBlocks(lines: Line[], width: number) {
  const starts = new Map<number, number>()
  let leftCount = 0
  for (const line of lines) {
    // A left-column continuation can start close to the gutter.
    // It may use an established edge, but must never define that edge.
    if (line.columns && line.x >= width * .28) continue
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
    const tolerance = line.x < width * .28 ? width * .04 : 1
    if (line.columns && Math.abs(line.columns[1].x - edge) < tolerance) {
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

function wordBox(field: RegExpMatchArray) {
  return { x: coordinate(field[1], 'xMin'), y: coordinate(field[1], 'yMin'),
    right: coordinate(field[1], 'xMax'), bottom: coordinate(field[1], 'yMax') }
}

function* wordRows(block: string, width: number, height: number) {
  for (const line of block.matchAll(/<line\b([^>]*)>([\s\S]*?)<\/line>/g)) {
    const { x, y, right, bottom } = wordBox(line)
    if (!(x < right && y < bottom) || x < -1 || right > width + 1 || y < -1 || bottom > height + 1) continue
    if (bottom - y > height / 10) continue // e.g. the rotated arXiv identifier
    const fields = [...line[2].matchAll(/<word\b([^>]*)>([^<]*)<\/word>/g)]
    const content = fields.map(m => plainWord(m[2]))
    // A standalone control glyph can be an operator between measurements
    // or the symbol before a name in a caption. Mark the unknown glyph.
    const label = caption.test(content.slice(0, 4).join(' '))
    for (const [i, word] of fields.entries()) {
      if (content[i] || !/^[\x01-\x08\x0b\x0c\x0e-\x1f]$/.test(word[2])) continue
      const before = content[i - 1] ?? '', after = content[i + 1] ?? ''
      if (/\d$/.test(before) && (!fields[i + 1] || /^\d/.test(after)) ||
          label && /,$/.test(before) && /^[A-Z][a-z]{1,5},$/.test(after)) {
        const glyph = wordBox(word)
        if (glyph.right - glyph.x > (glyph.bottom - glyph.y) * .2) content[i] = '\ufffd'
      }
    }
    yield { x, y, right, bottom, fields, content }
  }
}

function* parsedBlocks(xml: string, width: number, height: number) {
  const source = xml.matchAll(/<block\b[^>]*>([\s\S]*?)<\/block>/g)
  if (xml.length >= 500_000 || !xml.includes('>√<')) {
    for (const block of source) yield { block, words: wordRows(block[1], width, height) }
    return
  }
  const parts = Array.from(source, block => ({ block, words: [...wordRows(block[1], width, height)] }))
  stitchRadicalLines(parts.flatMap(p => p.words), wordBox)
  for (const [i, part] of parts.entries()) {
    if (part.block[1].includes('>√<')) {
      const next = parts[i + 1]?.words
      // A lowered index or denominator can form the next block. Consume
      // its glyphs only if they match the preceding formula by geometry.
      const tail = next?.length === 1 && next[0].content.length <= 2 ? next[0] : undefined
      joinIndexedRadicals(part.words, wordBox, tail)
    }
    yield part
  }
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
  let legacy = false
  for (const [index, page] of raw.entries()) {
    const { width, height, blocks } = pages[index]
    for (const { block, words } of parsedBlocks(page[2], width, height)) {
      const lines: Line[] = []
      const insets = />(?:fig(?:ure)?\.?|table)<\//i.test(block[1]) ? new Map<Line, [Line, Line]>() : undefined
      const stacked = block[1].includes('>∼<')
      const operators = />[PJ]<\//.test(block[1])
      const errors = />[+þ]\d/.test(block[1]) && />[−-]\d/.test(block[1])
      const rows = block[1].length < 500_000 && (operators || errors || stacked) ? [...words] : words
      if (Array.isArray(rows) && stacked) joinStackedComparisons(rows, wordBox)
      if (Array.isArray(rows) && operators) joinOffsetOperators(rows, wordBox)
      if (Array.isArray(rows) && errors && rows.some(row => {
        const text = row.content.join(' ')
        return connectsWords.test(text) && prose(text)
      })) {
        if (joinUncertainties(rows, wordBox)) legacy = true
      }
      for (const { x, y, right, bottom, fields, content } of rows) {
        joinCompounds(content, i => wordBox(fields[i]))
        attachNumericScripts(lines, fields, content)
        joinVariableIndices(content, i => wordBox(fields[i]))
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
        if (y > height * .70 && /^[1-9]\d{0,2}$/.test(content[0]) && /^[A-Z][a-z]/.test(content[1] ?? '') && prose(text)) {
          const mark = wordBox(fields[0]), next = wordBox(fields[1])
          const h = next.bottom - next.y
          if (mark.bottom - mark.y < h * .85 && mark.y < next.y && mark.bottom < next.bottom - h * .2 &&
              next.x >= mark.right && next.x - mark.right < h * .3) row.noteMark = scriptDigits(content[0], false)
        }
        if (content.length === 2 && /^[<>]$/.test(content[0]) && scriptNumber.test(content[1])) {
          row.raised = { sign: content[0], right: coordinate(fields[0][1], 'xMax'),
            digits: { text: content[1], ...wordBox(fields[1]) } }
        } else if (content.length === 2 && scriptNumber.test(content[0]) &&
            /^[a-zA-Zμ]{1,4}(?:[=/][a-zA-Zμ]{1,3})?[.,;:]?$/.test(content[1])) {
          // Poppler may group an exponent with the unit to its right and
          // emit both before the line containing the power of ten.
          const digit = wordBox(fields[0]), unit = wordBox(fields[1])
          if (unit.x >= digit.right && unit.x - digit.right < unit.bottom - unit.y &&
              digit.bottom < unit.bottom - (unit.bottom - unit.y) * .23) {
            row.raised = { sign: '', right, digits: { text: content[0], ...digit }, unit: content[1] }
          }
        }
        // An indexed symbol can make a short subsection's line box much
        // taller than its number. Measure the surrounding words independently.
        if (prose(text) || text.includes(indexMark)) {
          const heights: number[] = []
          for (let i = 0; i < content.length; i++) {
            if (!/[A-Za-z]{2,}/.test(content[i]) || content[i].includes(indexMark)) continue
            const h = coordinate(fields[i][1], 'yMax') - coordinate(fields[i][1], 'yMin')
            if (h > 0 && h <= bottom - y + 0.01) heights.push(h)
          }
          if (heights.length >= 2) {
            heights.sort((a, b) => a - b)
            row.textHeight = heights[Math.floor(heights.length / 2)]
          }
        }
        const spansPage = x < width * .43 && right > width * .73
        if (spansPage || insets && x < width * .33 && right > width * .67) {
          let best = 0
          for (let i = 1; i < fields.length; i++) {
            const start = coordinate(fields[i][1], 'xMin')
            if (start < width * (insets ? .24 : .46) || start > width * (insets ? .78 : .58)) continue
            const end = coordinate(fields[i - 1][1], 'xMax')
            if (insets && start - end > Math.max(best, width * .012) &&
                Math.min(end - x, right - start) > width * .10) {
              const a = wordBox(fields[i - 1]), b = wordBox(fields[i])
              const ah = a.bottom - a.y, bh = b.bottom - b.y
              if (ah > 0 && bh > 0 && start - end > Math.min(ah, bh) * .8) {
                insets.set(row, [{ x, right: end, y: a.y, bottom: a.bottom, text: lineText(content.slice(0, i)) },
                  { x: start, right, y: b.y, bottom: b.bottom, text: lineText(content.slice(i)) }])
                best = start - end
              }
            }
            if (!spansPage || start < width * .46 || start > width * .58) continue
            if (!(start - end > width * 0.013 && end > width * 0.31)) continue
            row.columns = [{ ...row, right: end, text: lineText(content.slice(0, i)) },
              { ...row, x: start, text: lineText(content.slice(i)) }]
            break
          }
        }
        lines.push(row)
      }
      const retained = withoutLists(lines)
      const captions = insets ? insetCaptions(retained, insets) : []
      if (retained.length) blocks.push(...columnBlocks(retained, width), ...captions)
    }
  }
  if (legacy && /ð[A-Za-zα-ωΑ-Ω0-9]{1,5}Þ/.test(xml)) {
    for (const page of pages) page.legacy = true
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

const scalar = /[+−-]?\d{1,8}(?:\.\d{1,7})?/.source
const pair = '\\(' + scalar + ',' + scalar + '\\)'
const list = new RegExp('^\\{(?:' + scalar + '(?:,' + scalar + '){1,24}|' + pair + '(?:,' + pair + '){1,16})\\}$')
function numericSet(value: string) {
  if (value.length > 180) return ''
  const raw = value.replace(/ *([{}(),]) */g, '$1')
  if (!list.test(raw)) return ''
  // Allow a line break between members but keep each pair intact.
  const body = raw.slice(1, -1).replaceAll('−', '-')
  return '\\{' + body.replace(body.startsWith('(') ? /,(?=\()/g : /,/g, ',\\allowbreak{}') + '\\}'
}

const openRange = /\(\s*[A-Za-zℓ\x60]\s*=\s*\d{1,6}–$/
const endRange = /^\d{1,6}\)\s*[,;.]/
const pairRange = /\b(\d{1,5})\s*×\s*(\d{1,5})\s*\(\s*([A-Za-zℓ\x60])\s*=\s*(\d{1,6})–(\d{1,6})\)/g

// Reported task scores may wrap just before the upper endpoint. Require
// the open parenthesis in prose and at least two more complete named
// ranges on the next line. A loose grid of numbers cannot trigger this.
const taskName = '[A-Za-z][A-Za-z0-9_-]{2,70}'
const score = scalar + '(?: of ' + scalar + ')?\\)'
const scoredTask = taskName + ' \\(' + scalar + ' to ' + score
const openScore = new RegExp('\\b' + taskName + ' \\(' + scalar + ' to$')
const scoreRow = new RegExp('^' + score + '(?:, (?:and )?' + scoredTask + '){2,12}[,.]?$')

// Some parameter lists wrap both the range and the label before it.
// Keep such a run only in an existing prose paragraph on the same grid.
function continuesRange(before: string, after: string) {
  if (openRange.test(before) && endRange.test(after)) return true
  if (before.endsWith(' to') && openScore.test(before) && scoreRow.test(after)) return true
  if (!after.includes('×') && !/\d\s*×\s*\d{1,5}$/.test(before)) return false
  if (!/\(\s*[A-Za-zℓ\x60]\s*=\s*\d{1,6}–\d{1,6}\)/.test(after)) return false
  return /^\(\s*[A-Za-zℓ\x60]\s*=/.test(after) && /\d\s*×\s*\d{1,5}$/.test(before) ||
    /:\s*\d{1,5}\s*×\s*\d{1,5}\s*\(/.test(after) && words(after).length >= 3 && /(?:[,;]|\b(?:and|or))$/i.test(before)
}

// A single value can be a separate line element in the middle of an
// inline comparison. Verify the comparator and unit on the same baseline
// before bypassing the usual table-cell filter for naked numbers.
function inlineQuantity(before: Line | undefined, value: Line, after: Line | undefined) {
  if (!before || !after || !/[<>=≤≥≳≲≈]$/.test(before.text) ||
      !/^[+−-]?\d{1,7}(?:\.\d{1,7})?$/.test(value.text) ||
      !/^(?:[kMGT]?eV|[kMGT]?Hz|[mkμ]?s|[nμmc]?m|[kMG]?pc|[mk]?g|[mk]?W|K|%)(?:[,:;.]?)(?:$|\s)/.test(after.text)) return false
  const h = value.bottom - value.y
  return h > 0 && value.x >= before.right && value.x - before.right < .7 * h &&
    after.x >= value.right && after.x - value.right < .65 * h &&
    Math.abs(value.bottom - before.bottom) < .24 * h && Math.abs(value.bottom - after.bottom) < .19 * h
}

function continuesMeasurement(part: Line, next: Line, height: number, step: number, following?: Line) {
  const assignment = /[=≈±]$/.test(part.text)
  if ((!assignment && !continuesRange(part.text, next.text)) || !prose(part.text) || Math.abs(next.x - part.x) > 2.2 * height ||
      next.y <= part.y || next.y - part.bottom > step || /[\p{Co}\ufffd]|[α-ωΑ-Ω]\s+\d/u.test(next.text)) return false
  if (!assignment) return true
  if (part.text.endsWith('±')) {
    return /\d\s*\(stat\.?\)\s*±$/i.test(part.text) &&
      /^\d+(?:\.\d+)?\s*\(sys[.,]?\s*\)\]?\s*[A-Za-z]+\b/i.test(next.text) && prose(next.text)
  }
  if (next.text.startsWith('{')) {
    let text = next.text
    if (!text.includes('}') && text.endsWith(',') && following && Math.abs(next.x - following.x) < height &&
        following.y > next.y && following.y - next.bottom < step) text += ' ' + following.text
    return !!numericSet(text.slice(0, text.indexOf('}') + 1))
  }
  if (/^\d+(?:\.\d+)?\s*±\s*\d+(?:\.\d+)?[A-Za-z]?\s+and\s+[A-Za-zα-ωΑ-Ω]\s*[∗*]?\s*=\s*\d/.test(next.text) &&
      /⁺[⁰¹²³⁴⁵⁶⁷⁸⁹․]+₋[₀-₉․]+/.test(next.text)) return true
  // A wrapped parameter list or value with a unit can be nearly all
  // numbers. Require explicit syntax, not just a digit at the start.
  return /^[+−-]?(?:\d+(?:\.\d+)?|\.\d+)[,;]\s*[α-ωΑ-ΩA-Za-z][₀-₉]*\s*[=≈]\s*[+−-]?(?:\d|\.\d)/.test(next.text) ||
    /^[+−-]?\d+(?:\.\d+)?(?:\s*×\s*10[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+)?\s*(?:radians?|[kMG]?pc|[kcmμn]?m|[kMGT]?Hz|[mμn]?s)\b/.test(next.text)
}

// The bounding box of a display is often taller than the body type.
// Avoid promoting stray numerators, alignment glyphs or detached error
// bars to a title. They remain visible on the unmodified original page.
function equationFragment(text: string) {
  if (/^[\p{Co}\uFFFD]\s+\d{1,3}\s*%|^[⎛-⎭⎰-⎱]/u.test(text)) return true
  if (!/[\ufdd0α-ωΑ-Ω−∗⊗]/u.test(text)) return false
  const bare = text.replace(/\ufdd0[A-Za-z0-9:+-]{1,8}\ufdd0/g, '')
  const terms = words(bare).filter(t => !/^(?:sinh?|cosh?|tanh?|log|exp|lim|prod|sum|frac|sqrt|sim|min|max|det|mod|and|or)$/.test(t))
  if (!terms.length || terms.every(t => /^d[xyzt]$/.test(t)) && /[+−∗]/.test(bare)) return true
  if (terms.length >= 2 || /^\d+(?:\.\d+)*\.?\s+[A-Z]/.test(bare)) return false
  const operators = (bare.match(/[+−|∗⊗<>α-ωΑ-Ω]/gu) ?? []).length
  return operators >= 3 && /[()\[\]]/.test(bare)
}

function dataLine(text: string, inParagraph = false) {
  const operators = (text.match(/[=∑∫∏√∂∇±×÷≈≤≥∞∈∝∥⊂⊃⊕≡∧∨→∗^|]/g) ?? []).length
  // Attaching an index to a variable must not turn an expression or a
  // row of pseudocode into prose by lowering its apparent number density.
  // A verified range such as L_{1:T-1} is a single indexed variable.
  const numericText = text.replace(/\ufdd0[0-9:]+[A-Za-z][+-]\d{1,2}\ufdd0/g, '₀')
  const numbers = (numericText.match(/\d+(?:[.,]\d+)?|(?<![a-zA-Z])[a-zA-Z][⁰¹²³⁴⁵⁶⁷⁸⁹₀-₉]+/g) ?? []).length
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

function joined(before: string, next: string, spellings?: ReadonlySet<string>) {
  if (!before) return next
  if (before.endsWith('\u00ad')) return before.slice(0, -1) + next
  if (identifierContinues(before, next) || openRange.test(before) && endRange.test(next)) return before + next
  if (/[a-zA-Z]{2}[-‐]$/.test(before) && /^[a-z]/.test(next)) {
    const term = spellings && breakSpelling(before, next, spellings)
    if (term) return before.slice(0, -1) + (term.compound ? '-' : '') + next
    const compound = /\b(?:self|cross|real|well|non|high|low|fine|open|state|end|zero|few|large|small|long|short|one|two|three|part|full)-$/i
    const suffix = /^(?:[a-z]+-|(?:based|level|wise|related|free|driven|specific|trained|training|modal|scale|task|class|stage|view|label|resolution)\b)/
    const longStem = /[a-z]{6,}-$/.test(before) && /^(?:dependent|specific|agnostic|aware)\b/.test(next)
    return (longStem || compound.test(before) || suffix.test(next) ? before : before.slice(0, -1)) + next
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
const imprint = /^(?:selected for (?:a |an )?viewpoint\b|\(received \d{1,2} [a-z]+ \d{4}\b.*(?:published|revised|accepted)\b|draft version|published (?:as|in)|journal of|printed |submitted |arxiv:|mon\. not\.|preprint|IEEE transactions|astronomy & astrophysics|the date of receipt|(?:©|copyright)\s*(?:\(c\)\s*)?(?:19|20)\d{2}\b|permission to (?:make|copy|reproduce|use)\b|.{0,100}\bhereby grants? permission (?:to|for)\b)/i

// A detached star is a footnote on some titles. Do not strip a symbol in
// a name such as A* or use an author line to complete an unfinished title.
function titleText(text: string) {
  return text.replace(/([a-zA-Z]{4,})\s+[∗†‡¶]$/, '$1')
}

const unfinishedTitle = /(?:[-‐:]|\b(?:of|for|in|with|and|by|from|to|under|on|using|the|an?|(?:and|or) (?:one|two|three|\d+)))$/i

// Most titles occupy one block. A few templates put each title line in a
// separate block with wide leading. Require a prominent face, matching
// geometry, a syntactic continuation and a real abstract below it.
function titleLines(page: Page, height: number, abstractY: number) {
  const blocks = [...page.blocks].sort((a, b) => a[0].y - b[0].y)
  for (const [index, block] of blocks.entries()) {
    const top = block[0]
    const size = textHeight(top)
    if (top.y >= Math.min(abstractY, page.height * 0.30) || top.x > page.width * 0.45 ||
        top.right < page.width * 0.55 || top.right - top.x < page.width * 0.30 ||
        size < height * (Number.isFinite(abstractY) ? 0.95 : 1.15) ||
        words(top.text).length < 3 || contact.test(top.text) || author.test(top.text) ||
        imprint.test(top.text) || /^(?:fig(?:ure)?\.?|table|we|this|our)\s/i.test(top.text)) continue
    const result = [top]
    const centered = (line: Line) => Math.abs(line.x + line.right - top.x - top.right) <= size * 1.5
    const metadata = (text: string) => contact.test(text) || author.test(text) || abstract.test(text) ||
      imprint.test(text) || /^(?:we|this|our)\s/i.test(text)
    for (const line of block.slice(1, 4)) {
      const text = titleText(line.text)
      const starred = text !== line.text && unfinishedTitle.test(result.at(-1)!.text) && words(text).length >= 2
      if (line.y >= abstractY || line.y - result.at(-1)!.y > size * 2 ||
          Math.abs(textHeight(line) - size) > size * (starred ? 0.35 : 0.14) ||
          (Math.abs(line.x - top.x) > size * 2 && !centered(line) &&
           Math.abs(line.x + line.right - page.width) > page.width * 0.15) ||
          metadata(starred ? text : line.text)) break
      result.push(line)
    }
    if (result.length === block.length && size >= height * 1.2 && Number.isFinite(abstractY)) {
      for (const next of blocks.slice(index + 1, index + 5 - result.length)) {
        const line = next[0], previous = result.at(-1)!
        if (next.length !== 1 || !unfinishedTitle.test(previous.text) ||
            line.y >= Math.min(abstractY, page.height * 0.38) ||
            line.y - previous.y < size * 0.80 || line.y - previous.y > size * 2.4 ||
            Math.abs(textHeight(line) - size) > size * 0.08 ||
            (Math.abs(line.x - top.x) > size * 0.4 && !centered(line)) ||
            metadata(line.text) || !words(line.text).length ||
            /[,;@★]|(?:^|\s)[A-Z]\.|(?:\d[*,†‡])/u.test(line.text)) break
        result.push(line)
      }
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

// A centered display may be broken into numerator, equation number,
// left-hand side and denominator, in that order. Do not report just the
// denominator as the answer. Require a matching number and stacked boxes.
function fragmentedFractions(block: Line[], h: number) {
  const fragments = new Set<Line>()
  for (const [i, tag] of block.entries()) {
    if (!/^\(\d{1,3}[a-z]?\)$/.test(tag.text)) continue
    const near = block.slice(Math.max(0, i - 5), i + 6)
    const left = near.filter(l => /=$/.test(l.text) && l.text.length > 1 && !prose(l.text) &&
      Math.abs(l.y - tag.y) < h * .4 && l.right < tag.x - h * 2)
    if (left.length !== 1) continue
    const lhs = left[0]
    const values = near.filter(l => l.x > lhs.right - h * .15 && l.right < tag.x - h &&
      Math.abs(l.y - lhs.y) < h * 1.4 && l !== lhs && !prose(l.text))
    const top = values.filter(l => l.y < lhs.y - h * .2)
    const bottom = values.filter(l => l.y > lhs.y + h * .2)
    if (!top.length || bottom.length !== 1 || Math.abs(Math.min(...top.map(l => l.x)) - bottom[0].x) > h * .5 ||
        Math.abs(Math.max(...top.map(l => l.right)) - bottom[0].right) > h * .5) continue
    const display = near.filter(l => l === lhs || l === tag || values.includes(l))
    if (near.indexOf(display.at(-1)!) - near.indexOf(display[0]) + 1 !== display.length) continue
    for (const l of display) fragments.add(l)
  }
  return fragments
}

// Double-spaced submissions can encode a full paragraph as one PDF block
// per baseline. Require a run of matching single-column lines. A line with
// mostly capitalized names may be legitimate between two prose lines even
// if it would look like a label when examined on its own.
function manuscriptBlocks(page: Page, blocks: Line[][], body: number, front: number) {
  const output: Line[][] = []
  const regular = (l: Line) => l.y >= front && Math.abs(textHeight(l) - body) < body * .13 &&
    !caption.test(l.text) && !contact.test(l.text) && !headingText.test(l.text) &&
    !bibliography.test(l.text) && !dataLine(l.text) && !citationTail.test(l.text) &&
    !/^(?:\[\d+\]|\d+\.\d+\s+[A-Z]|[\u2022*])/u.test(l.text) && words(l.text).length >= 3
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i], first = block[0]
    if (block.length !== 1 || first.x > page.width * .28 || first.right - first.x < page.width * .58 ||
        !regular(first) || !prose(first.text)) {
      output.push(block)
      continue
    }
    const run = [first]
    for (let j = i + 1; j < blocks.length; j++) {
      const next = blocks[j][0], prev = run.at(-1)!
      const step = next.y - prev.y
      if (blocks[j].length !== 1 || !regular(next) ||
          step < body * 1.48 || step > body * 2.04 ||
          next.x - prev.x > body * .45 || prev.x - next.x > body * (run.length === 1 ? 4 : .45) ||
          first.right - prev.right > 2.7 * body || next.right > first.right + 2.7 * body ||
          (run.length > 1 && Math.abs(first.y + run.length * (run[1].y - first.y) - next.y) > body * .45)) break
      run.push(next)
    }
    if (run.length < 3 || run.filter(l => prose(l.text)).length < 2) output.push(block)
    else {
      output.push(run)
      i += run.length - 1
    }
  }
  return output
}

// A missing unit glyph can leave a wide gap before each separator. Poppler
// may split the same caption line into a list, a conjunction and the rest
// of the sentence. Recover only a consistent series, without guessing the
// missing symbol or joining adjacent chart labels.
function captionMeasurements(blocks: Line[][], start: number, h: number) {
  const [first, last, tail] = blocks.slice(start, start + 3)
  if (!tail || first.length !== 1 || last.length !== 1 || tail.length !== 1) return
  const a = first[0], b = last[0], c = tail[0]
  const unit = /^(?:of|at|with|for) \d+(?:\.\d+)?([A-Za-z]) , \d+(?:\.\d+)?\1$/.exec(a.text)?.[1]
  if (!unit || /^(?:and|or) \d+(?:\.\d+)?([A-Za-z])$/.exec(b.text)?.[1] !== unit ||
      !/^[a-z]/.test(c.text) || !prose(c.text) || dataLine(c.text) || contact.test(c.text)) return
  const gap = b.x - a.right
  if (gap < .65 * h || gap > 1.65 * h || Math.abs(c.x - b.right - gap) > h * .22 ||
      [b, c].some(l => Math.abs(l.y - a.y) > h * .12 || Math.abs(textHeight(l) - h) > h * .12)) return
  return { ...a, right: c.right, text: a.text.replace(' ,', '\ufffd,') + '\ufffd ' + b.text + '\ufffd ' + c.text }
}

// Compact captions and raised-marker notes can be separate blocks, too small to
// qualify as body text. Follow only matching lines across the same column.
// Stop at a short final line, chart, new caption or change of typography.
function compactBlocks(page: Page, body: number, spellings: ReadonlySet<string>) {
  const tableY = page.blocks.reduce((y, [l]) => /^table\b/i.test(l.text) && caption.test(l.text) ? Math.min(y, l.y) : y, Infinity)
  const groups: Line[][] = []
  const blocks = page.blocks
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i], first = block[0]
    const height = textHeight(first)
    const width = first.right - first.x
    const previous = blocks[i - 1]
    const mark = previous?.length === 1 ? previous[0] : undefined
    const bottom = first.y > page.height * .70
    const marker = mark && mark.right <= first.x && first.x - mark.right < height * .5 &&
      mark.y < first.y && first.y - mark.y < height * .45 && textHeight(mark) < height * .85 ? mark.text : ''
    const note = bottom && (first.noteMark || /^\d{1,3}$/.test(marker)) ||
      /^[∗†‡]$/.test(marker) && tableY < first.y
    if (block.length !== 1 || !(note || caption.test(first.text)) || !prose(first.text) ||
        width < page.width * (note ? .23 : .42) || height < .52 * body || height >= .80 * body) {
      groups.push(block)
      continue
    }
    let text = first.text, prev = first
    while (i + 1 < blocks.length && prev.right > first.right - 2.8 * height && text.length < 2400) {
      const next = blocks[i + 1]
      const series = !note && /^fig/i.test(first.text) && !/[.!?]$/.test(text)
        ? captionMeasurements(blocks, i + 1, height) : undefined
      const line = series ?? next[0]
      if (next.length !== 1 || Math.abs(line.x - first.x) > height * (first.noteMark ? 1.3 : .45) ||
          Math.abs(textHeight(line) - height) > height * .12 ||
          line.y - prev.y < height * .95 || line.y - prev.y > height * 2.75 ||
          line.right > first.right + height || caption.test(line.text) ||
          !prose(line.text) || dataLine(line.text) || contact.test(line.text) ||
          /^(\d+[.)]|[A-Z]\.)\s+[A-Z]/.test(line.text)) break
      text = joined(text, line.text, spellings)
      prev = line
      i += series ? 3 : 1
    }
    groups.push(prev === first && !note ? block : [{ ...first, text, smallNote: !!note }])
  }
  return groups
}

function paragraphs(page: Page, repeated: Set<string>, first: boolean, spellings: ReadonlySet<string>) {
  const parts: Paragraph[] = []
  let all = page.blocks.flat()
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
  const tables = textTables(all, page.width, bodyHeight, (a, b) => joined(a, b, spellings))
  if (tables.rows.length) {
    parts.push(...tables.rows)
    page = { ...page, blocks: page.blocks.map(b => b.filter(l => !tables.used.has(l))).filter(b => b.length) }
    all = page.blocks.flat()
  }
  const abstractY = first ? Math.min(...all.filter(l => abstract.test(l.text)).map(l => l.y)) : Infinity
  const title = first ? titleLines(page, bodyHeight, abstractY) : new Set<Line>()
  if (title.size) {
    const lines = [...title]
    const text = lines.map((l, i) => i ? titleText(l.text) : l.text).reduce((s, t) =>
      /[A-Z]{3}-$/.test(s) && /^[A-Z]{2,}\b/.test(t) ? s.slice(0, -1) + t :
        /-$/.test(s) && /^(?:and|or)\b/i.test(t) ? s + ' ' + t : joined(s, t, spellings))
    parts.push({ ...lines[0], text, heading: true })
  }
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
  const compact = compactBlocks(page, bodyHeight, spellings)
  const frontEnd = first ? (Number.isFinite(abstractY) ? abstractY : page.height * .30) : 0
  for (const raw of manuscriptBlocks(page, compact, bodyHeight, frontEnd)) {
    const block = withoutPseudocode(raw)
    if (!block.length) continue
    const fractions = fragmentedFractions(block, bodyHeight)
    const front = first && block[0].y < (Number.isFinite(abstractY) ? abstractY : page.height * 0.30)
    const byline = Number.isFinite(abstractY) && title.size && block.length <= 4 &&
      !/^(?:fig(?:ure)?\.?|table)\s/i.test(block[0].text) &&
      (!/[.!?]$/.test(block.at(-1)!.text) || !prose(block.map(l => l.text).join(' ')))
    const affiliation = title.size > 0 && Number.isFinite(abstractY) &&
      /^\d{1,2}\s+.*\b(?:institut|instituto|universit[äa]t|observatory|centre|center)\b.+[,;]/i.test(block[0].text)
    const metadata = front && (byline || affiliation || block.some(l => author.test(l.text) || imprint.test(l.text)))
    const hasContact = block.some(l => contact.test(l.text))
    const hasAbstract = block.some(l => abstract.test(l.text))
    if (hasContact && !hasAbstract) continue
    // A small numeric superscript touching a dense block at the bottom of
    // the page identifies a footnote. Its first and last lines can be much
    // smaller than the body type on equation-heavy pages.
    const note = block[0]
    const footnote = note.smallNote || note.y > page.height * .70 && block.length >= 2 &&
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
      const indexedHeading = t.includes(indexMark) && part.textHeight && Math.abs(part.y - baseline) < size * .10
      const section = /^[A-Z]/.test(t) && sectionNumbers.find(l =>
        ((size > bodyHeight * 1.04 && l.bottom - l.y > bodyHeight * 1.04) ||
          (alignedSubsections.has(l) && part!.bottom - part!.y < size * (indexedHeading ? 1.85 : 1.25) &&
            Math.abs(l.bottom - l.y - size) < size * 0.10 && !/[.!;:]$/.test(t) && /[a-zA-Z]{3}/.test(t)) ||
          (uppercase && /^[A-Z]$/.test(l.text) && Math.abs(l.bottom - l.y - size) < size * 0.15)) &&
        Math.abs(l.y - part!.y) < size * 0.3 && l.right <= part!.x && part!.x - l.right < size * 3)
      if (section) t = section.text + ' ' + t
      const sentence = prose(t) && (/^(?:[a-z]|Recall that\b|We\b|This\b|Our\b)/.test(t) || /[,;-]$/.test(t))
      const gridLabel = !section && size < bodyHeight * 1.05 && part.right - part.x < page.width * 0.20 &&
        /^(?:methods?|results?|\d+\s+[A-Z])/i.test(t) && all.filter(l =>
          (l.right <= part!.x || l.x >= part!.right) && Math.abs(l.y - part!.y) < size * 0.30).length >= 2
      const formula = !section && !appendix.test(t) &&
        (/^(?:\[|min\s+max\b|max\s+min\b)|[=∑∫∇±≈≤≥∈∥⊕≡→]/.test(t) || t.length <= 220 && equationFragment(t))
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
    for (const [lineIndex, line] of block.entries()) {
      if (fractions.has(line)) {
        if (part && !/[.!?]$/.test(part.text)) part.text += ' ' + omittedExpression
        flush()
        omittedMath = false
        continue
      }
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
        line.y > baseline && line.y - baseline < lineStep * 1.5 &&
        Math.abs(line.x - part.x) < bodyHeight * 2 && !/[\p{Co}\uFFFD]/u.test(line.text) &&
        (prose(line.text) || breakSpelling(part.text, line.text, spellings))
      const attachedPower = part && /₋[₀-₉․]+$/.test(part.text) && /^[×·] 10[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]{1,3}\s/.test(line.text) &&
        Math.abs(line.y - baseline) < bodyHeight * .25
      if ((!hasAbstract && repeated.has(marginKey(page, line))) || height < expected * minHeight ||
          (!continuedWord && !attachedPower && !identifierContinues(part?.text ?? '', line.text) && (dataLine(line.text, measurements) || /^[\d .–-]+$/.test(line.text)) &&
            !(part && (continuesMeasurement(part, line, bodyHeight, lineStep, block[lineIndex + 1]) ||
              inlineQuantity(block[lineIndex - 1], line, block[lineIndex + 1]))))) {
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
          (openRange.test(part.text) && Math.abs(line.x - part.x) > 2.2 * bodyHeight) ||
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
        part.text = joined(part.text, line.text, spellings)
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
    if (prev && !item.heading && !item.tableRow && caption.test(prev.text) && /[a-zA-Z\-‐]$/.test(prev.text) &&
        /^[a-z]/.test(item.text) && Math.abs(prev.x - item.x) < bodyHeight * .5 &&
        item.y > prev.y && item.y - prev.bottom > -bodyHeight * .25 && item.y - prev.bottom < bodyHeight * .85) {
      prev.text = joined(prev.text, item.text, spellings)
      prev.bottom = item.bottom
      prev.right = Math.max(prev.right, item.right)
    } else ordered.push(item)
  }
  // The footnote after a dimension (M × M followed by a superscript)
  // can have exactly the same font and offset as a mathematical power.
  // Preserve its elevation separately if an actual footnote matches it.
  const notes = new Set(all.flatMap(line => line.noteMark ? [line.noteMark] : []))
  if (notes.size) for (const item of ordered) {
    item.text = item.text.replace(/\b(([A-Za-z])\s*×\s*\2)([⁰¹²³⁴⁵⁶⁷⁸⁹]{1,3})(?=\s*[.,;:!?](?:\s|$))/gu,
      (raw, size, _atom, mark) => notes.has(mark) ? size + ' ' + mark : raw)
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
    let end = sentence > maxParagraph / 2 ? sentence + 1 : space > 0 ? space : maxParagraph
    const open = first.lastIndexOf('{', end)
    if (open >= end - 180 && open > 0) {
      const close = open + text.slice(open, open + 180).indexOf('}')
      if (close >= end && numericSet(text.slice(open, close + 1))) {
        // Keep the complete set and a few preceding words together.
        const earlier = first.lastIndexOf(' ', open - 64)
        end = earlier > end / 2 ? earlier : open
      }
    }
    // Mathematical alphanumerics can span two UTF-16 units. Never create
    // two invalid glyphs when a very long expression lacks whitespace.
    if (/[\ud800-\udbff]/.test(text[end - 1]) && /[\udc00-\udfff]/.test(text[end])) end--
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
  if (ch === indexMark) return '\\nolinkurl{〔符号见原页〕}'
  if (ch === omittedExpression) return '\\nolinkurl{〔公式见原页〕}'
  if (ch === '−') return '\\(-\\)'
  if (/^−\d+(?:\.\d+)?$/.test(ch)) return '\\(-' + ch.slice(1) + '\\)'
  if (ch === '°') return '\\({}^{\\circ}\\)'
  const script = /^([α-ωΑ-ΩA-Za-z]|10)?([⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻]+(?:․[⁰¹²³⁴⁵⁶⁷⁸⁹]+)?|[₀-₉₊₋]+(?:․[₀-₉]+)?)$/u.exec(ch)
  if (script) {
    const atom = script[1]
    const literal = atom && /^(?:10|[A-Za-z])$/.test(atom)
    if (atom && !literal && !symbols[atom]) return escapeGlyph(atom) + escapeGlyph(script[2])
    const base = literal ? atom : atom ? '\\' + symbols[atom] : '{}'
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
  if (/[\p{Co}\p{Cs}\u0338\u239b-\u23af\u2500-\u257f\uFFFD]/u.test(ch) || (ch.charCodeAt(0) > 127 && /\p{Sm}/u.test(ch))) {
    return '\\nolinkurl{〔符号见原页〕}'
  }
  return ch
}

function latex(text: string) {
  // Some word processors use a box-drawing stroke as a list bullet.
  // Normalize that one case only, never convert a diagram or a minus sign.
  text = text.replace(/^[─━](?=\s+[A-Za-z])/, '—')
  const plain = (s: string) => typesetRadicals(s, part => typesetCompounds(part, escapeProse))
  if (!text.includes(indexMark)) return plain(text)
  let out = '', cursor = 0
  const indexed = /(uu|d[xyztr]|∑[A-Za-z]|[A-Za-zα-ωΑ-Ω∆∑⊙])\ufdd0([A-Za-z0-9:+-]{1,8}|[α-ω]|[a-z]=\d{1,2}\.\.\.[a-z])\ufdd0/gu
  for (const match of text.matchAll(indexed)) {
    const [, atom, index] = match
    const base = /^[A-Za-z]+$/.test(atom) ? atom : atom === '⊙' ? '\\bigodot' :
      atom.startsWith('∑') ? '\\sum ' + atom.slice(1) : symbols[atom] && '\\' + symbols[atom]
    const sub = /^[α-ω]$/.test(index) ? symbols[index] && '\\' + symbols[index] :
      index.replace('...', '\\ldots ')
    if (!base || !sub) continue
    out += plain(text.slice(cursor, match.index)) + '\\(' + base + '_{' + sub + '}\\)'
    cursor = match.index + match[0].length
  }
  return out + plain(text.slice(cursor))
}

function escapeProse(text: string) {
  if (text.includes('×') && text.includes('–')) {
    let out = '', cursor = 0
    for (const m of text.matchAll(pairRange)) {
      const [, a, b, variable, low, high] = m
      // The math-italic ell in older TeX files decodes to a grave accent.
      const atom = /^[A-Za-z]$/.test(variable) ? variable : '\\ell'
      out += escapeValues(text.slice(cursor, m.index)) +
        '\\(' + a + '\\times ' + b + '\\;(' + atom + '=' + low + '\\text{--}' + high + ')\\)'
      cursor = m.index + m[0].length
    }
    if (cursor) return out + escapeValues(text.slice(cursor))
  }
  return escapeValues(text)
}

function escapeValues(text: string) {
  if (text.includes('⁺') && text.includes('₋') || text.includes('{')) {
    const intervals = /(?<![\w.])(\d{1,7}(?:\.\d{1,7})?)(⁺[⁰¹²³⁴⁵⁶⁷⁸⁹]{1,7}(?:․[⁰¹²³⁴⁵⁶⁷⁸⁹]{1,7})?)(₋[₀-₉]{1,7}(?:․[₀-₉]{1,7})?)(?![₀-₉․])|\{[\d (),.+−-]{3,178}\}/gu
    let out = '', cursor = 0
    for (const match of text.matchAll(intervals)) {
      const [, number, upper, lower] = match
      const expression = number ? number + '^{' + upper.normalize('NFKC') + '}_{' +
        lower.normalize('NFKC').replace('−', '-') + '}' : numericSet(match[0])
      if (!expression) continue
      out += escapeOrdinary(text.slice(cursor, match.index)) + '\\(' + expression + '\\)'
      cursor = match.index + match[0].length
    }
    if (cursor) return out + escapeOrdinary(text.slice(cursor))
  }
  return escapeOrdinary(text)
}

function escapeOrdinary(text: string) {
  return text.split(/(\S{55,})/u).map((s, i) => (i % 2 ? s.match(/.{1,36}/gu)! : [s])
    .map(chunk => chunk.replace(/(?<=[=<>≤≥≈]\s?)−\d{1,12}(?:\.\d{1,12})?(?![\d⁰¹²³⁴⁵⁶⁷⁸⁹eE]|[.,]\d)|(?:[α-ωΑ-Ω]|(?<![\w.])(?:10|[A-Za-z]))?(?:[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]{1,3}(?:․[⁰¹²³⁴⁵⁶⁷⁸⁹]{1,2})?|[₊₋]?[₀-₉]{1,3}(?:․[₀-₉]{1,2})?)|[\\^~%$&_#{}]|[^\x00-\x7f]/gu, escapeGlyph))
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
  const spellings = printedWords(pages.flatMap(p => p.blocks.flatMap(b => b.map(l => l.text))))
  const sections = pages.map((page, index) => {
    const parts = paragraphs(page, repeated, index === 0, spellings)
    // Journals can place plates after the bibliography. Keep a caption
    // and its continuation without enabling citations on subsequent pages.
    const plates = references && parts.some(p => caption.test(p.text)) &&
      !parts.some(p => bibliography.test(p.text) || citation.test(p.text))
    const content = parts.filter(p => {
      if (bibliography.test(p.text)) references = true
      else if (references && (appendix.test(p.text) || p.heading && (letterHeading.test(p.text) || acknowledgments.test(p.text)))) references = false
      return !references || plates || caption.test(p.text)
    })
    const hasBody = content.some(p => p.tableRow || ((!p.heading || caption.test(p.text)) && (prose(p.text) || briefExplanation(p.text))))
    return hasBody ? content : []
  })
  restoreWrappedWords(sections, spellings, caption)
  for (const [index, page] of pages.entries()) {
    const n = index + 1
    const content = sections[index]
    const hasBody = content.length > 0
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
        const text = page.legacy ? legacyMath(p.text) : p.text
        if (p.heading) out.push('\\subsection*{' + latex(text) + '}', '')
        // The vertical delimiters are math tokens. They cannot be silently
        // dropped during translation and are never sourced from the PDF.
        else if (p.tableRow) out.push(text.split(' | ').map(latex).join(' \\(\\vert\\) '), '')
        else for (const chunk of splitLong(text)) out.push(latex(chunk), '')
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
