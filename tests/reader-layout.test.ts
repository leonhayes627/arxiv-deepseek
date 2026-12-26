import test from 'node:test'
import assert from 'node:assert/strict'
import { balanceReaderPages } from '../src/lib/latex/reader-layout'

const source = String.raw`% arxiv-reader-pdf-v1
\documentclass{article}
\begin{document}
\markright{\normalfont\color{readerBlue}\bfseries 原文第 1 页\quad 原始版面}
\includegraphics[page=1]{original.pdf}
\clearpage
\markright{\normalfont\color{readerBlue}\bfseries 原文第 1 页\quad 正文译读}

第一段正文。

\subsection*{结论}

最后一个短段落。

\clearpage
\markright{\normalfont\color{readerBlue}\bfseries 原文第 2 页\quad 原始版面}
\includegraphics[page=2]{original.pdf}
\clearpage
\markright{\normalfont\color{readerBlue}\bfseries 原文第 2 页\quad 正文译读}

独立图注。

\end{document}
`

test('原页正文的短末段和小标题保留在同一页，原图与单段页不受影响', () => {
  const tex = balanceReaderPages(source)
  assert.ok(tex.includes('\\widowpenalties 3 10000 10000 0'))
  assert.ok(tex.includes('\\nopagebreak[4]\\begin{samepage}\\subsection*{结论}\n\n最后一个短段落。\\par\\end{samepage}'))
  assert.equal(tex.match(/\\begin\{samepage\}/g)?.length, 1)
  assert.equal(tex.split('\n').length, source.split('\n').length)
  assert.equal(tex.slice(tex.indexOf('\\begin{document}')).split('\\clearpage')[0],
    source.slice(source.indexOf('\\begin{document}')).split('\\clearpage')[0])
  assert.deepEqual(tex.split('\\clearpage').slice(2), source.split('\\clearpage').slice(2))
  assert.equal(balanceReaderPages(tex), tex)
})

test('不触碰作者模板、已有分页规则或过长段落', () => {
  for (const other of [source.slice(source.indexOf('\\documentclass')), source.replaceAll('original.pdf', 'figure.pdf'),
    source.replace('独立图注。', '\\widowpenalties 2 9000 0'), source.replace('独立图注。', '\\begin{samepage}图注\\end{samepage}')]) {
    assert.equal(balanceReaderPages(other), other)
  }
  const long = source.replace('最后一个短段落。', '这是很长的段落。'.repeat(32))
  assert.equal(balanceReaderPages(long).includes('\\begin{samepage}'), false)
})
