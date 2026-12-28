import type { PageFrame } from './layout-log'

type Rule = { left: number; right: number; y: number }
type Range = { left: number; top: number; bottom: number }
const pt = 72.27 / 72

/** A footnote can start just below the text while its separator still
 * runs through the last line. Require both independent pieces of evidence:
 * a visible, thin rule in the raster and a raised footnote marker over
 * smaller text near a line of Chinese prose. No page images are retained. */
export class FootnoteCheck {
  private rules: Rule[] = []
  private ranges: Range[] = []
  private notes: number[] = []

  constructor(private frame: PageFrame) {}

  raster(data: Buffer, w: number, h: number) {
    const sx = this.frame.paperWidth / w / pt, sy = this.frame.paperHeight / h / pt
    const stride = Math.max(3, Math.floor(38 / sx))
    for (let y = Math.floor(.54 * h); y < .955 * h && this.rules.length < 64; y++) {
      const offset = y * w
      for (let x = stride; x < w; x += stride) {
        if (data[offset + x] >= 210) continue
        let l = x, r = x + 1
        while (l > 0 && data[offset + l - 1] < 210) l--
        while (r < w && data[offset + r] < 210) r++
        x = r - 1
        if (r - l < stride || r - l > .57 * w || l < .025 * w || l > .66 * w) continue
        // Reject filled bands or solid parts of a diagram.
        let thick = 0
        for (let i = l; i < r; i += 3) {
          if (data[offset + i - w] < 210 && data[offset + i + w] < 210) thick++
        }
        if (thick * 3 > .55 * (r - l)) continue
        this.rules.push({ left: l * sx, right: r * sx, y: (y + .5) * sy })
      }
    }
  }

  text(xml: string) {
    const words: Array<{ left: number; top: number; height: number; body: boolean; mark: boolean }> = []
    const mark = /^(?:\d{1,3}|[*†‡])$/
    const lower = this.frame.paperHeight / pt * .52
    for (const m of xml.matchAll(/<word xMin="([.\d-]+)" yMin="([.\d-]+)" xMax="([.\d-]+)" yMax="([.\d-]+)">([^<]{1,1024})<\/word>/g)) {
      const left = +m[1], top = +m[2], height = +m[4] - top
      if (top < lower || height < 3 || height > 17) continue
      const marker = height < 8.5 && mark.test(m[5])
      if (!marker && +m[3] - left < height * 2) continue
      const body = height >= 7 && /[\u3400-\u9fff]{4}/.test(m[5])
      const indent = left - this.frame.left / pt
      if (height <= 9.5 && height >= 5.5 && indent >= -2 && indent <= 28 &&
          top >= .7 * this.frame.paperHeight / pt && /[\u3400-\u9fff]{4}/.test(m[5])) this.notes.push(top)
      words.push({ left, top, height, body, mark: marker })
      if (words.length > 1000) return
    }
    for (const m of words) {
      if (!m.mark) continue
      let noteHeight = Infinity
      for (const w of words) {
        if (!w.mark && w.height > m.height && w.left >= m.left && w.left < m.left + 55 &&
            w.top > m.top && w.top < m.top + 6) noteHeight = Math.min(noteHeight, w.height)
      }
      if (!Number.isFinite(noteHeight)) continue
      for (const b of words) {
        if (!b.body || m.height >= .8 * b.height || m.left < b.left - 2 || m.left > b.left + 22 ||
            m.top < b.top + 2 || m.top > b.top + b.height + 5) continue
        if (noteHeight >= b.height * .96) continue
        this.ranges.push({ left: b.left, top: Math.max(b.top + .14 * b.height, m.top - 6),
          bottom: Math.min(b.top + .83 * b.height, m.top) })
        if (this.ranges.length >= 32) return
      }
    }
  }

  bottomNote() {
    const width = (this.frame.right - this.frame.left) / pt
    return this.rules.some(r => Math.abs(r.left - this.frame.left / pt) < 3 &&
      r.right - r.left >= .15 * width && r.right - r.left <= .60 * width &&
      r.y >= this.frame.bottom / pt - 85 && r.y < this.frame.bottom / pt &&
      this.notes.some(top => top >= r.y && top < r.y + 15))
  }

  collision() {
    return this.rules.some(rule => this.ranges.some(r => Math.abs(r.left - rule.left) < 4 &&
      rule.y > r.top && rule.y < r.bottom &&
      !this.frame.floats.some(f => f.left < rule.right * pt && f.right > rule.left * pt &&
        f.top <= rule.y * pt && f.bottom >= rule.y * pt)))
  }
}
