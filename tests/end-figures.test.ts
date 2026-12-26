import assert from 'node:assert/strict'
import test from 'node:test'
import { layoutSource } from '../src/lib/latex/layout-source'

const tex = String.raw
const start = tex`\documentclass[11pt]{article}
\begin{document}
`
const figure = tex`\begin{figure}[ht]
\includegraphics{example}
\end{figure}% last panel
`
const finish = tex`\section{结论}
内容
\section*{致谢}
谢谢
\bibliography{refs}
\end{document}`
const block = figure.repeat(4) + figure.replaceAll('{figure}', '{figure*}')

test('单栏连续大图在最后一节之前按需排空，保留行数和图号', () => {
  for (const ref of ['\\bibliography{refs}', '\\printbibliography', '\\begin{thebibliography}{99}']) {
    const paper = start + block + finish.replace('\\bibliography{refs}', ref)
    const result = layoutSource(paper)
    assert.ok(result.includes(tex`\ifx\@deferlist\@empty\else\clearpage\fi\makeatother\section{结论}`))
    assert.equal(result.split('\n').length, paper.split('\n').length)
    assert.ok(result.includes(block))
    assert.equal(layoutSource(result), result)
  }
})

test('普通图、正文分隔的图组、双栏、手工换页与后续结果章节保持原样', () => {
  for (const paper of [
    start + figure.repeat(4) + finish,
    start + block.replace('% last panel', '正文') + finish,
    start + block + '\\FloatBarrier\n' + finish,
    start + block + finish.replace('内容', '\\clearpage'),
    start + block + finish.replace('内容', '\\section{展望}'),
    start + block + finish.replace('内容', figure),
    start.replace('11pt', 'twocolumn') + block + finish,
    start.replace('article', 'IEEEtran') + block + finish,
    start + '\\begin{verbatim}\n' + block + finish + '\n\\end{verbatim}',
    start + block + finish.replace('\\bibliography', '%\\bibliography'),
  ]) assert.equal(layoutSource(paper), paper)
})
