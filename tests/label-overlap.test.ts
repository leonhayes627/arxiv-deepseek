import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { resolveBin } from '../src/lib/latex/compile'
import { referenceWarnings, unlinkedTargets, type PageFrame } from '../src/lib/latex/layout-log'
import { auditPdf, checkLegacyText, labelOverlap } from '../src/lib/latex/pdf-audit'

const area = { left: 108, top: 360, right: 505, bottom: 495 }
const frame: PageFrame = {
  paperWidth: 612, paperHeight: 792, left: 72, top: 72, right: 540, bottom: 720,
  column: 468, gap: 0, floats: [area],
}
const labels = ['Opus', '(high)', 'Fable', '(high)', '(high)', 'Astra', 'GPT-6', '(medium)']
const starts = [139.21, 141.30, 155.80, 158.03, 179.52, 182.64, 190.69, 197.01]
function row(texts = labels, coords = starts, y = 478.65, height = 9.24) {
  return texts.map((t, i) => '<word xMin="' + coords[i] + '" yMin="' + y + '" xMax="' +
    (coords[i] + 14) + '" yMax="' + (y + height) + '">' + t + '</word>').join('')
}

test('同一图块内横轴的多组不同英文标签严重重叠时提示', () => {
  // Geometry of one cropped axis in OpenRUA, with and without adjacent panels.
  assert.equal(labelOverlap(row(), frame), true)
  assert.equal(labelOverlap(row() + row(labels, starts.map(x => x + 130)), frame), true)
  assert.equal(labelOverlap(row(), undefined, true), true)
  assert.equal(labelOverlap(row(), { ...frame, floats: [] }, true), true)
  assert.equal(labelOverlap(row(), { ...frame, floats: [] }), false)
  assert.equal(labelOverlap(row()), false)
  // PDF coordinates need the bp -> pt conversion to fall into the box.
  const edge = { ...area, top: 479.5, bottom: 490 }
  assert.equal(labelOverlap(row(), { ...frame, floats: [edge] }), true)
  assert.equal(labelOverlap(row(), { ...frame, floats: [{ ...edge, bottom: 488 }] }), false)
})

test('排除跨图表、文字阴影、重复描边、上下标、轻微接触和离散标记', () => {
  const separate = [{ ...area, right: 176 }, { ...area, left: 178 }]
  assert.equal(labelOverlap(row(), { ...frame, floats: separate }), false)
  assert.equal(labelOverlap(row(), { ...frame, floats: [{ ...area, top: 490 }] }), false)
  assert.equal(labelOverlap(row(), { ...frame, floats: [{ ...area, left: NaN }] }), false)
  const shadows = starts.map((x, i) => i % 2 ? starts[i - 1] + .2 : x)
  for (const xml of [
    row(labels.map(() => 'eye-in-hand')),
    row(labels.map((_, i) => i % 2 ? 'Alpha' : 'Beta')),
    row(labels.map((_, i) => i % 2 ? 'Overlay' : 'OVERLAY')),
    row(labels, shadows), row(labels.slice(0, 4)), row(labels, starts.map((_, i) => 115 + i * 13)),
    row(labels, starts, 432, 2.7), row(labels, starts, 412, 18), row(labels, starts, 23),
    row(labels.map((_, i) => 'X' + i + '4')), row(labels.map((_, i) => '公式符号' + i)),
    row(labels.slice(0, 4), starts, 411) + row(labels.slice(4), starts, 411.2),
  ]) assert.equal(labelOverlap(xml, frame), false, xml)
})

test('异常密集的单页仅跳过标签提示，下一页仍能独立判断', () => {
  assert.equal(labelOverlap(row().repeat(1025), frame), false)
  assert.equal(labelOverlap(row(), frame), true)
})

// Two small vector pages to exercise Poppler and auditPdf without TeX.
function samplePdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [4 0 R 6 0 R] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  for (const overlap of [false, true]) {
    const stream = ['Apple', 'Delta', 'Mango', 'Cedar', 'Violet', 'Tulip'].map((text, i) => {
      const x = 130 + Math.floor(i / 2) * 80 + (i % 2) * (overlap ? 4 : 35)
      return 'BT /F 8 Tf ' + x + ' 310 Td (' + text + ') Tj ET'
    }).join('\n')
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F 3 0 R >> >>' +
      ' /Contents ' + (objects.length + 2) + ' 0 R >>', '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream')
  }
  let data = '%PDF-1.4\n'
  const offsets = objects.map((body, i) => {
    const start = data.length
    data += (i + 1) + ' 0 obj\n' + body + '\nendobj\n'
    return String(start).padStart(10, '0') + ' 00000 n \n'
  })
  const n = objects.length + 1
  return data + 'xref\n0 ' + n + '\n0000000000 65535 f \n' + offsets.join('') +
    'trailer\n<< /Size ' + n + ' /Root 1 0 R >>\nstartxref\n' + data.length + '\n%%EOF\n'
}

test('真实 PDF 只记录重叠页码，正常时无字段，提示不改变排版状态或问题数', {
  skip: (!resolveBin('pdftotext') || !resolveBin('pdftoppm')) && '未安装 Poppler',
}, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'az-axis-'))
  t.after(() => fs.rm(temp, { recursive: true, force: true }))
  const file = path.join(temp, 'sample.pdf')
  await fs.writeFile(file, samplePdf(), 'ascii')
  const sp = (v: number) => v * 65536
  const page = 'AZP:0:' + [612, 792, 72, 72].map(sp).join(':') +
    '\nAZM:' + [468, 648, 468, 0].map(sp).join(':') + '\n'
  const floated = page + 'AZB:F:1:' + [390, 130, 0, 108, 282].map(sp).join(':') + '\n'
  const result = await auditPdf(file, floated.repeat(2))
  assert.equal(result.status, 'pass')
  assert.equal(result.issueCount, 0)
  assert.deepEqual(result.issues, [])
  assert.deepEqual(result.labelOverlapPages, [2])
  const plain = await auditPdf(file, floated + page)
  assert.equal('labelOverlapPages' in plain, false)
  const original = await auditPdf(file, page.repeat(2) + 'File: original.pdf Graphic file (type pdf)')
  assert.deepEqual(original.labelOverlapPages, [2])
  assert.equal(original.status, 'pass')

  const old = { ...result, textPages: undefined, labelOverlapPages: undefined }
  const shared = checkLegacyText(file, 'revision-1', old)
  assert.equal(checkLegacyText(file, 'revision-1', old), shared)
  const updated = await shared
  assert.equal(updated.textPages, 2)
  assert.deepEqual(updated.labelOverlapPages, [2])
  assert.equal(old.textPages, undefined)
  assert.equal(old.labelOverlapPages, undefined)
  const revised = await checkLegacyText(file, 'revision-2', { ...old, figurePages: [1] })
  assert.equal(revised.labelOverlapPages, undefined)
  const partial = await checkLegacyText(file, 'revision-3', { ...old, status: 'partial', incomplete: '旧版检查未完成' })
  assert.equal(partial.status, 'partial')
  assert.equal(partial.incomplete, '旧版检查未完成')
  assert.equal(await checkLegacyText(file, 'revision-4', updated), updated)
})

test('仅目标缺失且确实印出全部链接文字时单独提示，问号和普通未解析引用仍要复核', {
  skip: (!resolveBin('pdftotext') || !resolveBin('pdftoppm')) && '未安装 Poppler',
}, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'az-ref-'))
  t.after(() => fs.rm(temp, { recursive: true, force: true }))
  const file = path.join(temp, 'links.pdf')
  await fs.writeFile(file, samplePdf(), 'ascii')
  const page = 'AZP:0:' + [612, 792, 72, 72].map(v => v * 65536).join(':') +
    '\nAZM:' + [468, 648, 468, 0].map(v => v * 65536).join(':') + '\n'
  const link = "LaTeX Warning: Hyper reference \`Apple' on page 1 undefined on input line 28.\n"
  const log = page.repeat(2) + link + link + link.replace('Apple', 'Delta') + 'LaTeX Warning: There were undefined references.\n'
  assert.deepEqual(unlinkedTargets(log), ['Apple', 'Delta'])
  assert.ok(referenceWarnings(log)[0].includes('Apple、Delta'))
  assert.equal((await auditPdf(file, log)).status, 'pass')
  for (const warning of ["LaTeX Warning: Reference \`A' on page 2 undefined on input line 1.",
    "Package natbib Warning: Citation \`A' on page 1 undefined", 'There were undefined citations.',
    "LaTeX Warning: Hyper reference \`a-truncated-key"]) {
    assert.deepEqual(unlinkedTargets(log + warning), [])
    assert.ok((await auditPdf(file, log + warning)).issues.some(i => i.kind === 'reference'))
  }
  assert.equal((await auditPdf(file, log.replace('Delta', 'Missing'))).status, 'review')
  await fs.writeFile(file, samplePdf().replace('Cedar', '???  '), 'ascii')
  assert.equal((await auditPdf(file, log)).status, 'review')
})
