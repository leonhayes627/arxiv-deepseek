import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { floatLayout } from '../src/lib/latex/float-layout'
import { inspectLog } from '../src/lib/latex/layout-log'
import { layoutSource } from '../src/lib/latex/layout-source'
import { responsiveLayout } from '../src/lib/latex/responsive'

const tex = String.raw
const image = tex`\includegraphics[width=\linewidth]{chart.pdf}`
const gap = tex`\vspace{-20pt}`
const front = gap + '\n' + image
const below = image + gap
const figure = (content: string) => [
  tex`\begin{figure}[!htbp]`, tex`\centering`, content, tex`\caption{Measured response.}`, tex`\end{figure}`,
].join('\n')

test('单幅图前与图注前按各自的间距保护，图名、说明、标签、注释和行号不变', () => {
  const one = figure(front).replace(gap, gap + ' % before').replace('Measured response.',
    tex`实线为\textbf{复测值}，虚线为拟合结果。`).replace(tex`\end{figure}`, tex`\label{fig:one}\end{figure}`)
  const two = figure(below).replaceAll('{figure}', '{figure*}').replace(gap, tex`\vspace{ -8mm }`)
    .replace(tex`\linewidth`, tex`.95\textwidth`)
  const input = (one + '\n' + two).replace(/\n/g, '\r\n')
  const fixed = layoutSource(input)
  assert.equal(fixed, input.replace(gap, tex`\ArxivZhFloatGap{\intextsep}{20pt}`)
    .replace(tex`\vspace{ -8mm }`, tex`\ArxivZhFloatGap{\abovecaptionskip}{8mm}`))
  assert.equal(layoutSource(fixed), fixed)
})

test('不动光学微调、固定图、裁切、标注叠印、复合图、代码和作者宏', () => {
  for (const input of [
    ...['-1mm', '-0.3cm', '-11pt', '-.5em', '-4ex', '-1.5\\baselineskip', '-\\mygap', '20pt']
      .map(size => figure(front).replace('-20pt', size)),
    figure(front).replace('[!htbp]', '[H]'),
    figure(front).replace(gap, tex`\vspace*{-20pt}`),
    figure(front).replace('width=', 'trim={1 2 3 4},clip,width='),
    figure(front).replace('width=', 'angle=90,width='),
    figure(front).replace('width=', 'width=.45'),
    figure(front).replace('chart', '#1'),
    figure(front + '\n' + image),
    figure(front + tex`\put(12,3){marker}`),
    figure(below).replace('Measured response.', tex`\raisebox{4pt}{annotation}`),
    figure(image + '\n' + gap),
    figure(gap + image + gap),
    figure(tex`\begin{minipage}{\linewidth}` + front + tex`\end{minipage}`),
    tex`\newcommand{\drawchart}{` + '\n' + figure(front) + '\n}',
    tex`\iffalse` + '\n' + figure(front) + '\n' + tex`\fi`,
    tex`\begin{verbatim}` + '\n' + figure(front) + '\n' + tex`\end{verbatim}`,
  ]) assert.equal(layoutSource(input), input)
})

test('双栏跨栏图叠放时消除两幅图外侧累积的大负间距，保留裁切和内部图注间距', () => {
  const wide = (body: string) => tex`\begin{figure*}[t!]\centering` + '\n' + body + '\n' + tex`\end{figure*}`
  const pic = tex`\includegraphics[width=17cm,trim={1cm 11.5cm 0 0},clip]{figures/model.pdf}`
  const cap = tex`\caption{\small Details of \textit{our method}.}`
  const label = tex`\label{fig:setup}`
  const head = tex`\vspace*{-7mm}`
  const foot = tex`\vspace{-0.5cm}`
  const inner = tex`\vspace*{-3mm}`
  const between = '\n\nText between two wide floats.\n\n'
  const input = wide([pic, cap, foot, label].join('\n')) + between +
    wide([head + ' % old camera-ready offset', pic, inner, cap, label, foot].join('\n'))
  const fixed = layoutSource(input)
  assert.equal(fixed, input.replaceAll(foot, '\\relax').replace(head, '\\relax'))
  assert.equal(layoutSource(fixed), fixed)
  assert.equal(layoutSource(wide(head + pic + cap)), wide('\\relax' + pic + cap))
  const basic = wide(head + pic + cap + foot)
  for (const raw of [
    basic.replace('[t!]', '[H]'), basic.replaceAll('figure*', 'figure'),
    basic.replace(pic, pic + pic), basic.replace(pic, pic + '\\put(1,2){overlay}'),
    basic.replace('width=', 'angle=90,width='), basic.replace('model', '#1'),
    basic.replace('7mm', '2mm').replace('0.5cm', '3pt'),
    '\\newcommand{\\showchart}{' + basic + '}', '\\iffalse\n' + basic + '\n\\fi',
    '\\begin{verbatim}\n' + basic + '\n\\end{verbatim}',
  ]) assert.equal(layoutSource(raw), raw)
})

test('真实 hjfy-pdflatex 仅回收超过图文分隔及半行的大负间距，其他高度保持原样', {
  skip: !resolveBin('hjfy-pdflatex') && '需要 hjfy-pdflatex',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-gap-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const inputs = [image, front, below, front.replace('20pt', '14pt'), below.replace('20pt', '14pt')]
  const source = [tex`\documentclass{article}
\usepackage[demo]{graphicx}`, floatLayout, responsiveLayout,
    tex`\begin{document}
\setlength{\intextsep}{12pt plus 2pt minus 1pt}
\setlength{\abovecaptionskip}{10pt}`,
    ...inputs.map(content => layoutSource(figure(content)) + '\n\\clearpage'),
    tex`\end{document}`].join('\n')
  await fs.writeFile(path.join(dir, 'main.tex'), source)
  const run = await runLatex('hjfy-pdflatex', dir, 'main.tex', { draft: true })
  assert.equal(run.code, 0, run.stdout.slice(-1000))
  const log = await fs.readFile(path.join(dir, 'main.log'), 'utf8')
  const frames = inspectLog(log).frames
  const heights = frames.flatMap(page => page.floats.map(f => f.bottom - f.top))
  assert.equal(heights.length, inputs.length)
  assert.deepEqual(heights.map(h => Math.round(heights[0] - h)), [0, 10, 8, 14, 14])
  assert.equal([...log.matchAll(/^AZIMAGEGAP:/gm)].length, 2)
  assert.doesNotMatch(log, /^Overfull /m)
})
