import assert from 'node:assert/strict'
import test from 'node:test'
import { layoutSource } from '../src/lib/latex/layout-source'
import { fillLayoutSample } from '../src/lib/latex/sample'
import { prepareSegments } from '../src/lib/latex/segments'
import { needsTranslation } from '../src/lib/translation-selection'

const table = String.raw`\begin{center}
\begin{longtable}{ll}
A&B\\
\end{longtable}
\end{center}`
const heading = '\\subsection{图文数据与\\textbf{视频}}\\label{datasets}'
const child = '\\subsubsection{数据集甲}\n\\label{d:1}'
const page = '\\newpage'
const guard = '\\ifdim\\pagetotal>2\\baselineskip\\relax\\newpage\\fi'
const doc = [table, heading, page, child, table].join('\n\n')

test('两张长表之间的节标题和下级标题一起分页，保持换行、标签、注释和表格内容', () => {
  const before = doc.replace(page, '% 资料表换页\n' + page + ' % 保留注释')
  const after = layoutSource(before)
  assert.equal(after, before.replace(page, '').replace(heading, guard + heading))
  assert.equal(after.split('\n').length, before.split('\n').length)
  assert.equal(layoutSource(after), after)
  const simplified = doc.replaceAll('\\begin{center}\n', '').replaceAll('\n\\end{center}', '')
    .replaceAll('subsection', 'section')
  assert.ok(layoutSource(simplified).includes(guard + '\\section'))
  const continuation = [table, page, child, table].join('\n')
  assert.equal(layoutSource(continuation), continuation.replace(page, guard))
})

test('不移动含正文、额外图表、同级标题或手动清空浮动体的分页，不干预代码和宏定义', () => {
  for (const text of [
    doc.replace(heading, heading + '\n这一节包含独立的说明。'),
    doc.replace(page, '\\clearpage'),
    doc.replace(page, '\\begin{figure}a\\end{figure}' + page),
    doc.replace(page, '\\begin{verbatim}\nThis is code\n\\end{verbatim}\n' + page),
    doc.replace(child, '\\subsection{独立标题}'),
    doc.replace(table, '\\noindent Text.'),
    doc.replace(child + '\n\n' + table, child + '\n正文'),
    '\\iffalse\n' + doc + '\n\\fi',
    '\\newcommand{\\example}{\n' + doc + '\n}',
    '\\begin{verbatim}\n' + doc + '\n\\end{verbatim}',
  ]) assert.equal(layoutSource(text), text)
})

test('长表问句在试排时也占用中文宽度，型号、命令和独立公式不受影响', () => {
  const questions = ['Which samples were used for the test? How were they chosen?',
    'Is there a way to validate/clean/compare user data?', 'Any other questions?']
  const source = [
    '\\begin{longtable}{ll}', ...questions.map(q => q + ' & $1 + 2 = 3$ \\\\'),
    'GPT-2 & \\texttt{load(x)} \\\\', '\\end{longtable}',
  ].join('\n')
  for (const profile of ['normal', 'long'] as const) {
    const rows = prepareSegments(new Map([['a.tex', source]]), [], { id: 'test' }, 'a.tex').get('a.tex')!
    const candidates = rows.filter(r => questions.includes(r.payload))
    assert.equal(candidates.length, 3)
    assert.ok(candidates.every(needsTranslation))
    fillLayoutSample(rows, profile)
    assert.ok(candidates.every(r => r.zhPayload?.includes('？')))
    assert.ok(rows.filter(r => !candidates.includes(r)).every(r => !r.zhPayload))
  }
})
