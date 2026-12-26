import assert from 'node:assert/strict'
import { test } from 'node:test'
import { injectChinese } from '../src/lib/latex/preamble'
import { applyLayoutPlan, measureColumns, responsiveLayout } from '../src/lib/latex/responsive'
import { measureDisplays } from '../src/lib/latex/math-layout'
import { layoutSource } from '../src/lib/latex/layout-source'
import { inspectLog, referenceWarnings } from '../src/lib/latex/layout-log'
import { inspectInk, PageStream } from '../src/lib/latex/pdf-audit'

test('期刊类交给真实编译器判断，不因类名直接丢掉 PDF', () => {
  for (const name of ['revtex4-2', 'mnras', 'emulateapj', 'aastex701', 'IEEEtran', 'acmart']) {
    const r = injectChinese('\\documentclass{' + name + '}\\begin{document}中文正文。\\end{document}')
    assert.ok(r.injected)
    assert.ok(r.tex.includes('{' + name + '}'))
    assert.ok(r.tex.includes('AZB:'))
  }
  const ctex = injectChinese('\\documentclass{ctexart}\\begin{document}已有中文。\\end{document}')
  assert.doesNotMatch(ctex.tex, /\\usepackage.*\{ctex\}/)
})

test('只消除同一行已占满的子图之间的隐含空格，保留段落与显式间距', () => {
  const panel = String.raw`\begin{minipage}[t]{0.5\textwidth}图\end{minipage}`
  const src = panel + '\n' + panel
  assert.equal(layoutSource(src), panel + '\\ignorespaces\n' + panel)
  assert.equal(layoutSource(layoutSource(src)), layoutSource(src))
  for (const gap of ['\n\n', '% spacer\n', '\\hfill', ' \\\\ ']) {
    const pair = panel + gap + panel
    assert.equal(layoutSource(pair), pair)
  }
  const narrower = src.replaceAll('0.5', '.44')
  assert.equal(layoutSource(narrower), narrower)
})

test('居中框内的图片按框和栏宽共同约束，保留叠图、纯文本和示例', () => {
  const graphic = String.raw`\includegraphics*[trim=1 2 3 4,clip,width=1.3\textwidth]{x.pdf}`
  for (const cmd of ['\\centerline', '\\mbox', '\\makebox', '\\makebox[.5\\linewidth][r]', '\\makebox[64mm]']) {
    const src = cmd + '{%\n  ' + graphic + '}'
    const out = layoutSource(src)
    assert.equal(out, src.replace(/^\\\w+/, cmd === '\\centerline' ? '\\ArxivZhGraphicLine' : '\\ArxivZhGraphicBox'))
    assert.equal(layoutSource(out), out)
  }
  for (const cmd of ['\\makebox[0pt][r]', '\\makebox[.0\\textwidth]', '\\makebox(2,3)', '\\makebox[\\width]', '% \\centerline']) {
    const src = cmd + '{' + graphic + '}'
    assert.equal(layoutSource(src), src)
  }
  const plain = '\\centerline{Title}\n\\begin{verbatim}\n\\centerline{' + graphic + '}\n\\end{verbatim}'
  assert.equal(layoutSource(plain), plain)
})

test('窄框、长表格和侧边标题预留空间，跳过字面代码、注释及普通数学表达式', () => {
  const graphic = String.raw`\floatbox[{\capbeside\thisfloatsetup{capbesidewidth=0.3\textwidth}}]{figure}[\FBwidth]{\caption{Test.}}{\includegraphics[width=0.7\textwidth]{src/a.pdf}}`
  const arrow = String.raw`\begin{arrowbox}\centering $\longrightarrow$\end{arrowbox}`
  const long = String.raw`\begin{longtable}{p{.35\linewidth}|p{.6\linewidth}}A & B\end{longtable}`
  const changed = layoutSource([graphic, arrow, long].join('\n'))
  assert.match(changed, /\\dimexpr0\.700000\\textwidth-\\columnsep\\relax/)
  assert.match(changed, /\\ArxivZhFitInline\{symbol\}/)
  assert.match(changed, /\\ArxivZhLongTable\{0.950000\}\{4\}/)
  assert.equal(layoutSource(changed), changed)
  const literal = ['% ' + graphic, '\\begin{verbatim}', long, arrow, '\\end{verbatim}',
    '\\verb|' + arrow + '|', '$a\\longrightarrow b$', graphic.replace('0.7', '0.53')].join('\n')
  assert.equal(layoutSource(literal), literal)
})

test('实测列宽按表格独立汇总，异常日志不能写入 TeX 指令或无限增宽', () => {
  const width = 20 * 65536
  const key = '4:' + width
  const warning = (n: number) => 'Overfull \\hbox (' + n + 'pt too wide) in paragraph at lines 10--15'
  const log = ['AZCELL:' + key, warning(2), warning(3.5), 'AZEND', warning(12),
    'AZCELL:5:' + width, warning(37), 'AZEND', 'AZCELL:6:\\input{bad}', warning(1), 'AZEND'].join('\r\n')
  const plan = measureColumns(log)
  assert.deepEqual([...plan], [[key, Math.ceil(3.66 * 65536)]])
  const hostile = new Map([['x\\input{bad}', 2], ['3:400000', Infinity], ...plan] as [string, number][])
  const output = applyLayoutPlan(responsiveLayout, hostile)
  assert.match(output, /\\csname azw:4:1310720\\endcsname/)
  assert.doesNotMatch(output, /bad|Infinity/)
  assert.equal(applyLayoutPlan(output, new Map()), responsiveLayout)
  assert.equal(output.split('\n').length, responsiveLayout.split('\n').length)
  assert.equal(applyLayoutPlan('original', plan), 'original')
})

test('独立公式按实际位置选择，普通文字和正常公式不缩放', () => {
  const line = 'Overfull \\hbox (16.4pt too wide) detected at line 88'
  const which = measureDisplays(['AZEQ:1', 'AZEQEND', line, 'AZEQ:2', line, 'AZEQEND',
    'AZEQ:3', 'Overfull \\hbox (46pt too wide) in paragraph at lines 1--4', 'AZEQEND'].join('\n'))
  assert.deepEqual([...which], [2])
  const fitted = applyLayoutPlan(responsiveLayout, new Map(), which, true)
  assert.match(fitted, /\\csname azm:2\\endcsname/)
  assert.doesNotMatch(fitted, /azm:1/)
  assert.match(fitted, /\\let\\az@flowwrap/)
})

const sp = (n: number) => n * 65536
const frame = ['AZP:0:' + [600, 800, 60, 60].map(sp).join(':'), 'AZM:' + [480, 680, 230, 20].map(sp).join(':')]
const box = (x: number, y: number, kind = 'F', w = 230) =>
  'AZB:' + kind + ':3:' + [w, 100, 0, x, 800 - y - 100].map(sp).join(':')

test('图表位置按物理页码检查，跨栏通图不误报，识别相撞、跨栏和出纸边', () => {
  const clean = [...frame, box(60, 60), box(310, 60), box(60, 200, 'F', 480)]
  const report = inspectLog(clean.join('\r\n'))
  assert.deepEqual(report.issues, [])
  assert.equal(report.boxes, 3)
  assert.equal(report.malformed, false)
  const suspicious = inspectLog([...clean, ...frame, box(60, 60), box(65, 142, 'W'), box(453, 690)].join('\n'))
  assert.deepEqual(suspicious.issues.map(i => i.kind), ['overflow', 'collision', 'edge'])
  assert.ok(suspicious.issues.every(i => i.page === 2))
  assert.equal(suspicious.wrapRisk, true)
  assert.equal(inspectLog('AZP:1:0:0:0:0').malformed, true)
  assert.equal(inspectLog('AZP:1:2:foo:bar').malformed, true)
  assert.equal(inspectLog('AZTINY:math:39').issues[0]?.line, 39)
})

test('同一标签产生的子图和 cleveref 警告仅提示一次', () => {
  const log = ['fig:abc', 'fig:abc@cref', 'sub@fig:abc'].map(k => "LaTeX Warning: Label '" + k + "' multiply defined.").join('\n')
  assert.deepEqual(referenceWarnings(log).length, 1)
  assert.match(referenceWarnings(log)[0], /1 个.*fig:abc/)
})

test('流式读取跨块的多页灰度图，识别空白页、贴边和截断，不信任异常尺寸', () => {
  const w = 120, h = 135
  const header = Buffer.from('P5\n120 135\n255\n')
  const pp = (start: number) => {
    const data = Buffer.alloc(w * h, 255)
    if (start >= 0) data.fill(0, start, start + 22)
    return Buffer.concat([header, data])
  }
  const bytes = Buffer.concat([pp(-1), pp(5), pp(50 * w + 34)])
  const issues: string[] = []
  const stream = new PageStream((data, width, height, page) => {
    issues.push(...inspectInk(data, width, height, page).map(i => i.kind + i.page))
  })
  for (let offset = 0; offset < bytes.length; offset += 7) stream.feed(bytes.subarray(offset, offset + 7))
  assert.equal(stream.pages, 3)
  assert.equal(stream.complete(), true)
  assert.deepEqual(issues, ['blank1', 'edge2'])
  stream.feed(header)
  assert.equal(stream.complete(), false)
  assert.throws(() => new PageStream(() => {}).feed(Buffer.from('P5\n9999 9999\n255\n')))
})
