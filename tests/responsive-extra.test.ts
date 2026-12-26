import assert from 'node:assert/strict'
import { test } from 'node:test'
import { layoutSource } from '../src/lib/latex/layout-source'
import { applyLayoutPlan, measureColumns, responsiveLayout } from '../src/lib/latex/responsive'

const warning = (value: number, context = 'in alignment') =>
  'Overfull \\hbox (' + value + 'pt too wide) ' + context + ' at lines 11--20'

test('同文档中的固定宽度表只调整实际越界的那一张，并保留窄列的独立修复', () => {
  const log = [
    warning(20),
    'AZSTAR:1', warning(0.42), 'AZSTAREND',
    'AZSTAR:2', 'AZCELL:3:1572864', warning(13.78, 'in paragraph'), 'AZEND', warning(11.5), 'AZSTAREND',
    'AZSTAR:3', warning(12, 'in paragraph'), 'AZSTAREND',
    'AZSTAR:4', 'AZSTAR:5', warning(10), 'AZSTAREND', 'AZSTAREND', warning(22),
  ].join('\r\n')
  const plan = measureColumns(log)
  assert.deepEqual([...plan], [['3:1572864', Math.ceil((13.78 + .16) * 65536)], ['star:2', 1], ['star:5', 1]])
  assert.deepEqual(measureColumns('AZSTAR:1\nAZSTAREND', plan), plan)

  const patched = applyLayoutPlan(responsiveLayout, plan)
  assert.match(patched, /\\csname aznatural:2\\endcsname/)
  assert.match(patched, /\\csname aznatural:5\\endcsname/)
  assert.doesNotMatch(patched, /\\csname aznatural:(?:1|3|4)\\endcsname/)
  assert.equal(patched.split('\n').length, responsiveLayout.split('\n').length)
  assert.equal(applyLayoutPlan(patched, plan), patched)
  assert.equal(applyLayoutPlan(patched, new Map()), responsiveLayout)
})

test('固定宽度表的诊断拒绝异常编号、伪造文本和过量修复', () => {
  const ids = ['0', '0001', '-9', '10000', '2\\input{bad}', '3:4']
  for (const id of ids) {
    const log = ['AZSTAR:' + id, warning(3), 'AZSTAREND'].join('\n')
    assert.equal(measureColumns(log).size, 0)
    assert.equal(applyLayoutPlan(responsiveLayout, new Map([['star:' + id, 1]])), responsiveLayout)
  }
  assert.equal(applyLayoutPlan(responsiveLayout, new Map([['star:2', 20]])), responsiveLayout)
  const many = Array.from({ length: 300 }, (_, i) =>
    ['AZSTAR:' + (i + 1), warning(5), 'AZSTAREND'].join('\n'))
  assert.equal(measureColumns(many.join('\n')).size, 256)
})

const tex = String.raw

test('单张图的偏移按实际宽度限幅，保留原图、一行词法位置和主动裁切', () => {
  const single = tex`\begin{figure*}[!t]
\begin{center}
\hspace*{-0.2in}
\includegraphics*[trim=1bp 0pt 2bp 0pt,clip,width=1.2\linewidth]{plot.pdf}
\hspace{-2mm}
\end{center}
\caption{Comparison}
\end{figure*}`
  const fixed = layoutSource(single)
  assert.ok(fixed.includes(tex`\ArxivZhShifted{-0.2in}{-2mm}`))
  assert.ok(fixed.includes(tex`\includegraphics*[trim=1bp 0pt 2bp 0pt,clip,width=1.2\linewidth]{plot.pdf}`))
  assert.equal(fixed.split('\n').length, single.split('\n').length)
  assert.equal(layoutSource(fixed), fixed)
  for (const literal of [
    tex`\begin{verbatim}` + '\n' + single + '\n' + tex`\end{verbatim}`,
    single.replace('plot.pdf', '#1'),
    single.replace(tex`\end{center}`, tex`\resizebox{.5\linewidth}{!}{overlay}\end{center}`),
    single.replace(tex`\end{center}`, tex`\includegraphics{second.png}\end{center}`),
    single.split('\n').map(line => '% ' + line).join('\n'),
  ]) assert.equal(layoutSource(literal), literal)
})

test('仅填满当前行的纯图片组忽略源文件换行，保留分段和主动间距', () => {
  const source = tex`\begin{figure}[ht]\centering
\includegraphics[width=0.5\linewidth]{left.pdf}
\includegraphics[width=.5\linewidth]{right.pdf}
\caption{Panels}\end{figure}`
  const fixed = layoutSource(source)
  assert.equal(fixed, source.replace('{left.pdf}', '{left.pdf}\\ignorespaces'))
  assert.equal(layoutSource(fixed), fixed)
  const tied = source.replace('{left.pdf}', '{left.pdf}%')
  assert.equal(layoutSource(tied.replaceAll('\\linewidth', '\\textwidth')), tied)
  for (const keep of [
    source.replace('0.5', '.3'),
    source.replace('0.5', '.6'),
    source.replaceAll('\\linewidth', '\\textwidth'),
    source.replaceAll('\\linewidth', '\\textwidth').replaceAll(/0?\.5/g, '.48').replace('\\centering', '\\begin{center}'),
    source.replaceAll('\\linewidth', '\\textwidth').replaceAll('{figure}', '{figure*}'),
    source.replace('\n\\includegraphics[width=.5', '\n\n\\includegraphics[width=.5'),
    source.replace('{left.pdf}', '{left.pdf}\\hfill'),
    source.replace('{left.pdf}', '{left.pdf}% comment'),
    source.replace('{left.pdf}', '{left.pdf}\\\\'),
  ]) assert.equal(layoutSource(keep), keep)
})

test('用所在栏宽度排版成组子图，保留通栏子图和明确分段', () => {
  const panel = '\\begin{subfigure}[t]{.48\\textwidth}\\includegraphics[width=\\linewidth]{panel}\\end{subfigure}'
  const group = (gap: string, name = 'figure') =>
    '\\begin{' + name + '}\\centering\n' + panel + gap + panel + '\\caption{Pair}\\end{' + name + '}'
  for (const gap of ['\\hfill', '%\n']) {
    const result = layoutSource(group(gap))
    assert.equal(result, group(gap).replaceAll('\\textwidth', '\\linewidth'))
    assert.equal(layoutSource(result), result)
    assert.equal(layoutSource(group(gap, 'figure*')), group(gap, 'figure*'))
  }
  for (const gap of ['\n', '\n\n', '\\par', '\\\\', '\\hspace{8pt}']) {
    assert.equal(layoutSource(group(gap)), group(gap))
  }
})

test('绝对尺寸的旧式子图先测量再限幅，保留裁切、显式间距和引用标签', () => {
  const image = tex`\includegraphics*[trim=1bp 2bp 3bp 4bp,clip,width=3.5in]{fig/gcn.pdf}`
  const panel = '\\subfloat[' + 'A long caption. '.repeat(45) + ']{' + image + '%\n  \\label{fig:gcn}\n  }'
  const fixed = layoutSource(panel)
  assert.ok(fixed.includes('\\ArxivZhGraphicBox{' + image + '}%\n\\label{fig:gcn}%\n}'))
  assert.equal(fixed.split('\n').length, panel.split('\n').length)
  assert.equal(layoutSource(fixed), fixed)
  for (const keep of [
    panel.replace('%\n', '% keep this comment\n'),
    panel.replace('fig/gcn.pdf', '#1'),
    panel.replace('3.5in', '0.45\\linewidth'),
    panel.replace(image, image + '\\hspace{1em}'),
    panel.replace(image, image + image),
    '\\begin{verbatim}\n' + panel + '\n\\end{verbatim}',
  ]) assert.equal(layoutSource(keep), keep)
})

test('成对半栏子图消除图内和图间换行，独立图片、手工断行和跨栏图片不动', () => {
  const left = tex`\subfloat[Left]{
  \includegraphics[width=0.5\linewidth]{a.png}
  \label{fig:a}}`
  const right = left.replace('Left', 'Right').replace('0.5', '.50').replace('a.png', 'b.png').replace('fig:a', 'fig:b')
  const pair = left + '\n  ' + right
  const fitted = layoutSource(pair)
  assert.equal((fitted.match(/%\n/g) ?? []).length, 4)
  assert.ok(fitted.includes('\\label{fig:a}}\\ignorespaces\n  \\subfloat[Right]{%\n'))
  assert.equal(fitted.split('\n').length, pair.split('\n').length)
  assert.equal(layoutSource(fitted), fitted)
  const tied = layoutSource(left + '%\n' + right)
  assert.equal((tied.match(/%\n/g) ?? []).length, 5)
  assert.equal(layoutSource(tied), tied)
  for (const keep of [
    left, pair.replaceAll('linewidth', 'textwidth'), pair.replace('linewidth', 'columnwidth'),
    pair.replace('0.5', '.47'), ...['\n\n', '\\\\', '\\par', '\\hfill', '\\hspace{2pt}', '% keep\n'].map(gap => left + gap + right),
  ]) assert.equal(layoutSource(keep), keep)
})

test('无弹性列的宽 tabularx 采用定宽测量，只改变环境名，不触碰带 X 和复杂表格', () => {
  const table = tex`\begin{tabularx}{\textwidth}% keep this line
{llllllllll}
Train size & MLP & FCN & ResNet & Encoder & MCNN & LeNet & MCDCNN & Time-CNN & TWIESN\\
\end{tabularx}`
  const fixed = layoutSource(table)
  assert.equal(fixed, table.replaceAll('tabularx', 'tabular*'))
  assert.equal(layoutSource(fixed), fixed)
  for (const keep of [
    table.replace('llllllllll', 'llXlllllll'), table.replace('llllllllll', 'll'),
    table.replace('Train size', '\\multicolumn{2}{c}{Train size}'),
    table.replace('Train size', '\\begin{tabular}{ll}A&B\\end{tabular}'),
  ]) assert.equal(layoutSource(keep), keep)
})
