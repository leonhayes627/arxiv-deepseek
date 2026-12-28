import type { PageFrame } from './layout-log'

type Box = PageFrame['floats'][number]
type Ink = { box: Box; first: number; sx: number; sy: number; rows: Uint16Array }
const pt = 72.27 / 72

/** An explicit figure number and consecutive Chinese caption lines avoid
 * treating axis ticks, legends or scattered text inside a plot as prose. */
function captions(xml: string) {
  const groups: Box[][] = []
  if (xml.length > 1_000_000 || !/>(?:图|Fig)/.test(xml)) return groups
  for (const block of xml.matchAll(/<block\b[^>]{0,320}>([\s\S]*?)<\/block>/g)) {
    if (!/>(?:图|Fig)/.test(block[1])) continue
    const lines: Box[] = []
    for (const line of block[1].matchAll(/<line xMin="([.\d-]+)" yMin="([.\d-]+)" xMax="([.\d-]+)" yMax="([.\d-]+)">([\s\S]*?)<\/line>/g)) {
      const left = +line[1] * pt, top = +line[2] * pt, right = +line[3] * pt, bottom = +line[4] * pt
      const h = bottom - top
      if (!(h >= 6 && h <= 18 && right - left >= 40) || line[5].length > 8192) break
      const text = [...line[5].matchAll(/<word\b[^>]*>([^<]*)<\/word>/g)].map(m => m[1]).join('')
      if (!lines.length && !/^(?:图|Fig(?:ure)?\.?)[\dA-Z]{1,6}[:：.]/.test(text)) break
      if (!/[\u3400-\u9fff]{3}/.test(text)) break
      const prev = lines.at(-1)
      if (prev && (Math.abs(lines[0].left - left) > 5 || top - prev.bottom > 6 ||
          top < prev.bottom - 1 || Math.abs(h - (prev.bottom - prev.top)) > 2)) break
      lines.push({ left, top, right, bottom })
      if (lines.length === 6) break
    }
    if (lines.length >= 2) groups.push(lines)
    if (groups.length === 16) break
  }
  return groups
}

/** Remember only the ends of one long, continuous run per scanline and
 * the overall ink fraction. Require midtones with a stable fill to avoid
 * photographs, light washes, and white lettering on a dark background. */
function paintedRows(data: Buffer, w: number, box: Box, sx: number, sy: number, first: number, end: number): Ink | undefined {
  const left = Math.max(0, Math.floor(box.left / sx)), right = Math.min(w, Math.ceil(box.right / sx))
  if (right - left < 85 || end - first < 32) return
  const rows = new Uint16Array((end - first) * 3)
  let filled = 0
  for (let y = first, i = 0; y < end; y++, i += 3) {
    const pos = y * w
    let start = left, a = left, b = left, count = 0
    for (let x = left; x < right; x++) {
      if (data[pos + x] >= 225) { start = x + 1; continue }
      count++
      if (x + 1 - start > b - a) { a = start; b = x + 1 }
    }
    rows[i + 2] = Math.round(100 * count / (right - left))
    if ((b - a) * sx < 34) continue
    let stable = 0
    for (let x = a; x < b - 1; x += 3) {
      const v = data[pos + x]
      if (v >= 55 && v <= 215 && Math.abs(v - data[pos + x + 1]) < 4) stable++
    }
    if (stable * 3 < .4 * (b - a)) continue
    rows[i] = a
    rows[i + 1] = b
    filled++
  }
  if (filled * sy >= 14) return { box, first, sx, sy, rows }
}

function obstructed(lines: Box[], { box, first, sx, sy, rows }: Ink) {
  const head = lines[0], width = box.right - box.left, height = head.bottom - head.top
  if (head.left < box.left - 3 || head.right > box.right + 12 ||
      head.top < box.top - 3 || lines[1].bottom > box.bottom + 3) return false
  const index = (y: number) => Math.min(rows.length, 3 * Math.max(0, Math.round(y / sy) - first))
  // A vertical edge must cut through at least three different lines.
  // A label wholly inside a colored panel is not a collision.
  if (head.left > box.left + .25 * width && lines.length >= 3) {
    const edges: number[] = []
    for (const line of lines) {
      const crossed: number[] = []
      const end = index(line.bottom)
      for (let i = index(line.top); i < end; i += 3) {
        const right = rows[i + 1] * sx
        if (rows[i] * sx <= line.left - 22 && right >= line.left + 11 && right <= line.right - 20) crossed.push(right)
      }
      if (crossed.length * sy >= .55 * (line.bottom - line.top)) {
        edges.push(crossed.sort((a, b) => a - b)[Math.floor(crossed.length / 2)])
      }
    }
    return edges.some(x => edges.filter(u => Math.abs(x - u) < 2.5).length >= 3)
  }
  // A bottom edge crosses the first line, with a clear continuation
  // below. Do not report a full-width caption on a colored background.
  if (head.right - head.left < .62 * width || head.left > box.left + .18 * width) return false
  const end = index(lines[1].bottom)
  let last = -1, dense = 0, light = 0
  for (let i = index(head.top - 16); i < end; i += 3) {
    const y = (first + i / 3 + .5) * sy
    if (rows[i] * sx < head.left + 12 && rows[i + 1] * sx > head.right - 12) {
      last = y
      dense++
    }
    if (y >= lines[1].top && rows[i + 2] < 60) light++
  }
  return last >= head.top + .34 * height && last <= lines[1].top + .3 * height &&
    dense * sy >= .75 * (last - head.top + 16) && light * sy >= .45 * height
}

// A second, mostly white PDF can cover the middle of a caption while
// pdftotext still returns all of its words. Inspect only the narrow strip
// at the join of two aligned floats. Store just two ink counts per row.
type Join = { box: Box; first: number; sy: number; rows: Uint16Array }

function floatJoins(frame: PageFrame, data: Buffer, w: number, h: number, sx: number, sy: number) {
  const joins: Join[] = []
  for (const box of frame.floats) {
    const width = box.right - box.left
    if (box.wrap || width < 180 || box.left < 0 || box.right > frame.paperWidth ||
        !frame.floats.some(next => !next.wrap && next !== box &&
          Math.abs(next.left - box.left) < 4 && Math.abs(next.right - box.right) < 4 &&
          next.top >= box.bottom - 6 && next.top <= box.bottom + 26)) continue
    const first = Math.max(0, Math.floor((box.bottom - 32) / sy))
    const end = Math.min(h, Math.ceil((box.bottom + 32) / sy))
    if (end <= first) continue
    const rows = new Uint16Array(2 * (end - first))
    const left = Math.floor(box.left / sx), mid = Math.ceil((box.left + width * .14) / sx)
    const right = Math.floor((box.left + width * .51) / sx)
    for (let y = first; y < end; y++) {
      const offset = 2 * (y - first)
      for (let x = left; x < right; x++) {
        if (data[y * w + x] < 215) rows[offset + (x < mid ? 0 : 1)]++
      }
    }
    joins.push({ box, first, sy, rows })
  }
  return joins
}

function hiddenCaption(lines: Box[], { box, first, sy, rows }: Join) {
  const width = box.right - box.left
  const [a, b] = lines
  if (a.top < box.bottom - 31 || b.bottom > box.bottom + 31 || b.bottom <= box.bottom ||
      a.right < box.left + .8 * width || b.right < box.left + .56 * width ||
      Math.abs(a.left - box.left) > 5 || Math.abs(b.left - box.left) > 5) return false
  for (const line of [a, b]) {
    const inset = .17 * (line.bottom - line.top)
    const start = Math.ceil((line.top + inset) / sy) - first
    const end = Math.floor((line.bottom - inset) / sy) - first
    if (start < 0 || end * 2 > rows.length || end - start < 3) return false
    let edge = 0, center = 0
    for (let i = start; i < end; i++) {
      edge += rows[i * 2]
      center += rows[i * 2 + 1]
    }
    if (edge < 5 || center > 1) return false
  }
  return true
}

/** Poppler text and raster streams can arrive in either order. Never
 * retain page images or text. Bound the compact row data to two page
 * heights and discard it as soon as both measurements are available. */
export class CaptionCheck {
  private groups?: Box[][]
  private ink?: Ink[]
  private joins: Join[] = []
  collision = false

  constructor(private frame: PageFrame) {}

  text(xml: string) {
    if (this.ink?.length === 0 && !this.joins.length) return
    this.groups = captions(xml)
    this.compare()
  }

  raster(data: Buffer, w: number, h: number) {
    if (this.groups?.length === 0) return
    const sx = this.frame.paperWidth / w, sy = this.frame.paperHeight / h
    if (!(sx > 0 && sy > 0 && sx <= 2 && sy <= 2 && Math.abs(sx / sy - 1) < .01)) return
    this.joins = floatJoins(this.frame, data, w, h, sx, sy)
    this.ink = []
    let remaining = 2 * h
    for (const box of this.frame.floats) {
      if (box.wrap) continue
      const first = Math.max(0, Math.floor(box.top / sy)), end = Math.min(h, Math.ceil(box.bottom / sy))
      if (end <= first || (remaining -= end - first) < 0) break
      const band = paintedRows(data, w, box, sx, sy, first, end)
      if (band) this.ink.push(band)
    }
    this.compare()
  }

  private compare() {
    if (!this.groups || !this.ink) return
    const groups = this.groups
    this.collision = this.ink.some(area => groups.some(lines => obstructed(lines, area))) ||
      this.joins.some(area => groups.some(lines => hiddenCaption(lines, area)))
    this.joins = []
    this.ink = this.groups = undefined
  }
}
