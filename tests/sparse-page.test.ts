import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inspectInk, isolatedPageNumber } from '../src/lib/latex/pdf-audit'
import type { PageFrame } from '../src/lib/latex/layout-log'

// Poppler at 950 px, US Letter. Reproduce the three ink bands from
// Decision Transformer without embedding the paper or depending on TeX.
const w = 735, h = 950
function footnoteOnly() {
  const data = Buffer.alloc(w * h, 255)
  data.fill(0, 851 * w + 130, 851 * w + 302)
  for (let y = 854; y <= 864; y++) {
    for (let x = 145; x <= 568; x += 4) data[y * w + x] = 80
  }
  for (let y = 891; y <= 898; y++) data.fill(0, y * w + 364, y * w + 367)
  return data
}

test('正文之间仅剩脚注、分隔线和页码时提示检查分页', () => {
  const data = footnoteOnly()
  assert.deepEqual(inspectInk(data, w, h, 2), [
    { kind: 'blank', page: 2, message: '本页内容集中在底部，请核对脚注或分页。' },
  ])
  data.fill(0, 858 * w + w - 5, 859 * w)
  assert.deepEqual(inspectInk(data, w, h, 2).map(i => i.kind), ['blank', 'edge'])
})

test('稀疏页须从顶部起连续留白，保留页首短文、居中图表和封面', () => {
  assert.deepEqual(inspectInk(footnoteOnly(), w, h, 1), [])
  for (const y of [70, 106, 411, 421, 664]) {
    const data = footnoteOnly()
    data.fill(0, y * w + 80, y * w + 310)
    assert.deepEqual(inspectInk(data, w, h, 14), [])
  }
})

test('已记录的浮动页、下部大图、孤立页码和常规页脚不误报', () => {
  const frame: PageFrame = {
    paperWidth: 612, paperHeight: 792, left: 72, top: 72, right: 540, bottom: 720,
    column: 468, gap: 10, floats: [{ left: 96, top: 704, right: 500, bottom: 718 }],
  }
  assert.deepEqual(inspectInk(footnoteOnly(), w, h, 3, frame), [])
  const art = footnoteOnly()
  for (let y = 740; y < 820; y++) art.fill(0, y * w + 100, y * w + 500)
  assert.deepEqual(inspectInk(art, w, h, 3), [])
  const footer = Buffer.alloc(w * h, 255)
  footer.fill(0, 840 * w + 360, 840 * w + 388)
  assert.deepEqual(inspectInk(footer, w, h, 3), [])
  footer.fill(255)
  footer.fill(0, 890 * w + 94, 890 * w + 600)
  assert.deepEqual(inspectInk(footer, w, h, 3), [])
})

test('页码候选必须集中在一处页边，保留插图、正文和上下页眉页脚', () => {
  const candidates = new Set<number>()
  for (const [page, y, x] of [[9, 53, 668], [10, 53, 66], [11, 890, 364], [12, 350, 364]]) {
    const data = Buffer.alloc(w * h, 255)
    for (let i = y; i < y + 8; i++) data.fill(0, i * w + x, i * w + x + 3)
    inspectInk(data, w, h, page, undefined, candidates)
    data[500 * w + 200] = 0
    inspectInk(data, w, h, page + 20, undefined, candidates)
    data[500 * w + 200] = 255
    data[930 * w + 100] = data[30 * w + 100] = 0
    inspectInk(data, w, h, page + 40, undefined, candidates)
  }
  assert.deepEqual([...candidates], [9, 10, 11])
})

test('仅前后均有图表的单独数字页可触发提示，排除双面书籍和原 PDF', () => {
  const float = { left: 72, top: 120, right: 520, bottom: 620 }
  const frame: PageFrame = {
    paperWidth: 612, paperHeight: 792, left: 72, top: 72, right: 540, bottom: 720,
    column: 468, gap: 10, floats: [float],
  }
  const empty = { ...frame, floats: [] }
  const wrapped = { ...frame, floats: [{ ...float, wrap: true }] }
  const xml = '<flow><line><word xMin="557" yMin="43.6" xMax="562" yMax="53.6">2</word></line></flow>'
  const frames = [frame, empty, frame]
  assert.equal(isolatedPageNumber(xml, 2, frames, 'Document Class: aastex'), true)
  for (const log of ['Document Class: book', 'Document Class: scrbook', 'Document Class: memoir',
    'Document Class: ctexrep', 'File: original.pdf Graphic file (type pdf)', 'Package: pdfpages']) {
    assert.equal(isolatedPageNumber(xml, 2, frames, log), false)
  }
  for (const other of [xml + xml, xml.replace('>2<', '>3<'), xml.replace('>2<', '>正文<'), '']) {
    assert.equal(isolatedPageNumber(other, 2, frames, ''), false)
  }
  for (const others of [[empty, empty, frame], [frame, empty, wrapped], [frame, frame, frame]]) {
    assert.equal(isolatedPageNumber(xml, 2, others, ''), false)
  }
})
