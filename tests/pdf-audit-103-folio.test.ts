import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { floatLayout } from '../src/lib/latex/float-layout'
import type { PageFrame } from '../src/lib/latex/layout-log'
import { PageObstructions } from '../src/lib/latex/page-obstructions'
import { auditPdf, inspectInk } from '../src/lib/latex/pdf-audit'

const w = 612, h = 792, pt = 72.27 / 72
const frame: PageFrame = {
  paperWidth: w * pt, paperHeight: h * pt, left: 72 * pt, right: 540 * pt,
  top: 72 * pt, bottom: 675 * pt, column: 468 * pt, gap: 0, floats: [],
}
function word(x: number, y: number, right: number, bottom: number, text: string) {
  return '<word xMin="' + x + '" yMin="' + y + '" xMax="' + right + '" yMax="' + bottom + '">' + text + '</word>'
}

type Options = {
  x?: number; y?: number; height?: number; text?: string; extra?: string
  art?: (ink: Buffer) => void; embedded?: boolean
}

function sample(page: number, body: boolean, options: Options = {}) {
  const { x = 306, y = 742, height = 10, text = String(page) } = options
  const half = 2.5 * text.length
  const ink = Buffer.alloc(w * h, 255)
  const check = new PageObstructions(frame, !!options.embedded, page)
  let xml = word(x - half, y, x + half, y + height, text)
  for (let k = 1; k < height - 1; k++) {
    ink.fill(0, (y + k) * w + x - 2, (y + k) * w + x + 2)
  }
  if (body) {
    xml += word(72, 110, 312, 120, 'The measured values are normalized consistently.')
    for (let i = 110; i <= 120; i++) ink.fill(0, i * w + 72, i * w + 312)
  }
  options.art?.(ink)
  if (page % 2) check.text(xml + (options.extra ?? ''))
  inspectInk(ink, w, h, page, frame, undefined, check)
  if (!(page % 2)) check.text(xml + (options.extra ?? ''))
  return check
}

test('正文之间只有连续页码的页面，即使前后长表不属于浮动体也必须检出', () => {
  for (const [x, y] of [[306, 742], [306, 690], [306, 44], [536, 740]]) {
    const pages = [sample(1, true, { x, y }), sample(2, false, { x, y }), sample(3, true, { x, y })]
    assert.equal(pages[1].numberBetweenText(pages), true)
  }
  const pages = Array.from({ length: 11 }, (_, i) => sample(i + 1, i !== 9))
  assert.equal(pages[9].numberBetweenText(pages), true)
  assert.equal(sample(1, false).numberBetweenText(pages), false)
  assert.equal(sample(11, false).numberBetweenText(pages), false)
})

test('相同页眉下的页首编号和页尾编号均可定位，页眉下的浅色图不能忽略', () => {
  for (const y of [38, 742]) {
    const options = (pale: boolean): Options => ({
      y, extra: word(75, 35, 165, 45, 'Evaluation'),
      art: ink => {
        for (let row = 37; row <= 43; row++) ink.fill(0, row * w + 75, row * w + 165)
        if (pale) ink.fill(249, 310 * w + 125, 362 * w + 365)
      },
    })
    const pages = [sample(1, true, options(false)), sample(2, false, options(false)), sample(3, true, options(false))]
    assert.equal(pages[1].sparseWithHead(pages), 'number')
    assert.equal(pages[1].matchingNeighbors(pages), true)
    const graph = sample(2, false, options(true))
    assert.equal(graph.sparseWithHead([pages[0], graph, pages[2]]), undefined)
  }
})

test('正文中的数字、页码不连续、字号或位置有变、相邻页没有正文都不猜测', () => {
  const first = sample(1, true), next = sample(3, true)
  for (const options of [
    { y: 665 }, { y: 520 }, { y: 82 }, { y: 725 }, { x: 336 }, { height: 14 },
    { text: '3' }, { text: '(2)' }, { text: 'ii' }, { embedded: true },
    { extra: word(68, 126, 114, 136, 'A datum') },
  ]) {
    const candidate = sample(2, false, options)
    assert.equal(candidate.numberBetweenText([first, candidate, next]), false)
  }
  const page = sample(2, false)
  assert.equal(page.numberBetweenText([first, page, sample(3, false)]), false)
  assert.equal(page.numberBetweenText([sample(1, true, { text: '0' }), page, next]), false)
  assert.equal(page.numberBetweenText([sample(1, true, { x: 472 }), page, next]), false)
})

test('页码以外的可见图标、同一行的短线和淡色图片仍算正文', () => {
  for (const art of [
    (ink: Buffer) => ink.fill(20, 746 * w + 116, 746 * w + 135),
    (ink: Buffer) => ink.fill(58, 120 * w + 230, 120 * w + 275),
    (ink: Buffer) => ink.fill(249, 335 * w + 146, 374 * w + 204),
  ]) {
    const page = sample(2, false, { art })
    assert.equal(page.onlyNumber(), false)
    assert.equal(page.numberBetweenText([sample(1, true), page, sample(3, true)]), false)
  }
})

test('低位居中图块或独立公式与孤脚注有别，普通正文和靠左分隔线不能免检', () => {
  for (const [text, x, exempt] of [
    ['', 256, true], ['439', 256, true], ['f(x) = 15x + 20', 256, true],
    ['这段文字需要核对分页。', 256, false], ['', 72, false],
  ] as const) {
    const page = sample(2, false, {
      extra: text ? word(x, 608, x + 100, 620, text) : '',
      art: ink => { for (let y = 608; y <= 620; y++) ink.fill(20, y * w + x, y * w + x + 100) },
    })
    assert.equal(page.centeredObject(), exempt)
  }
})

test('只有纸面确实印有明确留白声明才能免除页底孤行提示，隐藏文字不抹掉真空页', () => {
  for (const [message, expected] of [
    ['This page has been intentionally left blank.', true],
    ['本页特意留白。', true],
    ['This page intentionally left blank in the earlier draft.', false],
    ['下一页是本页特意留白的示例。', false],
  ] as const) {
    const page = sample(2, false, {
      extra: word(170, 646, 386, 656, message),
      art: ink => { for (let y = 646; y <= 656; y++) ink.fill(4, y * w + 170, y * w + 386) },
    })
    assert.equal(page.printedBlankNotice(), expected)
  }
  const check = new PageObstructions(frame, false, 2)
  check.text(word(170, 646, 386, 656, 'This page intentionally left blank.'))
  const issues = inspectInk(Buffer.alloc(w * h, 255), w, h, 2, frame, undefined, check)
  assert.equal(check.printedBlankNotice(), false)
  assert.equal(issues[0].kind, 'blank')
})

test('真实 hjfy-pdflatex 和 Poppler 识别无浮动体的页码孤页和真空页，保留书籍分隔和声明页', {
  skip: (!resolveBin('hjfy-pdflatex') || !resolveBin('pdftotext') || !resolveBin('pdftoppm')) && '需 hjfy-pdflatex 与 Poppler',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-folio-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const tex = String.raw
  const body = 'This page contains the measured results and several independent observations. '.repeat(4)
  const source = [tex`\documentclass{article}\usepackage{graphicx}`, floatLayout, tex`\begin{document}`,
    body, tex`\clearpage\mbox{}\clearpage`, body,
    tex`\clearpage\mbox{}\vfill\centerline{This page intentionally left blank.}
\clearpage\thispagestyle{empty}\mbox{}\clearpage`, body,
    tex`\clearpage\thispagestyle{empty}\begin{center}7\end{center}\clearpage`,
    body, tex`\end{document}`].join('\n')
  await fs.writeFile(path.join(dir, 'main.tex'), source)
  const run = await runLatex('hjfy-pdflatex', dir, 'main.tex', { })
  assert.equal(run.code, 0, run.stdout.slice(-1000))
  const log = await fs.readFile(path.join(dir, 'main.log'), 'utf8')
  const pdf = path.join(dir, 'main.pdf')
  const report = await auditPdf(pdf, log)
  assert.equal(report.rendered, 8)
  assert.equal(report.status, 'review')
  assert.deepEqual(report.issues.map(i => [i.kind, i.page]), [['blank', 2], ['blank', 5]])
  const book = await auditPdf(pdf, log + '\nDocument Class: scrbook\n')
  assert.deepEqual(book.issues.map(i => [i.kind, i.page]), [['blank', 5]])
})
