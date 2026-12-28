import assert from 'node:assert/strict'
import test from 'node:test'
import { assembleWithMap } from '../src/lib/latex/assemble'
import { prepareSegments } from '../src/lib/latex/segments'
import { scanLatex } from '../src/lib/latex/scan'
import { sanitizePreamble } from '../src/lib/latex/preamble'
import { restorePayload } from '../src/lib/latex/restore'

const tex = String.raw

test('子图说明取最后一个可选标题，图片、短目录名与路径均留在原位', () => {
  const source = tex`\begin{figure}
  % \subfloat[A hidden caption]{\includegraphics{hidden}}
  \subfloat[List entry][This is the first panel with $x$ and \cite{book}.]%
    {\includegraphics[width=.5\linewidth]{graph/first.pdf}\label{fig:first}}
  \subfigure[Second plot with a \textbf{key feature}.]{\includegraphics{second.png}}
  \subfloat[]{\includegraphics{blank.jpg}}
  \subtable[The measured results.]{\begin{tabular}{cl}A&B\end{tabular}}
  \subcaptionbox[Short]{Explanation of the map.}[.35\linewidth][c]{\includegraphics{map}}
  \caption{Performance of the system.}
  \end{figure}`
  const rows = prepareSegments(new Map([['root.tex', source]]), [], { id: 'test' }, 'root.tex').get('root.tex')!
  assert.equal(rows.length, 5)
  assert.equal(rows.filter(row => row.optionalCaption).length, 3)
  assert.ok(rows.every(row => row.kind === 'caption'))
  assert.ok(rows.every(row => !/hidden|List entry|\.png|\.pdf|\.jpg|Short|linewidth|fig:first/.test(row.payload)))
  assert.deepEqual(rows[0].tokens.map(t => t.raw), ['$x$', '\\cite{book}'])
  const row = rows[0]
  row.zhPayload = '这是带有 [标识]、⟦0⟧ 和 ⟦1⟧ 的第一幅图。'
  row.zhLatex = restorePayload(row.zhPayload, row.tokens, row.origLatex).latex
  row.status = 'done'
  const written = assembleWithMap(source, rows).text
  assert.equal(written, source.replace(row.origLatex!, '{' + row.zhLatex + '}'))
  assert.equal(scanLatex(written).segments.filter(s => s.kind === 'caption').length, 4)
  row.status = 'fallback'
  assert.equal(assembleWithMap(source, rows).text, source)
})

test('容器内只读取真实表题，框内 minipage 保留代码和宽度并读取正文与算式', () => {
  const src = tex`\parbox[t][6cm][c]{5in}{
    \caption{{\rm A measurement.} The time required for $n$ samples.}\label{tbl:time}
    \includegraphics[width=.75\linewidth]{timing}
  }
  \framebox{\begin{minipage}{.9\textwidth}
    \begin{center}\textsc{Algorithm for a given matrix}\end{center}
    \textit{Compute a decomposition of $\mathbf{A}$.}
    \begin{verbatim}
      preserve_this_code = "English code"
    \end{verbatim}
    \begin{tabbing}
      \hspace{5mm} \= \kill
      \anum{1} \>Draw a random vector $x$.\\
    \end{tabbing}
  \end{minipage}}
  \parbox{10em}{Author affiliation}
  \begin{verbatim}\subfloat[Mock data]{image}\end{verbatim}`
  const rows = scanLatex(src).segments
  const payload = rows.map(r => r.payload).join('\n')
  assert.equal(rows[0].kind, 'caption')
  assert.match(payload, /A measurement/)
  assert.match(payload, /The time required/)
  assert.match(payload, /Algorithm for a given matrix/)
  assert.match(payload, /Compute a decomposition/)
  assert.match(payload, /Draw a random vector/)
  assert.doesNotMatch(payload, /Author affiliation|preserve_this_code|textwidth|timing|hspace|Mock data|tbl:time|\.9|5in/)
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].end <= rows[i].start)
})

test('显式 px 间距和图片尺寸仅转换有效的排版长度，保留注释、样例及网页片段', () => {
  const text = tex`\vspace{-10px} \hspace*{ .2 px }
  % \vspace{-15px}
  \begin{verbatim}\vspace{12px}\end{verbatim}
  \includegraphics[width=42px]{source.png}
  % \includegraphics[width=55px]{comment.png}
  \verb|\includegraphics[width=18px]{example.png}|
  \includegraphics[width=\linewidth]{source-42px.png}
  \newcommand{\csslength}{18px}
  width: 16px`
  assert.equal(sanitizePreamble(text).tex, text.replace('-10px', '-10bp').replace('.2 px', '.2 bp')
    .replace('width=42px', tex`width=\ArxivZhGraphicPx{42}`))
})
