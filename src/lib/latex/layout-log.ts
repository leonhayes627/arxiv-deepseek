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
  const issues: LayoutIssue[] = []
  let frame: PageFrame | undefined
  let boxes = 0, malformed = false, wrapRisk = false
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
      if (!frame || !dims || !/^AZB:[FW]:/.test(line) || frame.floats.length >= 256) {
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
      if (frame.floats.some(b =>
        Math.min(right, b.right) - Math.max(left, b.left) > 2 &&
        Math.min(bottom, b.bottom) - Math.max(top, b.top) > 2)) {
        if (line[4] === 'W' || frame.floats.some(b => b.wrap)) wrapRisk = true
        add({ kind: 'collision', page, message: '图表区域相互重叠，请检查图片与图注。' })
      }
      frame.floats.push({ left, top, right, bottom, wrap: line[4] === 'W' })
      boxes++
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
  return { issues, frames, boxes, pages, malformed, wrapRisk }
}

/** Explicit \hyperref[key]{text} links can lose their destination even
 * when their printed text is intact. Never classify mixed or truncated
 * warnings, ordinary references or citations as just missing links. */
export function unlinkedTargets(log: string) {
  if (!log.includes('LaTeX Warning: Hyper reference ') ||
      !log.includes('There were undefined references.') ||
      /There were (?:undefined citations|unresolved references)|(?:LaTeX|Package \S+) Warning: (?:Reference\b|Citation\b|[^\r\n]*undefined (?:references|citations)(?!\.))/i.test(log)) return []
  const labels = new Set<string>()
  for (const line of log.split(/\r?\n/)) {
    if (!line.startsWith('LaTeX Warning: Hyper reference ')) continue
    const m = /^LaTeX Warning: Hyper reference .([A-Za-z0-9._+-]{3,64})' on page \S+ undefined on input line \d+\.\s*$/.exec(line)
    if (!m || labels.size >= 128) return []
    labels.add(m[1])
  }
  return [...labels]
}

export function referenceWarnings(log: string) {
  // Preserve references from the author. Guessing which of multiple
  // destinations the author intended could silently change the paper.
  const labels = new Set<string>()
  for (const match of log.matchAll(/LaTeX Warning: Label .([^'\r\n]{1,120})' multiply defined/g)) {
    const label = match[1].replace(/^sub@/, '').replace(/@cref$/, '')
    if (label) labels.add(label)
  }
  const warnings: string[] = []
  if (labels.size) warnings.push('原稿中有 ' + labels.size + ' 个重复的引用标签，跳转目标可能有误（' +
    [...labels].slice(0, 3).join('、') + (labels.size > 3 ? ' 等' : '') + '）。')
  const links = unlinkedTargets(log)
  if (links.length) warnings.push('有 ' + links.length + ' 个内部链接缺少跳转目标（' +
    links.slice(0, 5).join('、') + (links.length > 5 ? ' 等' : '') + '）。请按原文核对。')
  return warnings
}
