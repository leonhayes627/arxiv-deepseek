import test from 'node:test'
import assert from 'node:assert/strict'
import { documentOrder, inputExists } from '../src/lib/latex/document'
import { activeSource, collectFileInputs, inactiveRanges, readInput } from '../src/lib/latex/inputs'
import { prepareSegments } from '../src/lib/latex/segments'

const tex = String.raw
const main = (text: string, preamble = '') =>
  '\\documentclass{article}\n' + preamble + '\n\\begin{document}\n' + text + '\n\\end{document}'
const prose = (key: string) => 'Record ' + key + ' describes the experimental method.\n\n'

function scan(files: Record<string, string>, root = 'main.tex') {
  const sources = new Map(Object.entries(files))
  const byFile = prepareSegments(sources, [], { id: 'test' }, root)
  const ordered = documentOrder(root, sources, [...byFile.values()].reverse().flat())
  const text = ordered.map(r => r.payload).join(' ')
  const records = [...text.matchAll(/Record ([A-Z][a-z]+)/g)].map(m => m[1])
  return { ordered, text, records }
}

test('导入位置嵌入章节，子导入沿用目录，忽略同名草稿及模板', () => {
  const { records } = scan({
    'main.tex': main(prose('Start') + tex`\import{sec/}{method}` + '\n' + prose('Finish')),
    'method.tex': prose('Wrong'), 'local.tex': prose('Wrong'), 'sample.tex': prose('Sample'),
    'sec/deep/detail.tex': prose('Detail'),
    'sec/local.tex': prose('Local'),
    'sec/method.tex': prose('Method') + tex`\subimport{deep/}{detail}
\input{local}`,
  })
  assert.deepEqual(records, ['Start', 'Method', 'Detail', 'Local', 'Finish'])
})

test('章节选择只控制 include，不阻止 input，别名与引用环只访问一次', () => {
  const { records } = scan({
    'main.tex': main(tex`\include{draft}
\include{kept}
\input{always}
\input{./always.tex}
\subfile{last}`, tex`\includeonly{kept}`),
    'draft.tex': prose('Draft'), 'kept.tex': prose('Kept'),
    'always.tex': prose('Always') + tex`\input{main}`, 'last.tex': prose('Last'),
  })
  assert.deepEqual(records, ['Kept', 'Always', 'Last'])
  assert.deepEqual(scan({
    'main.tex': main(tex`\include{draft}\input{kept}`, tex`\includeonly{}`), 'kept.tex': prose('Kept'), 'draft.tex': prose('Draft'),
  }).records, ['Kept'])
})

test('裸文件名、引号、换行及注释后的路径不进入待译文本', () => {
  const { records, text } = scan({
    'main.tex': main(tex`\input sections/method.tex
Record Next describes the next section.

\input "sections/long file.tex"
\input{"sections/another file.tex"}
\input% a comment
  {sections/final}
\includefrom*{sections/}{extra}`),
    'sections/method.tex': prose('Method'), 'sections/long file.tex': prose('Long'),
    'sections/another file.tex': prose('Another'), 'sections/final.tex': prose('Final'),
    'sections/extra.tex': prose('Extra'), 'example.tex': prose('Unused'),
  })
  assert.deepEqual(records, ['Method', 'Next', 'Long', 'Another', 'Final', 'Extra'])
  assert.doesNotMatch(text, /sections|\.tex|long file|another file/)
  for (const input of [tex`\input file.tex`, tex`\input "long name.tex"`, tex`\import {dir/} {file.tex}`, tex`\subfile {a}`]) {
    assert.equal(readInput(input + ' next words', 0)?.end, input.length)
  }
})

test('不从命令前缀、未调用的定义、示例代码或文件结尾之后提取输入', () => {
  const text = tex`\newcommand{\ignored}{\input{draft}}
\def\discard#1{\input{#1}}
\begin{document}
\includegraphics{image}
\inputminted{python}{test.py}
\string\input{literal}
\verb|\input{verbatim}|
% \input{comment}
\begin{lstlisting}
\input{example}
\end{lstlisting}
\input{chapter}
\end{document}
\input{postscript}`
  assert.deepEqual(collectFileInputs(text).map(r => r.target), ['chapter'])
  assert.deepEqual(scan({
    'main.tex': text, 'chapter.tex': prose('Chapter') + '\\endinput\n' + prose('Tail') + '\\input{draft}',
    'graphics.tex': prose('Graphics'), 'minted.tex': prose('Minted'), 'draft.tex': prose('Draft'),
  }).records, ['Chapter'])
})

test('静态分支保留字节位置与换行，关闭分支的文本和结束标记均不生效', () => {
  const text = tex`\iffalse
Record Hidden describes a draft.
\end{document}\endinput
\input{draft}
\else
Record Actual describes the visible paragraph.
\iftrue\input{method}\else\input{draft}\fi
\fi
Record Final describes the ending.`
  const visible = activeSource(text)
  assert.equal(visible.length, text.length)
  assert.equal(visible.indexOf('Actual'), text.indexOf('Actual'))
  assert.equal(visible.split('\n').length, text.split('\n').length)
  assert.doesNotMatch(visible, /draft|Hidden|endinput|end\{document/)
  assert.deepEqual(scan({ 'main.tex': main(text), 'method.tex': prose('Method'), 'draft.tex': prose('Draft') }).records,
    ['Actual', 'Method', 'Final'])
  for (const uncertain of [tex`\iffalse Unclosed conditional`, tex`\iffalse\ifcustom A\else B\fi\fi`,
    tex`\newcommand{\sample}{\iffalse xyz\fi}`, tex`\ifunknown A\else B\fi`]) {
    assert.deepEqual(inactiveRanges(uncertain), [])
  }
  assert.match(activeSource('before\\endinput still on the same line\nnext line'), /before\s+still on the same line\s*$/)
})

test('文件存在性只判断可信源码，实际选择的前置正文先于载入章节', () => {
  const files = {
    'paper/main.tex': main(tex`\InputIfFileExists{method.tex}{Record Before describes the method.}{Record Missing is not visible.}
\IfFileExists{absent.tex}{\input{draft}}{\input{fallback}}`),
    'method.tex': prose('Wrong'), 'paper/method.tex': prose('Method'),
    'paper/draft.tex': prose('Draft'), 'paper/fallback.tex': prose('Fallback'),
  }
  const exists = inputExists(new Map(Object.entries(files)), 'paper/main.tex', 'paper/main.tex')
  assert.equal(exists('method.tex'), true)
  assert.equal(exists('absent.tex'), false)
  for (const unknown of ['class.cls', 'journal.sty', 'poster.png', '\\dir/x.tex', '../../outside.tex']) {
    assert.equal(exists(unknown), undefined)
  }
  assert.deepEqual(scan(files, 'paper/main.tex').records, ['Before', 'Method', 'Fallback'])
})

test('仅调用实际输入宏，简单目录宏和参数可定位章节，无法解析时保留候选', () => {
  const grouped = {
    'main.tex': main(tex`\input{\folder/first}
\load{last}`, tex`\input{preamble}`),
    'draft.tex': prose('Draft'), 'sec/last.tex': prose('Last'), 'sec/first.tex': prose('First'),
    'preamble.tex': tex`\newcommand{\folder}{sec}
\newcommand{\load}[1]{\input{sec/#1}}
\newcommand{\unused}[1]{\input{\dir/#1}}`,
  }
  assert.deepEqual(scan(grouped).records, ['First', 'Last'])
  assert.deepEqual(scan({ 'main.tex': main(tex`\input{\unknown}`), 'a.tex': prose('Candidate') }).records, ['Candidate'])
  assert.deepEqual(scan({ 'main.tex': main(tex`\input{\jobname.bbl}`), 'draft.tex': prose('Draft') }).records, [])
})

test('多层条件、损坏的路径、展开循环与深层文件树均能有界处理', { timeout: 10000 }, () => {
  const nested = '\\IfFileExists{x.tex}{'.repeat(3000) + 'visible' + '}{draft}'.repeat(3000)
  assert.equal(activeSource(nested, () => true).trim(), 'visible')
  assert.equal(collectFileInputs('\\input{'.repeat(4000)).length, 0)
  const cycle = collectFileInputs(tex`\def\p{\p\p\p\p}\input{\p/file}`)
  assert.equal(cycle[0]?.dynamic, true)
  assert.ok(cycle[0].target.length < 100)
  const huge = collectFileInputs('\\def\\p#1{\\input{' + '#1'.repeat(1500) + '}}\\p{' + 'a'.repeat(2048) + '}')
  assert.ok(huge.length === 1 && huge[0].dynamic && huge[0].target.length <= 4096)
  const sources = new Map<string, string>()
  for (let i = 0; i < 6000; i++) sources.set(i + '.tex', 'Body.\\input{' + (i + 1) + '}')
  const rows = [...sources.keys()].map(file => ({ file, start: 0 }))
  assert.deepEqual(documentOrder('0.tex', sources, [...rows].reverse()), rows)
})

test('同一个静态宏被重复调用不会扩大翻译范围', () => {
  const sources = new Map([
    ['main.tex', '\\def\\load{\\input{chapters/important/actual/chapter}}\n' + '\\load '.repeat(3000)],
    ['chapters/important/actual/chapter.tex', prose('Method')], ['draft.tex', prose('Draft')],
  ])
  const rows = [...sources.keys()].map(file => ({ file, start: 0 }))
  assert.deepEqual(documentOrder('main.tex', sources, rows), rows.slice(0, 2))
  const paths = collectFileInputs(tex`\def\folder{chapters/}\input{\folder method}`)
  assert.equal(paths[0].target, 'chapters/method')
})
