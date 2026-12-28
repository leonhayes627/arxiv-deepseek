import test from 'node:test'
import assert from 'node:assert/strict'
import { layoutSource } from '../src/lib/latex/layout-source'
import { scanLatex } from '../src/lib/latex/scan'

const tex = String.raw
const panels = (row: string) => tex`\begin{figure}[t]\centering
${row}
\caption{Comparison of the two samples.}
\end{figure}`
const art = (id: string) => tex`\includegraphics*[trim={1bp 0pt 1bp 0pt},clip,width=.5\textwidth]{art/${id}.pdf}`
const left = tex`\subcaptionbox[First]{Top $\mu$ sample\label{fig:a}}{${art("l")}}`
const right = tex`\subcaptionbox[Second]{Bottom $\mu$ sample\label{fig:b}}{${art("r")}}`

test('tied panels inside a narrow figure use the column width without changing trim, captions or labels', () => {
  for (const row of [
    left + '%\n' + right, left + '\\hfill\n' + right,
    art('l') + '% joined\n  ' + art('r'),
    (art('l') + '%\n' + art('r')).replaceAll('=.5\\textwidth', '={.5\\textwidth}'),
    tex`\subfloat[First]{${art("l")}}\subfloat[Second]{${art("r")}}`,
    tex`\subfigure[First]{${art("l")}}\subfigure[Second]{${art("r")}}`,
  ]) {
    const source = panels(row)
    const result = layoutSource(source)
    assert.equal(result, source.replaceAll('\\textwidth', '\\linewidth'))
    assert.equal(layoutSource(result), result)
    assert.deepEqual(scanLatex(result).segments.map(r => r.payload), scanLatex(source).segments.map(r => r.payload))
  }
})

test('subcaptionbox can declare the width on the box itself, and row fractions need not match', () => {
  const source = panels(tex`\subcaptionbox{Left}[.45\textwidth][c]{\includegraphics[width=\linewidth]{l.pdf}}%
\subcaptionbox{Right}[.55\textwidth]{\includegraphics[width=1\linewidth]{r.pdf}}`)
  assert.equal(layoutSource(source), source.replaceAll('\\textwidth', '\\linewidth'))
  const four = panels(['a', 'b', 'c', 'd'].map(id => art(id).replace('.5', '.24')).join('%\n'))
  assert.equal(layoutSource(four), four.replaceAll('\\textwidth', '\\linewidth'))
})

test('boxed whitespace is real horizontal glue; suppress it without removing labels or changing source lines', () => {
  const item = (id: string) => tex`\subfloat[Experiment ${id}]{
  ${art(id)}
  \label{fig:${id}}
 }`
  const src = panels(item('a') + '%\n' + item('b'))
  const result = layoutSource(src)
  assert.equal(result.split('\n').length, src.split('\n').length)
  assert.equal(result.replace(/%\n|\s/g, ''), src.replaceAll('\\textwidth', '\\linewidth').replace(/%\n|\s/g, ''))
  assert.equal(layoutSource(result), result)
  assert.match(result, /\{%\n\\includegraphics/)
  assert.match(result, /\\label\{fig:b\}%\n\}/)
  for (const basis of ['\\linewidth', '\\columnwidth']) {
    const pair = (left + '%\n' + right).replaceAll('\\textwidth', basis)
      .replaceAll('{\\includegraphics', '{\n  \\includegraphics').replaceAll('.pdf}}', '.pdf}\n}')
    const actual = layoutSource(panels(pair))
    assert.ok(actual.includes(basis))
    assert.equal(actual, panels(pair).replaceAll('{\n  \\includegraphics', '{%\n\\includegraphics').replaceAll('.pdf}\n}', '.pdf}%\n}'))
  }
})

test('ordinary stacked panels, custom dimensions, manual breaks and wide floats remain untouched', () => {
  const pair = left + '%\n' + right
  for (const raw of [
    left, left + '\n' + right, left + '\n\n' + right,
    left + '\\\\\n' + right, left + '\\hspace{1em}' + right,
    left + ' ' + right, left + '\\par ' + right,
    pair.replace('.5', '.61'), pair.replaceAll('.5', '.24'),
    pair.replace('width=', 'angle=90,width='),
    pair.replace('width=', 'width=.4\\linewidth,width='),
    pair.replace('width=', 'height=1in,width='),
    pair.replace('art/l.pdf', 'art/#1.pdf'),
    pair.replace('art/l.pdf', 'art/\\name.pdf'),
    pair.replace(left, left + '\\label{fig:extra}'),
    pair.replace('width=.5\\textwidth', 'width=.5\\linewidth'),
    pair + ' Extra text.',
  ]) assert.equal(layoutSource(panels(raw)), panels(raw))

  const single = panels(pair)
  for (const sample of [
    single.replaceAll('{figure}', '{figure*}'),
    '\\begin{verbatim}\n' + single + '\n\\end{verbatim}',
    single.split('\n').map(line => '% ' + line).join('\n'),
  ]) assert.equal(layoutSource(sample), sample)
})
