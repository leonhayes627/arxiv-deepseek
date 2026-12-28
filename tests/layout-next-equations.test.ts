import assert from 'node:assert/strict'
import test from 'node:test'
import katex from 'katex'
import { readerDisplays } from '../src/lib/reader'
import { prepareSegments } from '../src/lib/latex/segments'
import { scanLatex } from '../src/lib/latex/scan'
import { matchLocalScan } from '../src/lib/latex/cache-match'
import { assembleWithMap } from '../src/lib/latex/assemble'
import { fillLayoutSample } from '../src/lib/latex/sample'

const tex = String.raw
const file = 'equations.tex'
function read(src: string) {
  const files = new Map([[file, src]])
  const rows = prepareSegments(files, [], { id: '2401.00001' }, file).get(file)!
  return { files, rows, displays: readerDisplays(files, rows, file) }
}

test('subequations is a numbering scope with translatable prose, not an opaque single formula', () => {
  const src = tex`We start with the observations.
\begin{subequations}\label{eq:all}
The first equality follows directly from the boundary.
\begin{equation}x=2z\label{eq:first}\end{equation}
The remaining two terms obey the same constraint.
\begin{align}
  y&=2x\label{eq:second}\\
  \intertext{where $x>0$ follows from \eqref{eq:first}.}
  z&=3y\label{eq:third}\\
  \shortintertext{The last operation gives}
  w&=5z\label{eq:last}
\end{align}
\end{subequations}
This completes the proof.`
  const { files, rows, displays } = read(src)
  assert.deepEqual(rows.map(s => [s.line, s.payload]), [
    [1, 'We start with the observations.'],
    [3, 'The first equality follows directly from the boundary.'],
    [5, 'The remaining two terms obey the same constraint.'],
    [8, 'where ⟦0⟧ follows from ⟦1⟧.'],
    [10, 'The last operation gives'],
    [14, 'This completes the proof.'],
  ])
  assert.deepEqual(rows[3].tokens.map(t => t.raw), ['$x>0$', tex`\eqref{eq:first}`])
  assert.deepEqual(displays.map(s => s.equationLabels), [['eq:first'], ['eq:second'], ['eq:third'], ['eq:last']])
  assert.deepEqual([...rows, ...displays].sort((a, b) => a.start - b.start).map(s => s.id < 0 ? 'm' : 'p'),
    ['p', 'p', 'm', 'p', 'm', 'p', 'm', 'p', 'm', 'p'])
  assert.deepEqual(matchLocalScan([rows[0], rows.at(-1)!], rows, files), { added: 4, removed: 0 })
  assert.equal(matchLocalScan([rows[0]], rows, files), undefined)
  for (const profile of ['normal', 'long'] as const) {
    const translated = structuredClone(rows)
    fillLayoutSample(translated, profile)
    const sample = assembleWithMap(src, translated).text
    for (const line of src.split('\n').filter(s => /\\(?:begin|end|label)\b/.test(s))) assert.ok(sample.includes(line))
    assert.match(sample, /\\intertext\{.*\$x>0\$.*\\eqref\{eq:first\}.*\}/)
    assert.match(sample, /\\shortintertext\{\p{Script=Han}/u)
  }
})

test('each alignat line retains the column count for the formula reader; comments, labels and separators remain in TeX', () => {
  const src = tex`\begin{alignat*}{2}
  x &= y &\quad u &= v \\*[2pt]
  % \intertext{Do not translate this comment.}
  \intertext % explanatory text
  {The second line has opposite signs.}
  x &= -y &\quad u &= -v
\end{alignat*}`
  const { files, rows, displays } = read(src)
  assert.deepEqual(rows.map(s => s.payload), ['The second line has opposite signs.'])
  assert.equal(rows[0].line, 5)
  assert.equal(displays.length, 2)
  for (const display of displays) {
    const raw = display.tokens[0].raw
    assert.match(raw, /\\begin\{alignedat\}\{2\}/)
    assert.doesNotMatch(raw, /intertext|Do not translate|2pt/)
    assert.doesNotThrow(() => katex.renderToString(raw.slice(2, -2), { displayMode: true, throwOnError: true }))
  }
  assert.deepEqual(matchLocalScan([], rows, files), { added: 1, removed: 0 })
  assert.equal(assembleWithMap(src, [{ ...rows[0], status: 'done', zhLatex: '第二行的符号相反。' }]).text,
    src.replace(rows[0].payload, '第二行的符号相反。'))
})

test('nested and literal commands cannot expose formula syntax, macros or inactive examples', () => {
  for (const snippet of [
    tex`\text{\intertext{A nested token is not a paragraph.}}`,
    tex`\begin{array}{c}\intertext{A nested display.}\end{array}`,
    tex`\def\intertext#1{This is a definition.}`,
    tex`\iffalse\intertext{The disabled draft.}\fi`,
    tex`\intertext{An unfinished argument`,
    tex`\\intertext{Literal name.}`,
  ]) {
    const src = tex`\begin{align}
    a&=b ${snippet}
    \end{align}
    Only this sentence should be translated.`
    assert.deepEqual(scanLatex(src).segments.map(s => s.payload), ['Only this sentence should be translated.'])
  }
})
