import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mathNotation } from '../src/lib/latex/reader-math'
import { renderFormula } from '../src/lib/latex/render-math'
import { documentOrder } from '../src/lib/latex/document'
import { hasEnglishNote } from '../src/lib/latex/pdf-audit'
import { prepareSegments } from '../src/lib/latex/segments'
import type { Segment } from '../src/lib/types'

const tex = String.raw
const manuscript = (preamble: string, body: string, figures = '') => new Map([
  ['main.tex', '\\documentclass{article}\n' + preamble + '\n\\begin{document}\n' + body + '\n\\end{document}'],
  ['figures.tex', figures],
])
const rows = (sources: Map<string, string>, cache: Segment[] = []) =>
  documentOrder('main.tex', sources, [...prepareSegments(sources, cache, { id: '2401.12345' }, 'main.tex').values()].flat())

test('只识别本篇调用的无参数整图宏，保护路径、图号和未使用的定义', () => {
  const figure = tex`\newcommand{\demofig}{
\renewcommand{\w}{.7\linewidth}
\begin{figure*}
\includegraphics[width=\w]{figures/test-7}
\caption{\label{fig:seven}%
All of the results are compared against the reference measurements.}
\end{figure*}}`
  const body = 'Here is the first paragraph of the paper.\n\n\\demofig\n\n\\demofig'
  const definition = '\\input{figures}'
  const sources = manuscript(definition, body, figure)
  const captions = rows(sources).filter(row => row.kind === 'caption')
  assert.equal(captions.length, 1)
  const row = captions[0]
  assert.equal(row.file, 'figures.tex')
  assert.ok(row.payload.includes('reference measurements'))
  assert.ok(!/figures\/|fig:seven|width/.test(row.payload))
  assert.equal(figure.slice(row.start, row.end), row.origLatex)
  for (const unused of ['% \\demofig', '\\iffalse\n\\demofig\n\\fi',
    '\\newcommand{\\unused}{\n\\demofig\n}', '\\begin{verbatim}\n\\demofig\n\\end{verbatim}']) {
    assert.equal(rows(manuscript(definition, unused, figure)).filter(r => r.file === row.file).length, 0)
  }
  for (const ambiguous of [figure + '\n\\renewcommand{\\demofig}{}',
    figure.replace('{\\demofig}', '{\\demofig}[1]').replace('test-7', '#1')]) {
    assert.equal(rows(manuscript(definition, body, ambiguous)).filter(r => r.kind === 'caption').length, 0)
  }
})

test('提取已启用的修订正文和致谢，跳过被舍弃的草稿、路径和被本地覆盖的致谢命令', () => {
  const prologue = tex`\newcommand{\reviewed}[2][]{#2}`
  const ack = tex`\acks{We thank all reviewers for their detailed feedback.}`
  const usage = tex`\reviewed[Discard this older draft.]{This revision describes a different method.}`
  const text = rows(manuscript(prologue, ack + '\n\n' + usage)).map(r => r.payload).join(' ')
  assert.match(text, /thank all reviewers/)
  assert.match(text, /revision describes/)
  assert.doesNotMatch(text, /older draft/)
  const hidden = rows(manuscript(tex`\newcommand{\acks}[1]{\includegraphics{#1}}`, ack))
  assert.ok(!hidden.some(row => row.payload.includes('reviewers')))
})

test('已校对的旧段落仍能匹配被整体保护的修订命令', () => {
  const src = manuscript(tex`\newcommand{\revision}[2][]{#2}`, tex`An example with \revision[old]{a revised phrase} and other details.`)
  const [current] = rows(src)
  assert.match(current.payload, /a revised phrase/)
  const saved: Segment = { ...current, reviewed: true, status: 'done',
    tokens: [{ raw: tex`\revision[old]{a revised phrase}`, display: '', kind: 'cmd' }],
    payload: 'An example with ⟦0⟧ and other details.', zhPayload: '一个含有⟦0⟧和其他细节的例子。' }
  const [restored] = rows(src, [saved])
  assert.ok(restored.reviewed)
  assert.equal(restored.zhPayload, saved.zhPayload)
})

test('Python 文档字符串中的说明保留原样，同页独立英文注释仍能报告', () => {
  const block = (s: string) => '<block>' + s.split(' ').map(w => '<word>' + w + '</word>').join('') + '</block>'
  const begin = block('def example(s): &quot;&quot;&quot; This is an example.')
  const note = block('Note: You should keep the order of words and blank spaces in the sentence.')
  assert.ok(hasEnglishNote(note))
  assert.ok(!hasEnglishNote(begin + note))
  assert.ok(hasEnglishNote(begin + note + block('&quot;&quot;&quot;') + note))
})

test('阅读器按声明解析可选微分阶数及带尺寸的成对定界符', () => {
  const resolve = mathNotation([tex`\renewcommand{\d}[2][]{d^{#1}{#2}}
\DeclarePairedDelimiter\squarebracket{[}{]}
\def\brackets{\@ifnextchar[{\squarebracket}{\squarebracket*}}`])
  const value = resolve(tex`\brackets[\Big]{\d[2]{x}}\brackets{\d{y}}`)
  assert.ok(value.includes('d^{2}{x}') && value.includes('d^{}{y}'))
  assert.equal(value.split('\\left[').length, 3)
  assert.doesNotThrow(() => renderFormula(value, true))
  assert.equal(resolve(tex`\d[\input{bad}]{y}`), tex`\d[\input{bad}]{y}`)
  const bad = mathNotation([tex`\def\brackets{\@ifnextchar[{\a}{\b*}}`])
  assert.equal(bad(tex`\brackets{y}`), tex`\brackets{y}`)
})

test('行间公式保留数学换行和多行说明，物理单位仅按原宏含义处理', () => {
  const resolve = mathNotation([tex`\def\muK{\ifmmode \,\mu$K$\else \,$\mu$\hbox{K}\fi}
\newcommand{\Remove}[1]{{}}`])
  const value = resolve(tex`\begin{aligned}a&=1\\b&=2\end{aligned}\linebreak
\text{\parbox{5cm}{\begin{flushleft}Example\\second line\end{flushleft}}}\,10\muK^2`)
  assert.ok(value.includes(tex`\\b&=2`) && value.includes('Example second line') && value.includes('\\mu\\mathrm{K}'))
  assert.doesNotThrow(() => renderFormula(value, true))
  assert.equal(resolve(tex`\Remove{10}`), tex`\Remove{10}`)
  assert.ok(!resolve(tex`\Remove{+}\sum_i x_i`).includes('Remove'))
})
