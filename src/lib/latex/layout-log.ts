import type { LayoutIssue } from '../types'

const SP = 65536
type Rectangle = { left: number; top: number; right: number; bottom: number }
export interface PageFrame extends Rectangle {
  paperWidth: number
  paperHeight: number
  column: number
  gap: number
  floats: (Rectangle & { wrap?: boolean })[]
}

function numbers(line: string, offset: number, count: number) {
  const fields = line.slice(offset).split(':')
  if (fields.length !== count || !fields.every(s => /^-?\d{1,10}$/.test(s))) return
  return fields.map(v => Number(v) / SP)
}

/** \write nodes are delayed until shipout. Reading the log in order gives
 * physical page numbers even for deferred floats and restarted numbering.
 * Do not infer a page from the source line of a still-floating object. */
export function inspectLog(log: string) {
  const frames: PageFrame[] = []
  const centered: Rectangle[] = []
  const issues: LayoutIssue[] = []
  let frame: PageFrame | undefined
  let boxes = 0, malformed = false, wrapRisk = false
  const waiting = new Map<number, number>()
  function trackWrap(line: number, delta: number) {
    if (waiting.size >= 4096 && !waiting.has(line)) { malformed = true; return }
    const count = (waiting.get(line) ?? 0) + delta
    if (count) waiting.set(line, count)
    else waiting.delete(line)
  }
  const messages = new Set<string>()
  const add = (issue: LayoutIssue) => {
    const key = [issue.page, issue.line, issue.message].join('/')
    if (messages.has(key) || issues.length >= 1000) return
    messages.add(key)
    issues.push(issue)
  }
  for (const line of log.split(/\r?\n/)) {
    if (line.startsWith('AZP:')) {
      frame = undefined
      centered.length = 0
      const dims = numbers(line, 4, 5)
      if (!dims || dims[1] < 1 || dims[2] < 1 || frames.length >= 10000) { malformed = true; continue }
      const [, paperWidth, paperHeight, left, top] = dims
      frame = { paperWidth, paperHeight, left, top, right: left, bottom: top, column: 0, gap: 0, floats: [] }
      frames.push(frame)
    } else if (line.startsWith('AZM:')) {
      const dims = numbers(line, 4, 4)
      if (!frame || !dims || dims[0] <= 0 || dims[1] <= 0) { malformed = true; continue }
      frame.right = frame.left + dims[0]
      frame.bottom = frame.top + dims[1]
      frame.column = dims[2]
      frame.gap = dims[3]
    } else if (line.startsWith('AZB:')) {
      const dims = numbers(line, 6, 6)
      if (!frame || !dims || !/^AZB:[FWI]:/.test(line) ||
          (line[4] === 'I' ? centered : frame.floats).length >= 256) {
        malformed = true
        continue
      }
      const [, width, height, depth, left, y] = dims
      if (width <= 0 || height + depth <= 0) continue
      const page = frames.length
      const label = line[4] === 'W' ? '环绕图表' : '图表'
      const right = left + width
      const top = frame.paperHeight - y - height
      const bottom = top + height + depth
      const overlaps = (b: Rectangle) => Math.min(right, b.right) - Math.max(left, b.left) > 2 &&
        Math.min(bottom, b.bottom) - Math.max(top, b.top) > 2
      // The independent image can ship before or after the wrapping box.
      // It is only evidence for this conflict, never a second float.
      if ((line[4] === 'I' && frame.floats.some(b => b.wrap && overlaps(b))) ||
          (line[4] === 'W' && centered.some(overlaps))) {
        wrapRisk = true
        add({ kind: 'collision', page, message: '居中图片与环绕图表重叠，请检查图片位置。' })
      }
      if (line[4] === 'I') {
        centered.push({ left, top, right, bottom })
        continue
      }
      const dx = Math.max(frame.left - left, right - frame.right)
      const dy = Math.max(frame.top - top, bottom - frame.bottom)
      const gutter = frame.left + frame.column
      const isColumn = frame.column > 0 && frame.column * 2 + frame.gap <= frame.right - frame.left + 1
      if (left < -1 || top < -1 || right > frame.paperWidth + 1 || bottom > frame.paperHeight + 1) {
        add({ kind: 'edge', page, message: label + '超出纸张边界，可能已被裁切。' })
      } else if (dx > 2 || dy > 3) {
        add({ kind: 'overflow', page, message: label + '超出正文' + (dx > dy ? '左右边界' : '上下边界') +
          '约 ' + Math.ceil(Math.max(dx, dy)) + ' pt。' })
      } else if (isColumn && width < frame.right - frame.left - 2 &&
          right > gutter + 2 && left < gutter + frame.gap - 2) {
        add({ kind: 'overflow', page, message: label + '进入双栏间隙，请检查相邻栏。' })
      }
      if (line[4] === 'W' && (left || y) && (dx > 2 || dy > 3)) wrapRisk = true
      if (frame.floats.some(overlaps)) {
        if (line[4] === 'W' || frame.floats.some(b => b.wrap && overlaps(b))) wrapRisk = true
        add({ kind: 'collision', page, message: '图表区域相互重叠，请检查图片与图注。' })
      }
      if (line[4] === 'W') trackWrap(dims[0] * SP, -1)
      frame.floats.push({ left, top, right, bottom, wrap: line[4] === 'W' })
      boxes++
    } else if (/^arxiv-zh-fit: (wrap|block) line \d+$/.test(line)) {
      trackWrap(Number(line.slice(line.lastIndexOf(' ') + 1)), 1)
    } else if (/^AZTINY:math:\d+$/.test(line)) {
      add({ kind: 'size', line: Number(line.slice(12)), message: '公式缩小至原尺寸的 68% 以下，请检查可读性。' })
    } else if (line.startsWith('Overfull ')) {
      const excess = /^Overfull \\([hv])box \(([\d.]+)pt too (wide|high)\)/.exec(line)
      if (!excess || Number(excess[2]) < 1) continue
      const sourceLine = Number(/(?:at lines?|on input line) (\d+)/.exec(line)?.[1]) || undefined
      const amount = Math.ceil(Number(excess[2]) * 10) / 10
      const page = line.includes('while \\output is active') ? frames.length + 1 : undefined
      add({ kind: 'overflow', line: sourceLine, ...(page && { page }), message: (excess[1] === 'h' ?
        '表格、公式或文本超出可用宽度 ' : '内容超出可用高度 ') + amount + ' pt。' })
    } else if (/Optional argument of \\twocolumn\s+too tall on page/.test(line)) {
      add({ kind: 'overflow', page: frames.length + 1, message: '双栏通栏内容过高，请检查标题、摘要和脚注的分页。' })
    } else if (line.includes('Float too large for page by')) {
      add({ kind: 'overflow', message: '图表高度超过页面可用空间。' })
    } else if (/Collision between wrapping environments|wrap(?:figure|table) used inside a conflicting environment/.test(line)) {
      wrapRisk = true
      add({ kind: 'wrap', message: '环绕图表与附近内容存在排版冲突。' })
    } else if (line.startsWith('Missing character: There is no ')) {
      // XeTeX tests a plain space when loading the Academicons symbol
      // font. Never suppress an actual missing icon or a prose glyph.
      if (/^Missing character: There is no   in font \[academicons\.otf\]\/OT(?::language=dflt;)?!$/.test(line.trimEnd())) continue
      const symbol = line.slice('Missing character: There is no '.length).split(' in font')[0].trim().slice(0, 16)
      add({ kind: 'font', message: '字体缺少字符' + (symbol ? ' “' + symbol + '”' : '') + '。' })
    } else if (/There were undefined (?:references|citations)|There were unresolved references/.test(line)) {
      add({ kind: 'reference', message: '存在未解析的引用，正文中可能显示问号。' })
    } else if (line.includes('Infinite glue shrinkage found in box being split')) {
      add({ kind: 'overflow', message: '跨页内容的垂直间距异常，请核对分页位置。' })
    }
  }
  const output = /Output written on [^\n]{1,512}?\((\d+) pages?\b/.exec(log)
  const pages = Number(output?.[1]) || frames.length
  if (!frames.length || pages !== frames.length ||
      frames.some(f => f.bottom <= f.top || f.right <= f.left)) malformed = true
  // A deferred wrap can disappear without a collision warning, e.g. at
  // a page or section break. Compare constructed boxes with shipout marks.
  if (!malformed) for (const [line, count] of waiting) {
    if (count <= 0) continue
    wrapRisk = true
    add({ kind: 'wrap', line, message: '有环绕图表未在成品页定位到，请检查图表和引用是否完整。' })
  }
  return { issues, frames, boxes, pages, malformed, wrapRisk }
}

const repeatedKey = /^(?:LaTeX Warning: Label|Package natbib Warning: Citation) [`']([^\r\n]{1,200})' multiply defined\.\s*$/
const missingLink = /^LaTeX Warning: Hyper reference [`']([^\r\n]{1,200})' on page \S{1,64} undefined on input line \d{1,10}\.\s*$/

/** TeX hard-wraps the log at max_print_line (usually 79), including
 * mid-key, mid-word and just after a space. Require a complete warning
 * and never splice another diagnostic or a paragraph into the key. */
function warningKey(lines: string[], index: number, pattern: RegExp) {
  let text = lines[index]
  const width = text.length
  for (let n = 0; n <= 5 && text.length <= 400; n++) {
    const key = pattern.exec(text)?.[1]
    if (key) return key
    const next = lines[index + n + 1]
    if (width < 60 || lines[index + n].length !== width || !next || next.length > width ||
        /^(?:!|LaTeX |Package |Class |AZ[A-Z]+:)/.test(next)) break
    text += next
  }
}

/** Explicit \hyperref[key]{text} links can lose their destination even
 * when their printed text is intact. Never classify mixed or truncated
 * warnings, ordinary references or citations as just missing links. */
export function unlinkedTargets(log: string) {
  if (!log.includes('LaTeX Warning: Hyper reference ') ||
      !log.includes('There were undefined references.') ||
      /There were (?:undefined citations|unresolved references)|(?:LaTeX|Package \S+) Warning: (?:Reference\b|Citation\b|[^\r\n]*undefined (?:references|citations)(?!\.))/i.test(log)) return []
  const labels = new Set<string>()
  const lines = log.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('LaTeX Warning: Hyper reference')) continue
    const key = warningKey(lines, i, missingLink)
    if (!key || !/^[A-Za-z0-9._+-]{3,64}$/.test(key) || labels.size >= 128) return []
    labels.add(key)
  }
  return [...labels]
}

export function referenceWarnings(log: string) {
  // A broken link can be reported even alongside an unresolved citation.
  // Only unlinkedTargets(), with independent PDF verification, can clear
  // a reference issue. Do not guess or rewrite the author's destinations.
  const raw = new Set<string>(), citations = new Set<string>(), links = new Set<string>()
  const lines = log.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const bucket = line.startsWith('LaTeX Warning: Label ') ? raw
      : line.startsWith('LaTeX Warning: Hyper reference ') ? links
      : line.startsWith('Package natbib Warning: Citation ') ? citations : undefined
    if (!bucket) continue
    const key = warningKey(lines, i, bucket === links ? missingLink : repeatedKey)
    if (key) bucket.add(key)
  }
  // Collapse generated subfigure and cleveref aliases only when the
  // corresponding base key is present. An author may use @ in a name.
  const labels = new Set<string>()
  for (const key of raw) {
    const base = key.replace(/^sub@/, '').replace(/@cref$/, '')
    labels.add(raw.has(base) ? base : key)
  }
  const warnings: string[] = []
  if (labels.size) warnings.push('有 ' + labels.size + ' 个重复的引用标签，跳转目标可能有误（' +
    [...labels].slice(0, 3).join('、') + (labels.size > 3 ? ' 等' : '') + '）。')
  else if (/^LaTeX Warning: There were multiply-defined labels\./m.test(log))
    warnings.push('有重复的引用标签，跳转目标可能有误，请按原文核对。')
  if (citations.size) warnings.push('有 ' + citations.size + ' 个重复的文献引用键，引用编号可能有误（' +
    [...citations].slice(0, 3).join('、') + (citations.size > 3 ? ' 等' : '') + '）。')
  else if (/^Package natbib Warning: There were multiply defined citations\./m.test(log))
    warnings.push('有重复的文献引用键，引用编号可能有误，请按原文核对。')
  if (links.size) warnings.push('有 ' + links.size + ' 个内部链接缺少跳转目标（' +
    [...links].slice(0, 5).join('、') + (links.size > 5 ? ' 等' : '') + '）。请按原文核对。')
  return warnings
}
