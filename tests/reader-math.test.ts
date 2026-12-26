import assert from 'node:assert/strict'
import test from 'node:test'
import katex from 'katex'
import { readerDisplays } from '../src/lib/reader'
import { prepareSegments } from '../src/lib/latex/segments'
import { validateDocument } from '../src/lib/latex/validate'

function read(source: string) {
  const files = new Map([['body.tex', source]])
  const segments = prepareSegments(files, [], { id: '2101.00001' }, 'body.tex').get('body.tex')!
  const displays = readerDisplays(files, segments)
  return { segments, displays: displays.map(row => row.tokens[0].raw) }
}

test('独立公式、分组公式与对齐公式在阅读器中可渲染且不会单独送翻译', () => {
  const { segments, displays } = read(String.raw`
\[x_1 \le y\]

$$z^2=1$$

\begin{subequations}
\begin{alignat}{2}
x &= y & \quad z &= 2\\
u &= v & a &= b \notag
\end{alignat}
\begin{equation}p=q\label{eq:a}\end{equation}
\end{subequations}
\begin{flalign*}
a&=b &&\\
c&=d &&
\end{flalign*}
\begin{multline}
x_1+x_2\\
+x_3
\end{multline}
% \[a=b\]
\begin{verbatim}
$$ignored$$
\end{verbatim}
`)
  assert.equal(segments.length, 0)
  assert.equal(displays.length, 6)
  assert.ok(displays[2].includes('\\begin{alignedat}{2}'))
  assert.ok(displays[4].includes('aligned'))
  for (const display of displays) {
    assert.doesNotMatch(display, /notag|label|ignored/)
    assert.doesNotThrow(() => katex.renderToString(display.slice(2, -2), { displayMode: true, throwOnError: true }))
  }
})

test('与正文同段的公式仅出现一次，子文件纯公式也可读', () => {
  const { segments, displays } = read(String.raw`Our method uses \[x^2\] and $$y^2$$ as regularizers.`)
  assert.equal(segments[0].tokens.filter(t => t.kind === 'math').length, 2)
  assert.equal(displays.length, 0)
  assert.deepEqual(read('\\[a=b\\]').displays, ['\\[a=b\\]'])
})

test('结构检查识别宏参数中的裸 begin，仍然会发现真正未闭合的分组', () => {
  assert.deepEqual(validateDocument('\\in@{\\begin}{#1}\n\\begin{figure}a\\end{figure}'), [])
  assert.ok(validateDocument('\\begin{figure}{caption\\end{figure}').some(x => x.kind === 'brace'))
})
