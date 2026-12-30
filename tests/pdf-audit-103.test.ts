import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { floatLayout } from '../src/lib/latex/float-layout'
import { FootnoteCheck } from '../src/lib/latex/footnote-check'
import type { PageFrame } from '../src/lib/latex/layout-log'
import { PageObstructions } from '../src/lib/latex/page-obstructions'
import { auditPdf, inspectInk } from '../src/lib/latex/pdf-audit'

const w = 612, h = 792, pt = 72.27 / 72
const blank = () => Buffer.alloc(w * h, 255)
function fill(data: Buffer, left: number, top: number, right: number, bottom: number) {
  for (let i = top; i < bottom; i++) data.fill(60, i * w + left, i * w + right)
}
function box(left: number, top: number, right: number, bottom: number) {
  return { left: left * pt, top: top * pt, right: right * pt, bottom: bottom * pt }
}
function frame(dual = false, floats: PageFrame['floats'] = []): PageFrame {
  return { ...box(72, 72, 540, 720), paperWidth: w * pt, paperHeight: h * pt,
    column: (dual ? 228 : 468) * pt, gap: 12 * pt, floats }
}
function node(tag: string, left: number, top: number, right: number, bottom: number, content: string) {
  return '<' + tag + ' xMin="' + left + '" yMin="' + top + '" xMax="' + right + '" yMax="' + bottom +
    '">' + content + '</' + tag + '>'
}
const word = (left: number, top: number, right: number, bottom: number, text: string) =>
  node('word', left, top, right, bottom, text)
const paragraph = (x: number, top = 85, bottom = 280) => node('block', x, top, x + 195, bottom,
  [130, 144, 158, 172].map(y => node('line', x, y, x + 195, y + 10,
    word(x, y, x + 195, y + 10, '本段正文显示实验数据和测量结果。'))).join(''))

test('双栏图遮挡正文需同时有可见墨迹、图表位置和连续多行正文', () => {
  const left = box(72, 106, 300, 225), right = box(312, 106, 540, 225), full = box(72, 106, 540, 225)
  const ink = blank()
  fill(ink, 170, 110, 420, 207)
  fill(ink, 302, 110, 305, 207)
  function check(floats: PageFrame['floats'], data: Buffer, xml: string, embedded = false) {
    const page = new PageObstructions(frame(true, floats), embedded, 1)
    page.text(xml)
    page.raster(data, w, h)
    return page.collision()
  }
  for (const [f, x] of [[left, 312], [right, 72], [full, 312]] as const) {
    assert.ok(check([f], ink, paragraph(x)))
    assert.equal(check([f], ink, paragraph(x), true), false)
    assert.equal(check([f], blank(), paragraph(x)), false)
    assert.equal(check([f], ink, ''), false)
    assert.equal(check([{ ...f, wrap: true }], ink, paragraph(x)), false)
  }
  const separate = Buffer.from(ink)
  for (let y = 106; y < 225; y++) separate.fill(255, y * w + 300, y * w + 312)
  fill(separate, 72, 152, 540, 153)
  assert.equal(check([left], separate, paragraph(312)), false)
  assert.equal(check([full], ink, paragraph(312, 120, 193)), false)
  assert.equal(check([], ink, paragraph(312)), false)
})

test('识别多行长表越出右边界，放过居中宽图、单条分隔线、色块和无文字的插图', () => {
  const rows = [170, 194, 218, 242]
  const run = (left: number, right: number, count = 4, body = true, thick = false) => {
    const check = new PageObstructions(frame(), false, 1)
    const ink = blank()
    for (const y of rows.slice(0, count)) fill(ink, left, y, right, y + (thick ? 7 : 1))
    check.raster(ink, w, h)
    if (body) check.text(rows.slice(1).map((y, i) => word(82, y - 17, 105, y - 7, 'R' + i)).join(''))
    return check.wideRules()
  }
  assert.ok(run(72, 569))
  assert.equal(run(72, 540), false)
  assert.equal(run(43, 569), false)
  assert.equal(run(72, 569, 1), false)
  assert.equal(run(72, 569, 4, false), false)
  assert.equal(run(72, 569, 4, true, true), false)
})

test('公式编号必须在页边可见且偏离同页前后连续编号，排除原图和隐藏文字', () => {
  const run = (n: number, ink: number, offset: number, figure = false) => {
    const f = frame(false, figure ? [box(72, 190, 540, 250)] : [])
    const check = new PageObstructions(f, false, 7)
    check.text([19, 20, n, 22].map((id, i) => {
      const x = 540 + (i === 2 ? offset : 0)
      return word(x - 18, 120 + 44 * i, x, 130 + 44 * i, '(' + id + ')')
    }).join(''))
    const data = blank()
    if (ink) fill(data, 550, 208, 563, 208 + ink)
    check.raster(data, w, h)
    return check.shiftedTag()
  }
  assert.ok(run(21, 9, 26))
  assert.equal(run(21, 0, 26), false)
  assert.equal(run(21, 1, 26), false)
  assert.equal(run(21, 9, 26, true), false)
  assert.equal(run(21, 9, 3), false)
  assert.equal(run(91, 9, 26), false)
})

test('跨页连续编号和两行一起偏出的公式可定位，前后缺号或版心变化不作猜测', () => {
  function make(page: number, numbers: number[], wide: number[] = [], offset = 0) {
    const f = frame()
    f.left += offset
    f.column -= offset
    const check = new PageObstructions(f, false, page)
    const data = blank()
    check.text(numbers.map((id, i) => {
      const y = 160 + 30 * i
      const right = wide.includes(id) ? 566 : 540
      if (wide.includes(id)) fill(data, 552, y, right, y + 10)
      return word(right - 19, y, right, y + 10, '(' + id + ')')
    }).join(''))
    check.raster(data, w, h)
    return check
  }
  const before = make(1, [35, 36])
  const next = make(2, [37, 38], [37])
  assert.equal(next.shiftedTag([before, next]), true)
  assert.equal(next.shiftedTag([make(1, [34, 35]), next]), false)
  assert.equal(next.shiftedTag([make(1, [35, 36], [], 15), next]), false)
  const pair = make(2, [37, 38, 39, 40], [38, 39])
  assert.ok(pair.shiftedTag([before, pair]))
  const allWide = make(2, [37, 38], [37, 38])
  assert.equal(allWide.shiftedTag([before, allWide, make(3, [39, 40])]), false)
})

test('只有完全吻合的 arXiv 竖印可免除左页边提示，真实裁切或其他文字仍提醒', () => {
  const run = (title: string, extra = 0) => {
    const f = frame()
    const check = new PageObstructions(f, false, 1)
    const data = blank()
    fill(data, 4, 450, 16, 575)
    fill(data, 4, 407, 16, 433)
    fill(data, 72, 78, 250, 90)
    if (extra === 1) fill(data, 4, 626, 15, 639)
    if (extra === 2) fill(data, 0, 480, 12, 492)
    if (extra === 3) fill(data, 4, 480, 85, 492)
    const [issue] = inspectInk(data, w, h, 1, f, undefined, check)
    assert.equal(issue.kind, 'edge')
    check.text(word(3, 448, 17, 578, title) + word(3, 403, 17, 439, '[cs.AI]'))
    return check.stampOnly() === issue
  }
  const stamp = 'arXiv:2401.12345v1'
  assert.ok(run(stamp))
  assert.equal(run('Vertical title'), false)
  for (const extra of [1, 2, 3]) assert.equal(run(stamp, extra), false)
})

test('重复页眉不能掩盖页底孤立脚注，单独的页眉或普通短文不算脚注', () => {
  const f = frame()
  const data = blank()
  fill(data, 80, 45, 168, 53)
  fill(data, 72, 672, 207, 673)
  fill(data, 75, 680, 206, 688)
  const xml = word(82, 44, 169, 54, 'Diagnostics') + word(76, 679, 208, 687, '小字的脚注内容')
  const pages = [1, 2, 3].map(n => new PageObstructions(f, false, n))
  for (const check of pages) check.text(xml)
  const middle = pages[1]
  assert.deepEqual(inspectInk(data, w, h, 2, f, undefined, middle), [])
  assert.equal(middle.sparseWithHead(pages), 'footnote')
  assert.equal(middle.sparseWithHead(pages.slice(0, 2)), undefined)
  const check = new FootnoteCheck(f)
  check.text(xml)
  check.raster(data, w, h)
  assert.ok(check.bottomNote())
  const plain = new FootnoteCheck(f)
  plain.text(xml)
  plain.raster(blank(), w, h)
  assert.equal(plain.bottomNote(), false)
})

test('hjfy-pdflatex 和 Poppler 联检只标出两张图之间仅有重复页眉和页码的一页', {
  skip: (!resolveBin('hjfy-pdflatex') || !resolveBin('pdftotext') || !resolveBin('pdftoppm')) && '需 hjfy-pdflatex 与 Poppler',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-pdf-audit-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const source = [String.raw`\documentclass{article}
\usepackage{graphicx}
\pagestyle{myheadings}
\markboth{Experimental results}{Experimental results}`, floatLayout, String.raw`\begin{document}
\begin{figure}[t]\centering\rule{.6\linewidth}{42pt}\caption{First.}\end{figure}\clearpage
\mbox{}\clearpage
\begin{figure}[t]\centering\rule{.6\linewidth}{42pt}\caption{Second.}\end{figure}\clearpage
\mbox{}\clearpage
This last page intentionally contains a single line.
\end{document}`].join('\n')
  await fs.writeFile(path.join(dir, 'main.tex'), source)
  const run = await runLatex('hjfy-pdflatex', dir, 'main.tex', { })
  assert.equal(run.code, 0, run.stdout.slice(-1200))
  const log = await fs.readFile(path.join(dir, 'main.log'), 'utf8')
  const file = path.join(dir, 'main.pdf')
  const report = await auditPdf(file, log)
  assert.equal(report.status, 'review')
  assert.equal(report.rendered, 5)
  assert.deepEqual(report.issues.map(i => [i.page, i.kind]), [[2, 'blank']])
  assert.equal((await auditPdf(file, log + '\nDocument Class: book\n')).status, 'pass')
})
