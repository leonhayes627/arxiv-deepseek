import test from 'node:test'
import assert from 'node:assert/strict'
import { collectMacroSpecs, scanLatex } from '../src/lib/latex/scan'
import { prepareSegments } from '../src/lib/latex/segments'
import { documentOrder } from '../src/lib/latex/document'
import { matchLocalScan } from '../src/lib/latex/cache-match'
import { restorePayload } from '../src/lib/latex/restore'
import { readScaledTable } from '../src/lib/latex/table-content'
import type { Segment } from '../src/lib/types'

const tex = String.raw
const main = 'main.tex'
const id = '2501.00001'
function read(source: string, cached: Segment[] = []) {
  const files = new Map([[main, source]])
  const meta = { id }
  const rows = prepareSegments(files, cached, meta, main)
  return documentOrder(main, files, [...rows.values()].flat())
}

test('JSS front matter includes the printed abstract, short title and keywords only', () => {
  const source = tex`\documentclass[article]{jss}
\title{Statistical methods in practice}
\Shorttitle{Statistical methods}
\Plainauthor{Author metadata}
\Plaintitle{This metadata title stays unchanged}
\Abstract{We evaluate three approaches to the problem using $n=2$.}
\Keywords{statistical models, evaluation}
\Plainkeywords{Internal search terms}
\begin{document}
A separate paragraph.
\end{document}`
  const rows = read(source)
  assert.deepEqual(rows.map(r => r.kind), ['title', 'title', 'abstract', 'keywords', 'para'])
  assert.equal(rows[1].runningTitle, true)
  assert.match(rows[2].payload, /evaluate three approaches/)
  assert.equal(rows[2].tokens[0].raw, '$n=2$')
  assert.equal(rows[3].payload, 'statistical models, evaluation')
  for (const r of rows) assert.equal(source.slice(r.start, r.end), r.origLatex)
  const plain = read(source.replace('{jss}', '{article}'))
  assert.ok(!plain.some(r => /evaluate three|statistical models|metadata title/.test(r.payload)))
})

test('comments between a preamble abstract and its braced content do not swallow later fields', () => {
  const source = tex`\documentclass{article}
\abstract % review metadata
 {A careful comparison is needed.}
\begin{document}
Separate text.
\end{document}`
  const rows = read(source)
  assert.equal(rows[0].kind, 'abstract')
  assert.equal(rows[0].origLatex, 'A careful comparison is needed.')
  assert.equal(rows[1].payload, 'Separate text.')
})

test('an empty line after a selected etoolbox argument leaves the following paragraph intact', () => {
  const prefix = tex`\documentclass{article}
\usepackage{etoolbox}
\newtoggle{published}
\toggletrue{published}
\begin{document}
Initial text.

\iftoggle{published}{
\section{Additional details}
A new result follows from this argument.
}

Final paragraph.
\end{document}`
  for (const source of [prefix, prefix.replaceAll('\n', '\r\n')]) {
    const rows = read(source)
    assert.deepEqual(rows.map(r => r.payload), ['Initial text.', 'Additional details', 'A new result follows from this argument.', 'Final paragraph.'])
    const old = rows.filter(r => !r.templateText)
    assert.equal(old.length, 2)
    const files = new Map([[main, source]])
    assert.deepEqual(matchLocalScan(old, rows, files), { added: 2, removed: 0 })
    assert.equal(matchLocalScan(old, rows, new Map([[main, source.replace('Additional', 'Incomplete')]])), undefined)
  }
  const disabled = prefix.replace('toggletrue', 'togglefalse')
  assert.ok(!read(disabled).some(r => r.payload.includes('new result')))
  for (const text of [prefix, disabled]) {
    const grouped = read(text.replace('Final paragraph.', '{Final paragraph.}'))
    assert.ok(grouped.some(r => r.payload.includes('Final paragraph.')))
  }
  const commented = prefix.replace('}\n\nFinal paragraph.', '}\n% documentation\n{Do not print.}\nFinal paragraph.')
  assert.ok(!read(commented).some(r => r.payload.includes('Do not print.')))
})

test('Pandoc anchors expose just headings and preserve link targets, option keys and labels', () => {
  const source = tex`\documentclass{article}
\begin{document}
\hypertarget{model-one}{%
\section[Short]{A statistical model}\label{sec:model}}

\hypertarget{sub-two}{\subsection*{Validation results}}

\hypertarget{secret}{\includegraphics{figure-name}}

The last paragraph.
\end{document}`
  const rows = read(source)
  assert.deepEqual(rows.map(r => r.payload), ['A statistical model', 'Validation results', 'The last paragraph.'])
  assert.deepEqual(rows.map(r => r.kind), ['heading', 'heading', 'para'])
  for (const row of rows.slice(0, 2)) {
    assert.equal(source.slice(row.start, row.end), row.payload)
    assert.ok(row.templateText)
  }
  assert.deepEqual(matchLocalScan(rows.slice(2), rows, new Map([[main, source]])), { added: 2, removed: 0 })
  assert.ok(!read(source.replace('\\label{sec:model}', '\\input{private}')).some(r => r.payload.includes('statistical')))
})

test('a sized footnote exposes the explanation while retaining links and legacy opaque edits', () => {
  const body = tex`The system performs well\footnote{\scriptsize{We report the full details at \href{https://example.invalid/report}{our site}.}} in all trials.`
  const row = read(body)[0]
  assert.match(row.payload, /report the full details/)
  assert.doesNotMatch(row.payload, /scriptsize|example\.invalid/)
  assert.equal(row.tokens.map(t => t.raw).join('').includes('https://example.invalid/report'), true)
  const old = read(body.replace('scriptsize', 'unknowncmd'))[0]
  const tokens = old.tokens.map(t => ({ ...t, raw: t.raw.replace('unknowncmd', 'scriptsize') }))
  const zhPayload = old.payload.replace('The system performs well', '本系统表现良好').replace(' in all trials.', '，各次实验均如此。')
  const restored = restorePayload(zhPayload, tokens, body)
  assert.ok(restored.ok, restored.reason)
  const saved: Segment = { ...old, tokens, origLatex: body, status: 'done', zhPayload, zhLatex: restored.latex, reviewed: true }
  const next = read(body, [saved])[0]
  assert.equal(next.zhPayload, saved.zhPayload)
  assert.equal(next.reviewed, true)
  assert.doesNotMatch(read(body.replace('We report', 'email@test.invalid We report'))[0].payload, /email@test|We report/)
})

const styled = tex`\newcommand{\questiontext}[1]{{\color{heading}{\textit{#1}}}}`
test('declared question text is readable without expanding arbitrary commands or identifiers', () => {
  const source = tex`\documentclass{article}
` + styled + tex`
\newcommand{\keyname}[1]{\label{#1}}
\newcommand{\repeated}[1]{\textbf{#1}\label{#1}}
\begin{document}
\questiontext{What is the purpose of our evaluation?}

We ask \questiontext{how many runs are needed} here. \keyname{keep-me}\repeated{also-hidden}
\end{document}`
  const rows = read(source)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].origLatex, 'What is the purpose of our evaluation?')
  assert.ok(rows[0].templateText)
  assert.match(rows[1].payload, /how many runs/)
  assert.doesNotMatch(rows[1].payload, /keep-me|also-hidden|heading/)
  const result = restorePayload(rows[1].payload.replace('how many runs are needed', '需要运行几次'), rows[1].tokens, rows[1].origLatex)
  assert.ok(result.ok, result.reason)
  assert.ok(result.latex?.includes(tex`\questiontext{需要运行几次}`))
  for (const def of [tex`\renewcommand{\questiontext}[1]{\input{#1}}`, tex`\let\questiontext\label`]) {
    assert.notEqual(collectMacroSpecs([styled, def]).get('questiontext')?.mode, 'prose')
  }
})

test('an old paid inline token is not split on a free rescan', () => {
  const source = tex`\documentclass{article}
` + styled + tex`
\begin{document}
We ask \questiontext{how often the model fails} here.
\end{document}`
  const old = read(source.replace(styled, ' '.repeat(styled.length)))[0]
  assert.equal(old.tokens.length, 1)
  const zhPayload = '这里问的是⟦0⟧。'
  const restored = restorePayload(zhPayload, old.tokens, old.origLatex)
  assert.ok(restored.ok)
  const saved: Segment = { ...old, zhPayload, zhLatex: restored.latex, status: 'done', reviewed: true, attempts: 1 }
  const after = read(source, [saved])
  assert.equal(after[0].zhPayload, zhPayload)
  assert.equal(after[0].reviewed, true)
  assert.deepEqual(matchLocalScan([saved], after, new Map([[main, source]])), { added: 0, removed: 0 })
})

test('author contact blocks stay private, ordinary acknowledgement text can be translated', () => {
  const source = tex`\documentclass{article}
\newcommand\blfootnote[1]{\begingroup\renewcommand\thefootnote{}\footnote{#1}\addtocounter{footnote}{-1}\endgroup}
\begin{document}
\blfootnote{Equal contribution. Corresponding author: contact@example.invalid}

\blfootnote{This project was supported by the science foundation.}
\end{document}`
  assert.deepEqual(read(source).map(row => row.payload), ['This project was supported by the science foundation.'])
})

test('tablefootnote preserves its optional mark and citations, while old opaque cells remain compatible', () => {
  const pkg = tex`\usepackage{tablefootnote}`
  const source = tex`\documentclass{article}
\usepackage{tablefootnote}
\begin{document}
\begin{tabular}{ll}
Model-7B\tablefootnote[4]{This training example is discussed in \cite{key}.} (ours) & 7 \\
\end{tabular}
\end{document}`
  const rows = read(source)
  const row = rows.find(s => s.payload.includes('training example'))!
  assert.ok(row)
  assert.doesNotMatch(row.payload, /4|key/)
  assert.ok(row.tokens.some(t => t.raw === tex`\tablefootnote[4]{`))
  const old = read(source.replace(pkg, ' '.repeat(pkg.length)))
  assert.ok(!old.some(r => r.payload.includes('training example')))
  const literal = old.map(r => ({ ...r, status: 'done' as const, zhLatex: r.origLatex, zhText: r.enText }))
  assert.deepEqual(matchLocalScan(literal, read(source, literal), new Map([[main, source]])), { added: 0, removed: 0 })
})

test('scaled tables allow literal style choices and only expose explanatory cells', () => {
  const source = tex`\resizebox{\textwidth}{!}{
  \centering % layout
  \tablestyle{4pt}{1.8}
  \begin{tabular}{L{3cm} L{7cm}r}
  \href{https://example.invalid/files}{DS} & Images are sampled from the validation split. & 124 \\
  \end{tabular}}`
  const rows = scanLatex(source).segments
  assert.deepEqual(rows.map(row => row.payload), ['Images are sampled from the validation split.'])
  assert.equal(source.slice(rows[0].start, rows[0].end).trim(), rows[0].payload)
  for (const other of [tex`\input{extra}`, tex`\tablestyle{\userwidth}{3}`, tex`\includegraphics{plot}`, tex`\tablestyle{4pt}{#2}`]) {
    assert.equal(readScaledTable(source.replace(tex`\tablestyle{4pt}{1.8}`, other), 'resizebox', '\\resizebox'.length), undefined)
  }
})
