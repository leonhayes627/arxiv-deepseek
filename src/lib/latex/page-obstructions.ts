import type { LayoutIssue } from '../types'
import type { PageFrame } from './layout-log'

const pt = 72.27 / 72
type Band = { top: number; bottom: number }
type Bounds = Band & { left: number; right: number }
type Line = Band & { y: number; left: boolean; edgeHeight: number }
type Tag = { y: number; h: number; n: number; right: number }

/** An isolated diagram or equation near the bottom is not a displaced
 * footnote. Exclude the footer itself, margin-aligned material and rules. */
function centeredBody(data: Buffer, w: number, h: number, first: number, frame: PageFrame) {
  const sx = frame.paperWidth / w, sy = frame.paperHeight / h
  const end = Math.floor(frame.bottom / sy)
  let left = w, right = 0, bottom = first, count = 0
  for (let y = first; y < end; y++) {
    for (let x = 0; x < w; x++) {
      if (data[y * w + x] >= 202) continue
      left = Math.min(left, x)
      right = Math.max(right, x)
      bottom = y
      count++
    }
  }
  const width = frame.right - frame.left
  return count >= .15 * w && (bottom - first) * sy >= 5 &&
    left * sx > frame.left + .15 * width && right * sx < frame.right - .15 * width &&
    Math.abs((left + right) * sx - frame.left - frame.right) < .08 * width
}

/** Compare the final, visibly painted page to the declared text area.
 * A TeX hbox can silently conceal a large drawing. Conversely, coordinates
 * from pdftotext can extend outside an intentionally clipped source image.
 * Keep only small sets of measured locations, never page images or prose. */
export class PageObstructions {
  private dual: boolean
  private usable: boolean
  private gutter: Band[] = []
  private bridges: number[] = []
  private lines: Line[] = []
  private rules: { y: number; right: number }[] = []
  private margin: number[] = []
  private tags: Tag[] = []
  private tableRows: number[] = []
  private stamp?: { left: number; right: number }
  private stampWords: (Band & { left: number; right: number })[] = []
  private leftInk: number[] = []
  private edge?: LayoutIssue
  private header = ''
  private headerWidth = 0
  private headerNumber = false
  private spare?: 'number' | 'footnote'
  private number?: Bounds
  private numberInk?: Bounds
  private footerInk?: Bounds
  private soleWord = false
  private content = false
  private bodyLetters = 0
  private notice = false
  private noticeInk = false
  private centered = false
  private mathOrArt = false

  constructor(private f: PageFrame, embedded: boolean, private page: number) {
    const width = f.right - f.left
    this.dual = f.gap >= 4 && f.column > 100 && Math.abs(width - 2 * f.column - f.gap) < 2
    this.usable = !embedded && width > 150 && f.left > 14 && f.right <= f.paperWidth - 14 &&
      f.top >= 0 && f.bottom <= f.paperHeight && f.bottom - f.top > 100 &&
      (this.dual || Math.abs(width - f.column) < 2)
  }

  raster(data: Buffer, w: number, h: number) {
    const f = this.f
    const sx = f.paperWidth / w, sy = f.paperHeight / h
    if (!this.usable || Math.abs(sx / sy - 1) > .01 || sx > 2 || sy > 2) return
    const start = Math.ceil((f.top + 2) / sy), end = Math.floor((f.bottom - 2) / sy)
    if (this.dual) {
      if (!f.floats.length || f.floats.length > 32) return
      const a = Math.round((f.left + f.column) / sx)
      const b = Math.round((f.right - f.column) / sx)
      const left = a - Math.ceil(10 / sx), right = b + Math.ceil(10 / sx)
      const maxLight = Math.floor(6 / sx)
      const reach = Math.ceil(14 / sx)
      let first = -1, rule = -1
      for (let y = start; y <= end; y++) {
        let light = 0, gapInk = 0
        const row = y * w
        // White vector charts can cross the next column with only their
        // grid lines. Require a continuous dark stroke well into both
        // columns. The rendered pixels already respect PDF clipping.
        let solid = data[row + a] < 180 && data[row + b - 1] < 180
        for (let x = a - reach; solid && x <= b + reach; x++) {
          if (data[row + x] >= 180) solid = false
        }
        if (solid) {
          if (rule < 0) rule = y
        } else if (rule >= 0) {
          if ((y - rule) * sy < 2.6 && this.bridges.length < 96) this.bridges.push((rule + y) * sy / 2)
          rule = -1
        }
        for (let x = left; x <= right && light <= maxLight; x++) {
          if (data[row + x] >= 192) light++
          else if (x >= a && x < b) gapInk++
        }
        // Permit frame padding while still requiring actual ink in the
        // gap, not just a photograph on either side of a clean gutter.
        if (light <= maxLight && gapInk >= .33 * (b - a) && y < end) {
          if (first === -1) first = y
        } else if (first !== -1) {
          if ((y - first) * sy >= 12) this.gutter.push({ top: first * sy, bottom: y * sy })
          first = -1
        }
      }
      return
    }
    const left = Math.round((f.left + 3) / sx), edge = Math.ceil((f.right + 16) / sx)
    const inner = Math.ceil((f.right + 5) / sx)
    for (let y = start; y < end; y++) {
      const row = y * w
      let x = inner
      while (x < w && data[row + x] >= 190) x++
      if (x === w) continue
      this.margin.push((y + .5) * sy)
      // One-sided, repeated hairlines. Exclude centered oversize art,
      // colored bands, headers, lone dividers and the physical page edge.
      if (edge >= w || data[row + edge] >= 207 || data[row + left] >= 207 ||
          data[row + left - Math.ceil(8 / sx)] < 207 || this.rules.length >= 150) continue
      let i = left
      while (i < w && data[row + i] < 207) i++
      if (i <= edge || i * sx > f.paperWidth - 8) continue
      let above = 0, below = 0
      for (let k = 1; k < 10; k++) {
        const pos = row + left + Math.floor((edge - left) * k / 10)
        if (data[pos - 2 * w] < 207) above++
        if (data[pos + 2 * w] < 207) below++
      }
      if (above >= 6 || below >= 6) continue
      this.rules.push({ y: (y + .5) * sy, right: i * sx })
    }
  }

  leftEdge(issue: LayoutIssue, data: Buffer, w: number, h: number, near: number) {
    const sx = this.f.paperWidth / w, sy = this.f.paperHeight / h
    if (Math.abs(sx / sy - 1) > .01 || near >= w || sx > 2 || this.f.left < 38) return
    for (let y = 0; y < h; y++) {
      const row = y * w
      if (data[row] < 202) return // Actual ink touching the edge is never exempt.
      if (data[row + Math.round(31 / sx)] < 202) return
      for (let x = 1; x < near; x++) {
        if (data[row + x] >= 202) continue
        this.leftInk.push((y + .5) * sy)
        break
      }
    }
    this.edge = issue
  }

  /** A running head may be the first ink on an otherwise empty page.
   * Save only the position and width of its words. Require the same
   * pattern on two nearby pages, plus a separate footnote or float test. */
  belowHead(data: Buffer, first: number, count: number, w: number, h: number) {
    if (!this.usable || this.page <= 1 || this.f.floats.length || this.f.top > .24 * this.f.paperHeight) return
    const sy = this.f.paperHeight / h
    if (count < .25 * w && first * sy > this.f.bottom + 1) {
      const start = Math.max(0, Math.floor((this.f.top - 2) / sy)) * w
      if (!count) {
        // A pale chart may have no dark pixels at the ink threshold.
        for (let i = start; i < data.length; i++) if (data[i] !== 255) return
      } else {
        this.footerInk = this.inkBox(data, w, h, start)
        if (!this.footerInk) return
      }
      this.spare = 'number'
    } else if (first >= .7 * h && first < .93 * h && count >= .1 * w && count <= .015 * w * h) this.spare = 'footnote'
  }

  /** Small marginal marks are not necessarily folios. Check the bounds
   * of even very pale paint before calling an otherwise sparse page empty.
   * The additional raster scan runs only on potential number-only pages. */
  pageInk(data: Buffer, w: number, h: number, ink: number, first: number, last: number) {
    const sx = this.f.paperWidth / w, sy = this.f.paperHeight / h
    if (!this.usable || Math.abs(sx / sy - 1) > .01) return
    this.content = ink >= .5 * w && first < .8 * h && last - first > .06 * h
    this.noticeInk = ink >= .25 * w && first >= .70 * h
    if (this.noticeInk && !this.f.floats.length) this.centered = centeredBody(data, w, h, first, this.f)
    if (this.f.floats.length || ink >= .25 * w || last - first > .03 * h ||
        (first * sy <= this.f.bottom && last * sy >= this.f.top)) return
    this.numberInk = this.inkBox(data, w, h, 0)
  }

  private inkBox(data: Buffer, w: number, h: number, start: number) {
    const sx = this.f.paperWidth / w, sy = this.f.paperHeight / h
    let left = w, right = 0, top = h, bottom = 0
    for (let i = start; i < data.length; i++) {
      if (data[i] === 255) continue
      const x = i % w, y = Math.floor(i / w)
      left = Math.min(left, x)
      right = Math.max(right, x)
      top = Math.min(top, y)
      bottom = Math.max(bottom, y)
      if ((right - left) * sx > 46 || (bottom - top) * sy > 20) return
    }
    if (left <= right) return { left: left * sx, right: (right + 1) * sx, top: top * sy, bottom: (bottom + 1) * sy }
  }

  printedBlankNotice() { return this.notice && this.noticeInk }
  centeredObject() { return this.mathOrArt && this.centered }

  private matchesNumber(ink?: Bounds) {
    const word = this.number
    return !!(ink && word && (word.top >= this.f.bottom + 1 || word.bottom <= this.f.top - 1) &&
      ink.left >= word.left - 2 && ink.right <= word.right + 2 &&
      ink.top >= word.top - 2 && ink.bottom <= word.bottom + 2)
  }

  onlyNumber() {
    if (!this.usable) return
    return this.soleWord && this.matchesNumber(this.numberInk)
  }

  /** A longtable is not a float. Its pages have no AZB markers. Instead
   * require the two neighboring text pages to carry consecutive folios
   * in the same position, outside the body, with identical type size. */
  numberBetweenText(pages: PageObstructions[]) {
    return !!this.onlyNumber() && this.matchingNeighbors(pages)
  }

  matchingNeighbors(pages: PageObstructions[]) {
    const n = this.number
    if (!n || this.page <= 1 || this.page >= pages.length) return false
    return [pages[this.page - 2], pages[this.page]].every(p => {
      const m = p.number
      if (!p.content || p.bodyLetters < 20 || !m || (m.top < p.f.bottom + 1 && m.bottom > p.f.top - 1) ||
          Math.abs(p.f.paperWidth - this.f.paperWidth) > 1 || Math.abs(p.f.paperHeight - this.f.paperHeight) > 1 ||
          Math.abs(n.top - m.top) > 1 || Math.abs(n.bottom - m.bottom) > 1) return false
      return Math.abs(n.left - m.left) < 1 || Math.abs(n.right - m.right) < 1 ||
        Math.abs(n.left + n.right - m.left - m.right) < 2
    })
  }

  sparseWithHead(pages: PageObstructions[]) {
    if (!this.spare || this.headerWidth < 35 || this.header.length > 240) return
    if (this.spare === 'number' && (this.footerInk ? !this.matchesNumber(this.footerInk) : !this.headerNumber)) return
    const close = pages.slice(Math.max(0, this.page - 3), this.page + 2)
    if (close.filter(p => p !== this && p.header === this.header).length >= 2) return this.spare
  }

  text(xml: string) {
    const f = this.f
    const firstWord = xml.indexOf('<word ')
    this.soleWord = firstWord >= 0 && firstWord === xml.lastIndexOf('<word ')
    if (xml.length < 4096) {
      const message = [...xml.matchAll(/<word\b[^>]*>([^<]*)<\/word>/g)]
        .map(m => m[1]).filter(s => s !== String(this.page)).join('').replace(/\s/g, '')
      this.notice = /^(?:(?:thispage(?:is|was|hasbeen)?)?(?:intentionally|deliberately)(?:left)?blank|[本此该]页(?:特意|特地|有意|刻意|故意)?留白)[.。]?$/i.test(message)
      this.mathOrArt = !message || /^\(?\d{1,6}\)?$/.test(message) ||
        (/[=≈≤≥]/.test(message) && /^[A-Za-z0-9\u0370-\u03ff=≈≤≥+−*/().^_-]{1,120}$/.test(message))
    }
    // Retain only long lines of Chinese body text at the expected column
    // origin. Block bounds distinguish a paragraph crossing a wide float
    // from labels and captions completely inside it.
    if (this.usable && this.dual && f.floats.length && f.floats.length <= 32) {
      for (const block of xml.matchAll(/<block xMin="[.\d-]+" yMin="([.\d-]+)" xMax="[.\d-]+" yMax="([.\d-]+)">([\s\S]*?)<\/block>/g)) {
        for (const line of block[3].matchAll(/<line xMin="([.\d-]+)" yMin="([.\d-]+)" xMax="([.\d-]+)" yMax="([.\d-]+)">([\s\S]*?)<\/line>/g)) {
          if (!/[\u3400-\u9fff]{4}/.test(line[5])) continue
          const x = +line[1] * pt, width = +line[3] * pt - x, height = (+line[4] - +line[2]) * pt
          if (height < 6 || height > 16 || width < .55 * f.column || width > f.column + 12) continue
          const left = Math.abs(x - f.left) < 3
          if (!left && Math.abs(x - f.right + f.column) >= 3) continue
          const near = !left || Math.abs(x + width - f.left - f.column) < 4
          this.lines.push({ left, y: (+line[2] + +line[4]) * pt / 2, top: +block[1] * pt, bottom: +block[2] * pt,
            edgeHeight: near ? height : 0 })
          if (this.lines.length >= 256) break
        }
        if (this.lines.length >= 256) break
      }
    }
    const stamp = /arXiv:/i.test(xml)
    if (!stamp && !this.usable) return
    for (const m of xml.matchAll(/<word xMin="([.\d-]+)" yMin="([.\d-]+)" xMax="([.\d-]+)" yMax="([.\d-]+)">([^<]{1,128})<\/word>/g)) {
      const left = +m[1] * pt, top = +m[2] * pt, right = +m[3] * pt, bottom = +m[4] * pt
      const h = bottom - top, y = (top + bottom) / 2
      if (m[5] === String(this.page) && h >= 5 && h <= 17 && right > left && right - left < 45 &&
          (bottom < f.top || top > f.bottom || this.soleWord)) this.number = { left, top, right, bottom }
      if (this.bodyLetters < 20 && top > f.top && bottom < f.bottom && /[A-Za-z\u3400-\u9fff]/.test(m[5])) {
        this.bodyLetters += m[5].length
      }
      if (bottom < f.top - 2 && h >= 6 && h <= 17 && this.header.length <= 240) {
        if (m[5] === String(this.page)) this.headerNumber = true
        else {
          this.header += [left, top, right, bottom].map(Math.round).join(':') + '/'
          this.headerWidth += right - left
        }
      }
      if (stamp && left >= 1 && left < 9 && right - left >= 6 && right < 30 && this.stampWords.length < 12) {
        if (h > 64 && /^arXiv:(?:\d{4}\.\d{4,5}|[\w.-]+\/\d{7})(?:v\d+)?$/i.test(m[5])) this.stamp = { left, right }
        else if (!/^(?:\[[\w.-]{2,28}\]|\d{1,2}|[12]\d{3}|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)$/.test(m[5])) continue
        this.stampWords.push({ left, top, right, bottom })
      }
      if (!this.usable || this.dual || y <= f.top || y >= f.bottom || h < 5 || h > 16) continue
      if (Math.abs(left - f.left) < 14 && this.tableRows.length < 256) this.tableRows.push(y)
      const tag = /^\((\d{1,4})\)$/.exec(m[5])
      if (tag && this.tags.length < 64 && right >= f.right - 3 && right < f.paperWidth - 8 &&
          !f.floats.some(b => b.top <= y && b.bottom >= y)) this.tags.push({ y, h, right, n: Number(tag[1]) })
    }
  }

  stampOnly() {
    const src = this.stamp
    if (!this.edge || !src || !this.leftInk.length) return
    const words = this.stampWords.filter(w => Math.abs(src.left - w.left) < 1 && Math.abs(src.right - w.right) < 1)
    if (this.leftInk.every(y => words.some(w => y > w.top - 1.5 && y < w.bottom + 1.5))) return this.edge
  }

  collision() {
    if (this.bridges.length >= 3 && this.lines.length >= 3 && this.crossedRules()) return true
    if (!this.gutter.length || this.lines.length < 2) return false
    return this.f.floats.some(f => !f.wrap && this.gutter.some(b => {
      const top = Math.max(f.top, b.top), bottom = Math.min(f.bottom, b.bottom)
      if (bottom - top < 12) return false
      for (const left of [true, false]) {
        const adjacent = left ? f.left >= this.f.right - this.f.column - 2 : f.right <= this.f.left + this.f.column + 2
        let first = Infinity, last = -Infinity
        for (const line of this.lines) {
          if (line.left !== left || line.y < top || line.y > bottom) continue
          if (!adjacent && line.top >= f.top - 10 && line.bottom <= f.bottom + 10) continue
          first = Math.min(first, line.y)
          last = Math.max(last, line.y)
        }
        if (last - first >= 8) return true
      }
      return false
    }))
  }

  private crossedRules() {
    const f = this.f
    return f.floats.some(box => {
      if (box.wrap || Math.abs(box.right - box.left - f.column) > 3) return false
      const left = Math.abs(box.right - f.right) < 3
      if (!left && Math.abs(box.left - f.left) >= 3) return false
      // An isolated table or legend entirely inside the drawing's
      // vertical band is not evidence of an adjacent paragraph.
      const body = this.lines.filter(l => l.left === left && l.edgeHeight && l.y > box.top && l.y < box.bottom &&
        (l.top < box.top - 8 || l.bottom > box.bottom + 8))
      if (body.length < 3) return false
      let last = -Infinity, hits = 0
      for (const y of this.bridges) {
        if (y < box.top || y > box.bottom || y - last < 8) continue
        if (!body.some(l => Math.abs(l.y - y) <= .36 * l.edgeHeight)) continue
        last = y
        if (++hits >= 3) return true
      }
      return false
    })
  }

  wideRules() {
    if (this.rules.length < 4 || this.rules.length > 96 || this.tableRows.length < 3) return false
    for (const rule of this.rules) {
      let last = rule.y, rows = 0
      for (const next of this.rules) {
        if (next.y - last < 7 || Math.abs(rule.right - next.right) > 2) continue
        if (next.y - last > 100) break
        if (!this.tableRows.some(y => y > last + 1 && y < next.y - 1)) break
        if (++rows === 3) return true
        last = next.y
      }
    }
    return false
  }

  /** A display can occur at a page break, or two consecutive displays
   * can share the same excess width. Use only directly neighboring
   * numbers from pages with the same text width, in reading order. */
  shiftedTag(pages?: PageObstructions[]) {
    const edge = this.f.right
    const outside = this.tags.filter(t => t.right >= edge + 12 &&
      this.margin.filter(y => Math.abs(y - t.y) < t.h / 2).length >= 3)
    if (!outside.length) return false
    const close = pages ? pages.slice(Math.max(0, this.page - 2), this.page + 1) : [this]
    return outside.some(first => {
      const last = outside.find(t => t.n === first.n + 1 && t.y > first.y &&
        Math.abs(t.h - first.h) < .6 && Math.abs(t.right - first.right) < 2) ?? first
      let before = false, after = false, local = false, aligned = 0
      for (const p of close) {
        if (Math.abs((p.f.right - p.f.left) - (edge - this.f.left)) > 2) continue
        for (const t of p.tags) {
          if (Math.abs(t.right - p.f.right) >= 3 || Math.abs(t.h - first.h) >= .6) continue
          aligned++
          if (t.n === first.n - 1 && (p === this ? t.y < first.y : p.page < this.page)) before = true
          else if (t.n === last.n + 1 && (p === this ? t.y > last.y : p.page > this.page)) after = true
          else continue
          if (p === this) local = true
        }
      }
      return aligned >= 3 && local && before && after
    })
  }
}
