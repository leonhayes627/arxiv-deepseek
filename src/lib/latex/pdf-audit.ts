import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import type { LayoutIssue, LayoutReport } from '../types'
import { CaptionCheck } from './caption-check'
import { FootnoteCheck } from './footnote-check'
import { PageObstructions } from './page-obstructions'
import { compilerEnv, resolveBin } from './compile'
import { inspectLog, unlinkedTargets, type PageFrame } from './layout-log'

const pixels = 950
const pageLimit = 1200

/** Grayscale Poppler output is a sequence of P5 images, not UTF-8. A header
 * or a raster can cross any number of pipe chunks. Retain at most one page. */
export class PageStream {
  private header = ''
  private data?: Buffer
  private offset = 0
  private width = 0
  private height = 0
  pages = 0

  constructor(private readonly onPage: (data: Buffer, w: number, h: number, page: number) => void) {}

  feed(chunk: Buffer) {
    let cursor = 0
    while (cursor < chunk.length) {
      if (!this.data) {
        if (this.header.length > 60 || this.pages >= pageLimit) throw new Error('Invalid PGM header')
        const byte = chunk[cursor++]
        this.header += String.fromCharCode(byte)
        if (byte !== 10) continue
        const header = /^P5\r?\n(\d{1,4}) (\d{1,4})\r?\n255\r?\n$/.exec(this.header)
        if (!header) continue
        this.width = Number(header[1])
        this.height = Number(header[2])
        if (this.width < 1 || this.height < 1 || Math.max(this.width, this.height) > pixels + 1) {
          throw new Error('Invalid PGM dimensions')
        }
        this.header = ''
        this.offset = 0
        this.data = Buffer.allocUnsafe(this.width * this.height)
      }
      const bytes = Math.min(chunk.length - cursor, this.data.length - this.offset)
      chunk.copy(this.data, this.offset, cursor, cursor + bytes)
      this.offset += bytes
      cursor += bytes
      if (this.offset === this.data.length) {
        this.onPage(this.data, this.width, this.height, ++this.pages)
        this.data = undefined
      }
    }
  }

  complete() { return this.pages > 0 && !this.header && !this.data }
}

export function inspectInk(data: Buffer, w: number, h: number, page: number, frame?: PageFrame,
  marginNumbers?: Set<number>, check?: PageObstructions): LayoutIssue[] {
  // Work in physical points when available. Intentional full-bleed art and
  // blank separators are flagged for review, never erased or cropped.
  const sx = (frame?.paperWidth ?? 612) / w
  const sy = (frame?.paperHeight ?? 792) / h
  const nearX = Math.max(1, Math.ceil(8 / sx)), nearY = Math.max(1, Math.ceil(8 / sy))
  let ink = 0, firstY = h, lastY = 0, top = 0, bottom = 0, left = 0, right = 0
  let afterHead = h, bodyInk = 0
  const start = frame && check ? Math.floor((frame.top - 2) / sy) : h
  for (let y = 0, i = 0; y < h; y++) {
    const before = ink
    for (let x = 0; x < w; x++, i++) {
      if (data[i] >= 202) continue
      ink++
      if (x < nearX) left++
      if (x >= w - nearX) right++
      if (y < nearY) top++
      if (y >= h - nearY) bottom++
    }
    if (ink > before) {
      if (firstY === h) firstY = y
      lastY = y
      if (y >= start) {
        if (afterHead === h) afterHead = y
        bodyInk += ink - before
      }
    }
  }
  if (ink < 8) return [{ kind: 'blank', page, message: '此页接近空白，请核对是否有意留白。' }]
  check?.pageInk(data, w, h, ink, firstY, lastY)
  if (firstY < start) check?.belowHead(data, afterHead, bodyInk, w, h)
  // This is only a candidate. Require independent text and float evidence
  // before reporting a page number without any other content.
  if (ink < .25 * w && lastY - firstY <= .03 * h && (lastY < .12 * h || firstY >= .88 * h)) {
    marginNumbers?.add(page)
  }
  const issues: LayoutIssue[] = []
  // A displaced footnote can leave a whole page between the title and
  // the body. Require clear space from the very top, not just the middle
  // of the page. Exclude covers, floats, lone page numbers and dense art.
  if (page > 1 && !frame?.floats.length && firstY >= .70 * h && firstY < .93 * h &&
      ink >= .25 * w && ink <= .015 * w * h) {
    issues.push({ kind: 'blank', page, message: '本页内容集中在底部，请核对脚注或分页。' })
  }
  const edges = [['上', top], ['下', bottom], ['左', left], ['右', right]] as const
  const near = edges.filter(([, n]) => n >= 4).map(([label]) => label)
  if (near.length) {
    const issue: LayoutIssue = { kind: 'edge', page, message: '内容距纸张' + near.join('、') +
      '边不足 8 pt，请检查是否被裁切。' }
    issues.push(issue)
    if (near.length === 1 && left >= 4) check?.leftEdge(issue, data, w, h, nearX)
  }
  return issues
}

/** A single physical page number between deferred floats can indicate a
 * stranded blank page. Chapter separators and embedded pages may be intentional. */
function betweenFloats(page: number, frames: PageFrame[]) {
  if (page <= 1 || page >= frames.length || frames[page - 1].floats.length ||
      !frames[page - 2].floats.some(f => !f.wrap) || !frames[page].floats.some(f => !f.wrap)) return false
  return true
}

const bookOrOriginal = /^(?:Document Class: (?:[\w.-]{0,40}(?:book|report|reprt)[\w.-]*|memoir|ctexrep|beamer|slides|powerdot|letter|standalone)\b|File: (?:\.\/)?original\.pdf\b|Package: (?:pdfpages|emptypage)\b)/im

export function isolatedPageNumber(xml: string, page: number, frames: PageFrame[], log: string) {
  if (!betweenFloats(page, frames)) return false
  const word = xml.indexOf('<word ')
  if (word < 0 || word !== xml.lastIndexOf('<word ') ||
      /^<word [^>]{1,256}>(\d{1,4})<\/word>/.exec(xml.slice(word, word + 280))?.[1] !== String(page)) return false
  return !bookOrOriginal.test(log)
}

type TextBox = { x1: number; y1: number; x2: number; y2: number; text: string }

// Multiple panels can repeat the same crowded axis. Require three different
// pairs at separate locations, so shadows and duplicate text layers don't count.
function crowdedLabels(row: TextBox[]) {
  if (row.length < 6) return false
  const h = row[0].y2 - row[0].y1
  const pairs = new Set<string>()
  let first = Infinity, last = -Infinity
  for (let i = 0; i < row.length; i++) {
    const a = row[i]
    for (let j = i + 1; j < row.length && j <= i + 16; j++) {
      const b = row[j]
      if (b.x1 >= a.x2) break
      if (a.text === b.text || b.x1 - a.x1 < .15 * h || b.x1 < last + h ||
          Math.min(a.x2, b.x2) - b.x1 < .5 * Math.min(a.x2 - a.x1, b.x2 - b.x1)) continue
      pairs.add(a.text < b.text ? a.text + ' ' + b.text : b.text + ' ' + a.text)
      first = Math.min(first, b.x1)
      last = b.x1
      if (pairs.size >= 3 && last - first >= 3 * h) return true
    }
  }
  return false
}

/** A hint about labels baked into a vector graphic, independent of layout
 * quality. Only group same-size Latin words on the same baseline in one
 * float. Embedded original pages can have no individual float coordinates. */
export function labelOverlap(pageXml: string, frame?: PageFrame, embedded = false) {
  if (!frame?.floats.length && !embedded) return false
  const rows = new Map<string, TextBox[]>()
  let count = 0
  for (const m of pageXml.matchAll(/<word xMin="([.\d-]+)" yMin="([.\d-]+)" xMax="([.\d-]+)" yMax="([.\d-]+)">([a-zA-Z0-9()_.+/-]{3,48})<\/word>/g)) {
    if (!/(?:[a-z][^a-z]*){3}/i.test(m[5])) continue
    const x1 = +m[1], y1 = +m[2], x2 = +m[3], y2 = +m[4], h = y2 - y1
    if (!(x1 > 0 && y1 > 0 && h >= 3.5 && h < 12.5 && x2 - x1 >= Math.max(6, .9 * h) && x2 - x1 < 20 * h)) continue
    if (++count > 8192) return false
    const key = Math.round(y1 * 100) + ':' + Math.round(y2 * 100)
    const row = rows.get(key) ?? []
    row.push({ x1, y1, x2, y2, text: m[5].toLowerCase() })
    rows.set(key, row)
  }
  const pt = 72.27 / 72 // PDF coordinates are bp, TeX records pt.
  for (const row of rows.values()) {
    if (row.length < 6) continue
    row.sort((a, b) => a.x1 - b.x1)
    if (!crowdedLabels(row)) continue
    if (!frame?.floats.length) return true
    for (const f of frame.floats) {
      if (!(row[0].y1 * pt >= f.top && row[0].y2 * pt <= f.bottom)) continue
      if (crowdedLabels(row.filter(b => b.x1 * pt >= f.left && b.x2 * pt <= f.right))) return true
    }
  }
  return false
}

/** Detect CJK headings overprinting paragraphs, including legacy classes
 * that move the baseline backwards with a negative skip. Do not compare
 * glyphs in formulae, scripts, duplicate layers, or neighboring columns. */
export function textOverlap(pageXml: string) {
  const boxes: TextBox[] = []
  for (const m of pageXml.matchAll(/<word xMin="([.\d-]+)" yMin="([.\d-]+)" xMax="([.\d-]+)" yMax="([.\d-]+)">([^<]{3,1024})<\/word>/g)) {
    if (!/(?:[\u3400-\u9fff][^\u3400-\u9fff]*){3}/.test(m[5])) continue
    const x1 = +m[1], y1 = +m[2], x2 = +m[3], y2 = +m[4]
    const height = y2 - y1
    if (!(height >= 4 && height < 48 && x2 - x1 >= 1.8 * height)) continue
    boxes.push({ x1, y1, x2, y2, text: m[5] })
  }
  boxes.sort((a, b) => a.y1 - b.y1)
  for (let i = 0; i < boxes.length; i++) {
    const a = boxes[i]
    for (let j = i + 1; j < boxes.length && j <= i + 96; j++) {
      const b = boxes[j]
      if (b.y1 >= a.y2) break
      const h = Math.min(a.y2 - a.y1, b.y2 - b.y1)
      if (Math.min(a.y2, b.y2) - b.y1 < .47 * h ||
          Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1) < 1.7 * h) continue
      if (a.text === b.text && Math.abs(a.x1 - b.x1) < .5 && b.y1 - a.y1 < .5) continue
      return true
    }
  }
  return false
}

/** The coordinates come from the final PDF, not the source order.
 * Read bounded batches. Never parse entities, open links or keep the text. */
async function inspectText(pdf: string, pages: number, frames: PageFrame[], log: string,
  legacyFigures?: ReadonlySet<number>, footnotes?: FootnoteCheck[], checks?: PageObstructions[],
  captions?: (CaptionCheck | undefined)[], notePages?: number[]) {
  const binary = resolveBin('pdftotext')
  const issues: LayoutIssue[] = []
  const numberPages: number[] = []
  const labelOverlapPages: number[] = []
  const targets = unlinkedTargets(log)
  const remaining = new Set(targets)
  let question = false
  const embedded = /^(?:File: (?:\.\/)?original\.pdf\b|Package: pdfpages\b)/im.test(log)
  let count = 0
  if (!binary) return { issues, count, error: '找不到 pdftotext，未能检查中文行间重叠。' }
  const deadline = Date.now() + 60000
  const limit = Math.min(pages, pageLimit)
  try {
    for (let start = 1; start <= limit; start += 48) {
      const end = Math.min(limit, start + 47)
      const ms = deadline - Date.now()
      if (ms < 1) throw new Error('timeout')
      const { stdout } = await promisify(execFile)(binary, ['-f', String(start), '-l', String(end),
        '-bbox-layout', '-cropbox', '-enc', 'UTF-8', path.resolve(pdf), '-'], {
        timeout: Math.min(ms, 20000), maxBuffer: 24 * 1024 * 1024, windowsHide: true, env: compilerEnv(binary),
      })
      for (const m of stdout.matchAll(/<page\b[^>]*>([\s\S]*?)<\/page>/g)) {
        count++
        footnotes?.[count - 1]?.text(m[1])
        checks?.[count - 1]?.text(m[1])
        captions?.[count - 1]?.text(m[1])
        if (notePages && !embedded && hasEnglishNote(m[1])) notePages.push(count)
        if (isolatedPageNumber(m[1], count, frames, log)) numberPages.push(count)
        if (labelOverlap(m[1], frames[count - 1], embedded || !!legacyFigures?.has(count))) labelOverlapPages.push(count)
        if (targets.length && !question) {
          // Check all pages for question marks, including split [ ? ]
          // reference markers. Subscripts can be separate PDF words.
          question = /\?|&#(?:63|x0*3f);|\uFFFD/i.test(m[1])
          if (!question && remaining.size) {
            const printed = [...m[1].matchAll(/<word\b[^>]*>([^<]*)<\/word>/g)].map(w => w[1]).join('')
            for (const target of remaining) if (printed.includes(target)) remaining.delete(target)
          }
        }
        if (textOverlap(m[1])) issues.push({ page: count, kind: 'collision', message: '检测到中文行重叠，请检查标题与正文的间距。' })
      }
      if (count !== end) throw new Error('truncated text map')
    }
  } catch {
    return { issues, count, error: '文字位置提取未完成，部分页面未检查中文行间重叠。' }
  }
  const linksVisible = targets.length > 0 && !question && !remaining.size && count === pages
  return { issues, count, numberPages, labelOverlapPages, linksVisible }
}

/** Supplement an older check on first open. Historic releases saved only
 * figure page numbers. Inspect labels only on those pages. Do not modify
 * state.json, regenerate a PDF or discard a previously reported issue. */
const supplements = new Map<string, Promise<LayoutReport>>()

export function checkLegacyText(pdf: string, revision: string, report: LayoutReport) {
  if (report.textPages !== undefined || !Number.isInteger(report.pages) || report.pages < 1 ||
      report.pages > pageLimit || !Array.isArray(report.issues)) return Promise.resolve(report)
  const key = pdf + '\n' + revision
  const saved = supplements.get(key)
  if (saved) return saved
  if (supplements.size >= 24) supplements.delete(supplements.keys().next().value!)
  const figures = new Set(Array.isArray(report.figurePages) ? report.figurePages : [])
  const result = inspectText(pdf, report.pages, [], '', figures).then(text => {
    const incomplete = report.incomplete ?? text.error
    const issues = [...report.issues, ...text.issues]
    const issueCount = report.issueCount + text.issues.length
    const updated: LayoutReport = {
      ...report, textPages: text.count, incomplete, issueCount, issues: issues.slice(0, 100),
      status: incomplete || report.status === 'partial' ? 'partial' : issueCount > 0 ? 'review' : report.status,
    }
    if (text.labelOverlapPages?.length) updated.labelOverlapPages = text.labelOverlapPages
    if (text.error) supplements.delete(key)
    return updated
  }).catch(() => {
    supplements.delete(key)
    return report
  })
  supplements.set(key, result)
  return result
}

async function render(pdf: string, stream: PageStream) {
  const binary = resolveBin('pdftoppm')
  if (!binary) return '找不到 pdftoppm，请安装 Poppler 后重新编译以检查实际页面。'
  return new Promise<string | undefined>(resolve => {
    const file = path.resolve(pdf)
    const proc = spawn(binary, ['-gray', '-cropbox', '-scale-to', String(pixels), '-l', String(pageLimit), file], {
      cwd: path.dirname(file),
      env: compilerEnv(binary),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let failure: string | undefined
    const timer = setTimeout(() => {
      failure = '逐页渲染超时，部分页面尚未检查。'
      proc.kill()
    }, 120_000)
    proc.stdout.on('data', (chunk: Buffer) => {
      if (failure) return
      try { stream.feed(chunk) } catch {
        failure = '无法读取完整的渲染页面。'
        proc.kill()
      }
    })
    proc.stdout.on('error', () => { failure = '读取渲染页面时出错。' })
    proc.on('error', () => {
      clearTimeout(timer)
      resolve('无法启动 pdftoppm，请检查 Poppler 安装。')
    })
    proc.on('close', code => {
      clearTimeout(timer)
      resolve(failure ?? (code === 0 && stream.complete() ? undefined : '页面渲染未完成。'))
    })
  })
}

/**
 * Some older classes set paperwidth and paperheight to zero, leaving the
 * physical media to the driver. In that case use the file's MediaBox,
 * converting PDF points (72/in) to TeX scaled points (72.27 pt/in).
 */
async function withMediaSizes(pdf: string, log: string) {
  if (!/^AZP:\d+:(?:0:|\d+:0:)/m.test(log)) return log
  const info = resolveBin('pdfinfo')
  if (!info) return log
  const sizes = new Map<number, string>()
  try {
    const { stdout } = await promisify(execFile)(info, ['-box', '-f', '1', '-l', String(pageLimit), path.resolve(pdf)], {
      timeout: 15_000, maxBuffer: 1_500_000, windowsHide: true, env: compilerEnv(info),
    })
    const sp = (bp: string) => Math.round(Number(bp) * 65536 * 72.27 / 72)
    for (const m of stdout.matchAll(/^Page +(\d+) MediaBox: +0(?:\.0+)? +0(?:\.0+)? +([\d.]+) +([\d.]+)\s*$/gm)) {
      const width = sp(m[2]), height = sp(m[3])
      if (width > 0 && height > 0) sizes.set(Number(m[1]), width + ':' + height)
    }
  } catch { return log }
  let page = 0
  return log.replace(/^(AZP:\d+:)(\d+):(\d+):/gm, (original, prefix, w, h) => {
    const size = sizes.get(++page)
    return size && (w === '0' || h === '0') ? prefix + size + ':' : original
  })
}

// Inspect visible blocks independently of the source segment count.
// Keep only page numbers. Quoted examples, diagram labels and references
// should not turn a successful build into a layout failure or a paid retry.
export function hasEnglishNote(pageXml: string) {
  let docstring = 0
  for (const [, block] of pageXml.matchAll(/<block\b[^>]*>([\s\S]*?)<\/block>/g)) {
    const head = block.slice(0, 16000)
    if (!docstring && !/\b(?:Notes?|Remarks?|Figure|Table|We|def)\b/.test(head)) continue
    const words = [...head.matchAll(/<word\b[^>]*>([^<]*)<\/word>/g)].map(w => w[1])
    const text = words.join(' ').replace(/([a-z])-\s+([a-z])/g, '$1$2')
    // A Python example can split one docstring across several PDF
    // blocks. Suppress only the nearby blocks after an explicit opening
    // delimiter. Never suppress the rest of the page after a code sample.
    const plain = text.replaceAll('&quot;', '"')
    const start = /^(?:\d+\s+)?def\s+[A-Za-z_]\w*\s*\([^)]{0,180}\)\s*:\s*"""/.exec(plain)
    if (start) {
      docstring = plain.slice(start[0].length).includes('"""') ? 0 : 5
      continue
    }
    if (docstring) {
      docstring = plain.includes('"""') ? 0 : docstring - 1
      if (/^(?:Notes?|Remarks?)\s*[.:]/.test(text)) continue
    }
    if (!/^(?:(?:Notes?|Remarks?)\s*[.:]|(?:Figure|Table)\s+[A-Z]?\d+[.:]|We (?:thank|acknowledge|used)\b)/.test(text)) continue
    const lead = text.slice(0, 480)
    if (/[\u4e00-\u9fff]|https?:\/\/|www\.|\\[a-zA-Z]/.test(lead)) continue
    if ((lead.match(/\b[a-z]{2,}\b/g) ?? []).length >= 11 &&
        (lead.match(/\b(?:is|are|for|with|the|to|we|and|from|that|this|by|as|in|on|of|our)\b/gi) ?? []).length >= 4) return true
  }
  return false
}

/** Local-only verification. A missing renderer or a truncated PDF is a
 * partial result, never a pass. Successful translations remain accessible. */
export async function auditPdf(pdf: string, log: string, notePages?: number[]): Promise<LayoutReport> {
  const { frames, boxes, issues, pages, malformed } = inspectLog(await withMediaSizes(pdf, log))
  const marginNumbers = new Set<number>()
  const footnotes = frames.slice(0, pageLimit).map(frame => new FootnoteCheck(frame))
  const embedded = /^(?:File: (?:\.\/)?original\.pdf\b|Package: pdfpages\b)/im.test(log)
  const checks = frames.slice(0, pageLimit).map((frame, i) => new PageObstructions(frame, embedded, i + 1))
  const captions = frames.slice(0, pageLimit).map(frame => !embedded && frame.floats.length <= 16 &&
    frame.floats.some(f => !f.wrap) ? new CaptionCheck(frame) : undefined)
  const stream = new PageStream((data, w, h, page) => {
    const check = checks[page - 1]
    issues.push(...inspectInk(data, w, h, page, frames[page - 1], marginNumbers, check))
    check?.raster(data, w, h)
    captions[page - 1]?.raster(data, w, h)
    footnotes[page - 1]?.raster(data, w, h)
  })
  const [renderError, text] = await Promise.all([
    render(pdf, stream).catch(() => '逐页渲染失败。'),
    inspectText(pdf, pages, frames, log, undefined, footnotes, checks, captions, notePages),
  ])
  issues.push(...text.issues)
  for (const [i, check] of footnotes.entries()) {
    if (check.collision() && !text.issues.some(issue => issue.page === i + 1 && issue.kind === 'collision')) {
      issues.push({ kind: 'collision', page: i + 1, message: '脚注分隔线可能穿过正文末行，请检查页底的间距。' })
    }
  }
  let incomplete = renderError ?? text.error
  if (!incomplete && pages > pageLimit) incomplete = '文档较长，只检查了前 ' + pageLimit + ' 页的渲染结果。'
  if (!incomplete && malformed) incomplete = '当前模板未提供完整的页面尺寸和图表位置信息。'
  if (!incomplete && pages !== stream.pages) incomplete = '渲染页数与编译记录不一致。'
  if (!incomplete) {
    const allowSeparators = bookOrOriginal.test(log)
    const isolated = new Set(text.numberPages)
    for (const [i, check] of checks.entries()) {
      const page = i + 1
      if (check.printedBlankNotice() || check.centeredObject()) {
        const notice = issues.findIndex(issue => issue.page === page && issue.kind === 'blank')
        if (notice !== -1) issues.splice(notice, 1)
      } else if (!allowSeparators) {
        if (isolated.has(page) && marginNumbers.has(page) && check.onlyNumber() !== false) {
          issues.push({ kind: 'blank', page, message: '本页只有页码，请核对前后图表的分页。' })
        } else if (check.numberBetweenText(checks)) {
          issues.push({ kind: 'blank', page, message: '本页只有页码，请核对前后内容的分页。' })
        }
      }
      const sparse = allowSeparators ? undefined : check.sparseWithHead(checks)
      if (sparse === 'footnote' && footnotes[i].bottomNote()) {
        issues.push({ kind: 'blank', page, message: '本页内容集中在底部，请核对脚注或分页。' })
      } else if (sparse === 'number' && (betweenFloats(page, frames) || check.matchingNeighbors(checks))) {
        issues.push({ kind: 'blank', page, message: '本页只有页眉和页码，请核对前后内容的分页。' })
      }
      const stamp = check.stampOnly()
      if (stamp && issues.includes(stamp)) issues.splice(issues.indexOf(stamp), 1)
      if (check.collision() && !issues.some(v => v.page === page && v.kind === 'collision')) {
        issues.push({ page, kind: 'collision', message: '图表跨过双栏间隙并与相邻正文重叠，请检查图表宽度。' })
      }
      if (captions[i]?.collision && !issues.some(v => v.page === page && v.kind === 'collision')) {
        issues.push({ page, kind: 'collision', message: '图片可能遮挡图注，请检查裁切范围和图文间距。' })
      }
      const table = check.wideRules()
      if ((table || check.shiftedTag(checks)) && !issues.some(v => v.page === page && v.kind === 'overflow')) {
        issues.push({ page, kind: 'overflow', message: table ? '多行表格横线超出正文右边界，请核对表格宽度。' :
          '公式编号明显偏离相邻编号，可能超出正文右边界。' })
      }
    }
    if (text.linksVisible) {
      // Preserve the missing destinations as explicit referenceWarnings.
      // A real citation, missing printed key or incomplete scan keeps the issue.
      const at = issues.findIndex(row => row.kind === 'reference')
      if (at !== -1) issues.splice(at, 1)
    }
  }
  issues.sort((a, b) => (a.page ?? Infinity) - (b.page ?? Infinity))
  return {
    status: incomplete ? 'partial' : issues.length ? 'review' : 'pass',
    pages: pages || stream.pages,
    rendered: stream.pages,
    textPages: text.count,
    boxes,
    figurePages: frames.flatMap((f, i) => f.floats.length ? [i + 1] : []).slice(0, pageLimit),
    ...(text.labelOverlapPages?.length ? { labelOverlapPages: text.labelOverlapPages } : {}),
    incomplete,
    issueCount: issues.length,
    issues: issues.slice(0, 100),
  }
}
