import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { prepareSegments } from '../src/lib/latex/segments'
import { renderFormula } from '../src/lib/latex/render-math'
import { splitMath } from '../src/lib/latex/math-delimiters'
import { paperNames } from '../src/lib/latex/document'
import { objectLabels } from '../src/lib/latex/reader-objects'

const tex = String.raw
const defs = tex`\usepackage[version=4]{mhchem}
\newcommand\surv{\textit{Survey}}
\newcommand\release[1]{\surv~DR#1}
\newcommand{\model}[0]{MyModel\xspace}
\newcommand{\bank}{\mbox{A-1B}\xspace}
\newcommand{\boldbase}{\texorpdfstring{$\boldsymbol{\Lambda}$CDM}{ΛCDM}}
\newcommand{\resultfig}[1]{Fig.~\ref{#1}}
\newcommand{\passband}{\ensuremath{G_\mathrm{BP}}}
\newcommand{\score}{{\tt Score}}
\newcommand{\ion}[2]{\hbox{#1\,{\sc #2}}}`
const lookup = (source = defs) => objectLabels([source], paperNames([source]))

test('阅读与文本导出保留标题中的专名、编号、化学式和 PDF 书签文本', async t => {
  const id = '2603.23061'
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'arxiv-name-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  process.env.ARXIV_CACHE_ROOT = dir
  const p = await import('../src/lib/paths')
  assert.equal(p.CACHE_ROOT, dir)
  const { readerSegments } = await import('../src/lib/reader')
  const doc = tex`\documentclass{article}
${defs}
\begin{document}
\section{Data processing for \release{2}}
\section{Dataset Card for \bank}
\section{Decoding with \score and \model}
\section{Searching for \ce{HC5S}}
\section{Constraints on base \boldbase}
\section{Proofs in \texorpdfstring{\Cref{sec:first,sec:second}}{Sections 2 and 3}}
\end{document}`
  const rows = prepareSegments(new Map([['article.tex', doc]]), [], { id }, 'article.tex').get('article.tex')!
  assert.equal(rows.length, 6)
  for (const r of rows) Object.assign(r, { status: 'done', zhPayload: '译名 ' + r.payload.replace(/[a-z ]+/gi, '') })
  const before = structuredClone(rows)
  await fs.mkdir(p.srcDir(id), { recursive: true })
  await fs.writeFile(path.join(p.srcDir(id), 'article.tex'), doc)
  const read = await readerSegments(id, rows)
  for (const [i, name] of ['Survey DR2','A-1B','Score','HC5S','ΛCDM','2'].entries()) {
    assert.ok(read[i].en.includes(name), read[i].en)
    assert.ok(read[i].zh?.includes(name), read[i].zh ?? '')
  }
  assert.match(read[2].en, /Score and MyModel/)
  assert.match(read[3].en, /\\\(\\ce\{HC5S\}\\\)/)
  assert.equal(read[5].en, 'Proofs in Sections 2 and 3')
  assert.deepEqual(rows, before)

  await t.test('开头的模型名、节号、图号和分子保留在双语阅读里，不重复中文已有的主语', async () => {
    const article = tex`\documentclass{article}
${defs}
\begin{document}
\model uses the reactor for heating.

\model{} is used for measurements.

\release{3} was selected first.

\S\ref{sec:demo} shows the result.

\resultfig{fig:first} compares both designs.

\resultfig{fig:first}{\color{blue}c} shows additional data.

\ce{CO^+} was detected in the discharge.

\label{nothing}An unrelated paragraph.

\end{document}`
    const rows = prepareSegments(new Map([['article.tex', article]]), [], { id }, 'article.tex').get('article.tex')!
    const translations = ['使用反应器加热。', 'MyModel 用于测量。', '最先入选。', '给出了结果。', '比较了两种设计。', '展示了更多数据。', '在放电中被检出。', '无关段落。']
    assert.equal(rows.length, translations.length)
    for (const [i, row] of rows.entries()) Object.assign(row, { status: 'done', zhPayload: translations[i] })
    const before = structuredClone(rows)
    await fs.mkdir(p.buildDir(id), { recursive: true })
    await fs.writeFile(path.join(p.srcDir(id), 'article.tex'), article)
    await fs.writeFile(path.join(p.buildDir(id), 'article.aux'), tex`\newlabel{sec:demo}{{2.1}{2}}
\newlabel{fig:first}{{3}{4}}`)
    const actual = await readerSegments(id, rows)
    assert.deepEqual(actual.map(r => r.zh), ['MyModel 使用反应器加热。', 'MyModel 用于测量。', 'Survey DR3 最先入选。',
      '§2.1 给出了结果。', '图 3 比较了两种设计。', '图 3c 展示了更多数据。', tex`\(\ce{CO^+}\) 在放电中被检出。`, '无关段落。'])
    assert.equal(actual[4].en, 'Fig. 3 compares both designs.')
    assert.deepEqual(rows, before)
    rows[0].origLatex = 'A previous unrelated translation'
    assert.equal((await readerSegments(id, rows))[0].zh, translations[0])
  })
})

test('字体别名、软件包、代码与电离态只保留有明确排版证据的字面量', () => {
  const style = tex`\let\proglang=\textsf
\newcommand{\pkg}[1]{{\fontseries{b}\selectfont #1}}
\newcommand\code{\bgroup\@makeother\_\@makeother\~\@makeother\$\@codex}
\DeclareRobustCommand*\emissiontype{%
  \ifmmode \expandafter\@math@emissiontype
  \else \expandafter\@text@emissiontype \fi}
\renewcommand{\ProgSty}[1]{\texttt{\bfseries #1}}
\newcommand{\VarSty}[1]{\textnormal{\ttfamily\color{blue!90!black}#1}\unskip}`
  const names = lookup(style)
  for (const [raw, value] of [
    [tex`\pkg{brms}`, 'brms'], [tex`\proglang{R}`, 'R'], [tex`\code{fit\_2}`, 'fit_2'],
    [tex`\code{|<ID>|}`, '|<ID>|'], [tex`\emissiontype{II}`, 'II'],
    [tex`\ProgSty{example-001}`, 'example-001'], [tex`\VarSty{x[i]}`, 'x[i]'],
  ]) {
    assert.equal(names(raw)?.en, value)
    assert.equal(lookup('')(raw), undefined)
  }
  for (const raw of [tex`\code{\input{bad}}`, tex`\code{X}{Y}`, tex`\emissiontype{draft}`,
    tex`\label{hidden}`, tex`\textcolor{white}{ghost}`, tex`\pkg{\unknown}`]) assert.equal(names(raw), undefined)
  assert.equal(lookup(style + '\n\\let\\proglang=\\skip')(tex`\proglang{R}`), undefined)
  assert.equal(lookup(style + '\n\\renewcommand{\\pkg}[1]{}')(tex`\pkg{brms}`), undefined)
  assert.equal(names(tex`\hyperref[sec:methods]{Methods}`)?.en, 'Methods')
  assert.equal(names(tex`\textcircled{\small 1}`)?.en, '①')
  assert.equal(names(tex`\v{s}`)?.en, 'š')
  assert.equal(names(tex`\u{a}`)?.en, 'ă')
})

test('复合简称、引文别名、分图和离子价态只解析无歧义的字面定义', () => {
  const data = tex`\defcitealias{past-data}{D21}
\newcommand{\prior}{\citetalias{past-data}}
\newcommand{\sym}[1]{\ifmmode {\rm #1}\else #1\fi}
\newcommand{\plus}{\allowbreak+}
\newcommand{\measured}{\sym{TT,TE,EE}}
\newcommand{\subset}{\prior\ \measured\plus\sym{X}}
\newcommand{\first}[1]{\ref{#1}}
\newcommand{\panel}[1]{Figure~\first{#1}}
\newcommand{\dual}[1]{\ifmain\ref{#1}\else\ref*{#1}\fi}
\newcommand{\unsafe}[1]{\ifmain\ref{#1}\else\ref*{else}\fi}
\newcommand\species[2]{#1$\;${'$'}{\rmfamily\@Roman{#2}}\relax}
\newcommand{\leftside}{\rightside}
\newcommand{\rightside}{\leftside}`
  const get = lookup(data)
  assert.equal(get('\\prior')?.en, 'D21')
  assert.equal(get('\\subset')?.en, 'D21 TT,TE,EE+X')
  assert.deepEqual(get(tex`\panel{fig:a}{\color{blue}b}`, () => '8'), { en: 'Figure 8b', zh: '图 8b' })
  assert.equal(get('\\dual{abc}', () => '7')?.en, '7')
  assert.equal(get('\\unsafe{abc}', () => '7'), undefined)
  assert.equal(get('\\species{Fe}{19}')?.en, 'Fe XIX')
  assert.equal(get('\\leftside'), undefined)
  assert.equal(lookup(data + '\\defcitealias{past-data}{Z07}')('\\prior'), undefined)
})

test('同一术语中的多个下标分别交给 KaTeX，不能吞掉中间的物质名称', () => {
  const label = lookup(tex`\newcommand{\sample}{$Ln_{2/3}$Cu$_3$Ti$_4$O$_{12}$ }
\newcommand{\model}{BERT$_{\small \textsc{LARGE}}$\xspace}
\newcommand{\bad}{$\write{1}$}
\newcommand{\notclosed}{$a}
\newcommand{\badbrace}{\ensuremath{x^}}`)
  const compound = label('\\sample')!.en
  assert.equal(compound, tex`\(Ln_{2/3}\)Cu\(_3\)Ti\(_4\)O\(_{12}\)`)
  const parts = splitMath(compound)
  assert.equal(parts.filter(p => p.type === 'math').length, 4)
  assert.equal(parts.filter(p => p.type === 'text').map(p => p.value).join(''), 'CuTiO')
  assert.equal(label('\\model')?.en, tex`BERT\(_{\text{LARGE}}\)`)
  for (const s of [compound, label('\\model')!.en]) {
    for (const p of splitMath(s)) if (p.type === 'math') assert.match(renderFormula(p.value), /katex/)
  }
  for (const raw of ['\\bad', '\\notclosed', '\\badbrace']) assert.equal(label(raw), undefined)
})

test('扩展限于无歧义的标签，保留有证据的引用号，复杂或冲突命令不猜', () => {
  const object = lookup()
  assert.equal(object('\\resultfig{fig:a}', key => key === 'fig:a' ? '7' : undefined)?.en, 'Fig. 7')
  assert.equal(object('\\resultfig{fig:a}', () => undefined)?.en, 'Fig. [fig:a]')
  assert.equal(object('\\ion{Fe}{19}')?.en, 'Fe 19')
  assert.equal(object('\\passband')?.en, tex`\(G_\mathrm{BP}\)`)
  assert.equal(object('\\S')?.en, '§')
  assert.equal(object('\\AA')?.en, 'Å')
  assert.equal(lookup('\\renewcommand{\\S}{\\ensuremath{s}}')('\\S')?.en, '\\(s\\)')
  assert.equal(lookup('\\newcommand{\\a}[0]{Alpha}\\newcommand{\\a}[0]{Beta}')('\\a'), undefined)
  for (const raw of [tex`\release{\input{x}}`, tex`\release{1}{2}`, tex`\bank{2}`,
    tex`\texorpdfstring{A}{\input{x}}`, tex`\texorpdfstring{A}{B}more`, tex`\ce{\test}`,
    tex`\unknown{value}`, tex`\label{test}`, tex`\resultfig{a,b}`]) assert.equal(object(raw), undefined, raw)
  assert.equal(lookup('')('\\ce{HC5S}'), undefined)
})

test('带电分子、同位素与成键符号直接交给同一套 KaTeX 渲染', () => {
  const label = lookup()
  for (const substance of ['CH3CH2CH2OH', 'HC5S', 'C60+', 'H2^{35}Cl^+', 'HC_{n}N', 'C\\bond{3}C', '(CH3)2CO']) {
    const formula = '\\ce{' + substance + '}'
    assert.equal(label(formula)?.en, '\\(' + formula + '\\)')
    assert.match(renderFormula(formula), /katex/)
  }
})
