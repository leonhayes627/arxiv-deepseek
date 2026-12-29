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

test('仅在原页译读中按行对齐文字表，原页、文字、数学符号和行号不变', () => {
  const sep = '\\(\\vert\\)'
  const line = (cells: string[]) => cells.join(' ' + sep + ' ')
  const rows = [line(['步骤', '输入', '处理', '输出']),
    line(['准备', '原始文件', '样本 \\(\\rightarrow\\) 集合', '样本集']),
    line(['分组', '样本集', '按日期排序', '时间序列'])]
  const basic = source.replace('第一段正文。', rows.join('\n\n'))
  const aligned = balanceReaderPages(basic)
  assert.equal(aligned.match(/\\parbox\[t\]/g)?.length, 12)
  assert.equal(aligned.split('\n').length, basic.split('\n').length)
  assert.equal(aligned.split(sep).length, 1)
  assert.ok(aligned.includes('样本 \\(\\rightarrow\\) 集合'))
  assert.equal(aligned.match(/\\includegraphics/g)?.length, 2)
  assert.equal(balanceReaderPages(aligned), aligned)
  assert.equal(balanceReaderPages(basic.slice(basic.indexOf('\\documentclass'))).includes('\\parbox'), false)
  for (const other of [
    basic.replace('准备', 'ABC'.repeat(10)),
    basic.replace('按日期排序', '这是很长的段落。'.repeat(40)),
    basic.replace('处理', '\\texttt{code}'),
    basic.replace('输出', ''),
    basic.replace(rows[1], '整行无法识别。'),
    basic.replace('分组', line(['类别', '分组'])),
  ]) {
    const result = balanceReaderPages(other)
    assert.ok(!result.includes('\\parbox') && result.includes(sep))
  }
})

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
