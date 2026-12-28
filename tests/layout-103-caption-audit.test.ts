import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { CaptionCheck } from '../src/lib/latex/caption-check'
import { resolveBin } from '../src/lib/latex/compile'
import type { PageFrame } from '../src/lib/latex/layout-log'
import { auditPdf } from '../src/lib/latex/pdf-audit'

const width = 612, height = 792, pt = 72.27 / 72
const frame: PageFrame = {
  paperWidth: width * pt, paperHeight: height * pt,
  left: 72 * pt, top: 72 * pt, right: 540 * pt, bottom: 720 * pt, column: 225 * pt, gap: 18 * pt,
  floats: [{ left: 72 * pt, top: 72 * pt, right: 297 * pt, bottom: 210 * pt }],
}

function block(left = 195, first = 100, title = '图2：', count = 5) {
  const lines = Array.from({ length: count }, (_, i) => {
    const top = first + i * 12
    return '<line xMin="' + left + '" yMin="' + top + '" xMax="294" yMax="' + (top + 10) + '">' +
      '<word>' + (i ? '' : title) + '不同实验条件下的平均误差</word></line>'
  })
  return '<block>' + lines.join('\n') + '</block>'
}

function fill(right: number, bottom: number, tone = 185) {
  const pixels = Buffer.alloc(width * height, 255)
  for (let y = 76; y < bottom; y++) pixels.fill(tone, y * width + 74, y * width + right)
  return pixels
}

function check(data: Buffer, xml: string, source = frame) {
  const a = new CaptionCheck(source), b = new CaptionCheck(source)
  a.text(xml)
  b.raster(data, width, height)
  assert.equal(a.collision || b.collision, false)
  a.raster(data, width, height)
  b.text(xml)
  assert.equal(a.collision, b.collision)
  return a.collision
}

test('实色图块切入多行并排图注或横穿图注首行，文字与栅格先后到达均可提示', () => {
  assert.ok(check(fill(230, 165), block()))
  assert.ok(check(fill(294, 147), block(75, 140)))
  assert.equal(check(fill(230, 165), block(195, 100, '图2：', 2)), false)
  assert.equal(check(fill(205, 165), block()), false)
  assert.equal(check(fill(294, 137), block(75, 140)), false)
  assert.equal(check(fill(190, 165), block()), false)
})

test('图内图例、暗底反白、浅背景、摄影纹理、整块底色与环绕文字不被判作遮挡', () => {
  const texture = fill(230, 165)
  for (let i = 0; i < texture.length; i++) if (texture[i] !== 255) texture[i] = 75 + (i * 53) % 137
  for (const pixels of [texture, fill(230, 165, 30), fill(230, 165, 235), fill(296, 180)]) {
    assert.equal(check(pixels, block()), false)
  }
  assert.equal(check(fill(296, 180), block(75, 100)), false)
  assert.equal(check(fill(230, 165), block(195, 100, '图像亮度')), false)
  assert.equal(check(fill(230, 165), block(195, 100, '图例')), false)
  assert.equal(check(fill(230, 165), block(), { ...frame, floats: [{ ...frame.floats[0], wrap: true }] }), false)
  assert.equal(check(fill(230, 165), block(), { ...frame, paperHeight: frame.paperHeight / 2 }), false)
  assert.equal(check(fill(230, 165), block() + ' '.repeat(1_000_001)), false)
})

test('相邻图的白底遮住两行图注时，能区分只剩左端文字和正常留白', () => {
  const above = frame.floats[0]
  const stacked = { ...frame, floats: [above, { ...above, top: 222 * pt, bottom: 420 * pt }] }
  const pixels = Buffer.alloc(width * height, 255)
  const xml = block(75, 201, '图3：', 2)
  assert.equal(check(pixels, xml, stacked), false)
  for (const start of [201, 213]) {
    for (let y = start + 2; y < start + 8; y++) pixels.fill(48, y * width + 76, y * width + 89)
  }
  assert.equal(check(pixels, xml, stacked), true)
  assert.equal(check(pixels, xml, frame), false)
  assert.equal(check(pixels, block(75, 201, '图表'), stacked), false)
  assert.equal(check(pixels, block(75, 201, '图3：', 1), stacked), false)
  assert.equal(check(pixels, xml, { ...stacked, floats: [above, { ...stacked.floats[1], wrap: true }] }), false)
  pixels.fill(32, 217 * width + 121, 217 * width + 142)
  assert.equal(check(pixels, xml, stacked), false)
})

// A tiny PDF with searchable Chinese labels via ToUnicode, no system fonts.
// The same rectangle is visibly clipped on page one and extends into the
// adjacent caption on page two. Its uncropped PDF coordinates are identical.
function clippedPair(whiteOverlay = false) {
  const stream = (s: string) => '<< /Length ' + s.length + ' >>\nstream\n' + s + '\nendstream'
  const map = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n' +
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n' +
    '/CMapName /Chart def /CMapType 2 def\n1 begincodespacerange\n<00> <ff>\nendcodespacerange\n' +
    '4 beginbfchar\n<41> <56FE>\n<31> <0031>\n<3A> <003A>\n<42> <6D4B>\nendbfchar\n' +
    'endcmap CMapName currentdict /CMap defineresource pop end end'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [5 0 R 7 0 R] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 4 0 R >>',
    stream(map),
  ]
  for (const clipped of [true, false]) {
    const image = 'q ' + (clipped ? '74 625 110 88 re W n ' : '') + '.68 g 74 625 158 88 re f Q\n'
    const white = 'q 1 g ' + (clipped ? '310' : '96') + ' 561 215 35 re f Q\n'
    const hidden = 'BT /F 10 Tf 75 584 Td (A1:' + 'B'.repeat(29) + ') Tj ET\n' +
      'BT /F 10 Tf 75 572 Td (' + 'B'.repeat(30) + ') Tj ET\n'
    const text = Array.from({ length: 5 }, (_, i) => 'BT /F 10 Tf 195 ' + (685 - i * 12) +
      ' Td (' + (i ? 'BBBBBBBBBBBBBB' : 'A1:BBBBBBBBBBB') + ') Tj ET').join('\n')
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F 3 0 R >> >>' +
      ' /Contents ' + (objects.length + 2) + ' 0 R >>', stream(whiteOverlay ? hidden + white : image + text))
  }
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((s, i) => {
    const start = pdf.length
    pdf += (i + 1) + ' 0 obj\n' + s + '\nendobj\n'
    return String(start).padStart(10, '0') + ' 00000 n \n'
  })
  const n = objects.length + 1
  return pdf + 'xref\n0 ' + n + '\n0000000000 65535 f \n' + offsets.join('') +
    'trailer\n<< /Size ' + n + ' /Root 1 0 R >>\nstartxref\n' + pdf.length + '\n%%EOF\n'
}

test('真实 Poppler 仅提示未裁切且实绘穿入图注的那一页，保留原页和无浮动框页面', {
  skip: (!resolveBin('pdftotext') || !resolveBin('pdftoppm')) && '需要 Poppler',
}, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'az-caption-'))
  t.after(() => fs.rm(temp, { recursive: true, force: true }))
  const pdf = path.join(temp, 'clip.pdf')
  await fs.writeFile(pdf, clippedPair(), 'ascii')
  const sp = (v: number[]) => v.map(x => Math.round(x * pt * 65536)).join(':')
  const page = 'AZP:0:' + sp([612, 792, 72, 72]) + '\nAZM:' + sp([468, 648, 225, 18]) + '\n'
  const marked = page + 'AZB:F:1:' + sp([225, 138, 0, 72, 582]) + '\n'
  const report = await auditPdf(pdf, marked.repeat(2))
  assert.equal(report.status, 'review')
  assert.deepEqual(report.issues.map(issue => [issue.page, issue.kind]), [[2, 'collision']])
  assert.match(report.issues[0].message, /图注/)
  assert.equal((await auditPdf(pdf, marked + page)).status, 'pass')
  assert.equal((await auditPdf(pdf, marked.repeat(2) + 'File: original.pdf\n')).status, 'pass')
  // Both pages have identical text boxes. Only the second actually loses ink.
  await fs.writeFile(pdf, clippedPair(true), 'ascii')
  const stacked = marked + 'AZB:F:2:' + sp([225, 138, 0, 72, 432]) + '\n'
  const covered = await auditPdf(pdf, stacked.repeat(2))
  assert.deepEqual(covered.issues.filter(issue => issue.kind === 'collision').map(issue => issue.page), [2])
})
