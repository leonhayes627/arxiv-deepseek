import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { floatLayout } from '../src/lib/latex/float-layout'
import { layoutSource } from '../src/lib/latex/layout-source'
import { PageObstructions } from '../src/lib/latex/page-obstructions'

const tex = String.raw
const graphic = tex`\includegraphics[width=.65\textwidth]{\plotfile}`
const definitions = tex`\newcommand{\plotfile}{folder/chart alpha.pdf}
\newcommand{\plotwidth}{\columnwidth}
\newcommand{\plotasset}[1]{\includegraphics[trim=2 0 2 0,clip,width=.65\textwidth]{#1}}
\def\plotcopy#1{\plotasset{#1}}
\newcommand{\results}{\begin{tabular}{ll}Q&A\\R&B\end{tabular}}`

test('只测量图表外框，保留原始尺寸、裁切、文件名和转发参数', () => {
  const data = [
    '{' + graphic + '}', tex`\small ` + graphic, tex`\fbox{` + graphic + '}',
    tex`\raisebox{0pt}{` + graphic + '}', tex`\textcolor{blue}{` + graphic + '}',
    tex`\footnotesize\begin{tabular}{ll}Q&A\\R&B\end{tabular}`,
    tex`\plotasset{\plotfile}`, tex`\plotcopy{chart one.pdf}`, tex`\results`,
  ]
  for (const body of data) {
    const line = tex`\makebox[\plotwidth][c]{%
  ` + body + '\n}'
    const source = definitions + '\n' + line
    const fixed = layoutSource(source)
    assert.equal(fixed, definitions + '\n' + line.replace('\\makebox', '\\ArxivZhGraphicBox'))
    assert.equal(layoutSource(fixed), fixed)
  }
  const centered = definitions + '\n' + tex`\centerline{\plotcopy{\plotfile}}`
  assert.equal(layoutSource(centered), centered.replace('\\centerline', '\\ArxivZhGraphicLine'))
})

test('未知宽度、动态覆盖、叠印、注释以及正文中的格式命令保持不变', () => {
  for (const line of [
    tex`\makebox[0pt][r]{\plotasset{a.pdf}}`,
    tex`\makebox[.0\linewidth]{\plotcopy{a.pdf}}`,
    tex`\makebox[\width]{\plotasset{a.pdf}}`,
    tex`\makebox[\dimexpr\linewidth+1cm\relax]{\plotcopy{a.pdf}}`,
    tex`\makebox[\linewidth]{\plotcopy{a.pdf}\hss\rlap{label}}`,
    tex`\centerline{\raisebox{10pt}{\plotcopy{a.pdf}}}`,
    tex`\centerline{\small text}`,
    tex`\centerline{\plotcopy{a.pdf} and a note}`,
    tex`\newcommand{\offset}{0pt}\makebox[\offset]{\plotcopy{a.pdf}}`,
    tex`\renewcommand{\plotasset}[1]{\textbf{#1}}\centerline{\plotcopy{a.pdf}}`,
    tex`\let\plotasset\relax\centerline{\plotcopy{a.pdf}}`,
    tex`\RenewDocumentCommand\plotasset{m}{\textbf{#1}}\centerline{\plotcopy{a.pdf}}`,
    tex`{\def\localplot{\includegraphics{tmp}}}\centerline{\localplot}`,
    tex`\begingroup\def\localplot{\includegraphics{tmp}}\endgroup\centerline{\localplot}`,
    tex`\begin{center}\def\localplot{\includegraphics{tmp}}\end{center}\centerline{\localplot}`,
    tex`\def\width{\linewidth}\makebox[\width]{\plotcopy{a.pdf}}`,
    tex`\newcommand{\flex}[2][1]{\includegraphics[scale=#1]{#2}}\centerline{\flex{a.pdf}}`,
    tex`\newcommand{\word}[1]{\textbf{#1}}\centerline{\word{Fitted}}`,
    tex`% \centerline{\plotcopy{a.pdf}}`,
    tex`\begin{verbatim}
\centerline{\plotcopy{a.pdf}}
\end{verbatim}`,
  ]) {
    const source = definitions + '\n' + line
    assert.equal(layoutSource(source), source)
  }
})

test('双栏线图需实线穿过栏沟、邻栏三行文字和单栏浮动体三者重合', () => {
  const pt = 72.27 / 72, w = 612, h = 792
  const draw = (options: {
    right?: boolean; full?: boolean; wrap?: boolean; embedded?: boolean; clip?: boolean;
    dashed?: boolean; count?: number; offset?: number; short?: boolean; label?: boolean
  } = {}) => {
    const left = options.right ? 312 : 72, x = options.right ? 72 : 312
    const box = { left: left * pt, top: 110 * pt, right: (options.full ? 540 : left + 228) * pt,
      bottom: 204 * pt, wrap: options.wrap }
    const check = new PageObstructions({ paperWidth: w * pt, paperHeight: h * pt, left: 72 * pt, top: 72 * pt,
      right: 540 * pt, bottom: 720 * pt, column: 228 * pt, gap: 12 * pt, floats: [box] }, !!options.embedded, 1)
    const data = Buffer.alloc(w * h, 255)
    const ys = [126, 143, 160]
    for (const y of ys.slice(0, options.count)) {
      const row = (y + (options.offset || 0)) * w
      data.fill(38, row + 260, row + (options.clip ? 300 : 344))
      if (options.dashed) data.fill(255, row + 305, row + 307)
    }
    const rhs = x + (options.short ? 194 : 228)
    const lines = ys.map(y => '<line xMin="' + x + '" yMin="' + (y - 5) + '" xMax="' + rhs +
      '" yMax="' + (y + 5) + '"><word>这一段表示正文测量结果。</word></line>').join('')
    const xml = '<block xMin="' + x + '" yMin="115" xMax="' + rhs + '" yMax="' +
      (options.label ? 180 : 320) + '">' + lines + '</block>'
    if (options.right) check.text(xml)
    check.raster(data, w, h)
    if (!options.right) check.text(xml)
    return check.collision()
  }
  assert.equal(draw(), true)
  assert.equal(draw({ right: true }), true)
  for (const o of [{ full: true }, { wrap: true }, { embedded: true }, { clip: true }, { dashed: true },
    { count: 2 }, { offset: 7 }, { right: true, short: true }, { label: true }]) assert.equal(draw(o), false)
})

test('XeLaTeX 在双栏中按最终图框而非宏参数限制宽度', {
  skip: !resolveBin('xelatex') && '需要 XeLaTeX',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-boxed-image-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const input = tex`\begin{document}
\begin{figure}[!t]\centering
\makebox[\plotwidth]{\plotcopy{\plotfile}}
\caption{Chart.}\end{figure}
\begin{figure}[!t]\centering
\centerline{\small\includegraphics[width=.68\textwidth]{other.pdf}}
\caption{Control.}\end{figure}
Text.\end{document}`
  const src = [tex`\documentclass[twocolumn]{article}
\usepackage[demo]{graphicx}`, floatLayout, layoutSource(definitions + '\n' + input)].join('\n')
  await fs.writeFile(path.join(dir, 'sample.tex'), src)
  const result = await runLatex('xelatex', dir, 'sample.tex', { draft: true, enableInstaller: false })
  assert.equal(result.code, 0, result.stdout.slice(-850))
  const log = await fs.readFile(path.join(dir, 'sample.log'), 'utf8')
  assert.equal(log.match(/arxiv-zh-fit: box line/g)?.length, 2)
  assert.doesNotMatch(log, /^Overfull /m)
})
