import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareSegments } from '../src/lib/latex/segments'
import { scanLatex } from '../src/lib/latex/scan'
import { documentOrder, inputExists } from '../src/lib/latex/document'
import { matchLocalScan } from '../src/lib/latex/cache-match'
import { assembleWithMap } from '../src/lib/latex/assemble'

const tex = String.raw
const main = 'main.tex'
const preamble = tex`\documentclass{article}
\usepackage{etoolbox}
\newtoggle{published}
\toggletrue{published}
\newtoggle{workshop}
\togglefalse{workshop}`

function read(files: Map<string, string>) {
  const fresh = prepareSegments(files, [], { id: '2401.00001' }, main)
  return documentOrder(main, files, [...fresh.values()].flat())
}

test('an isolated framed paragraph is selectable and can be added to an existing paper without losing the preceding text', () => {
  const src = tex`The apparatus was tested twice.

\fbox{
\parbox{0.8\textwidth}{
Q.\ Can we obtain the same result with a smaller sample?}}

We return to this question in the next section.`
  const files = new Map([[main, src]])
  const rows = read(files)
  assert.equal(rows.length, 3)
  assert.equal(rows[1].line, 5)
  assert.equal(rows[1].kind, 'para')
  assert.equal(rows[1].payload, 'Can we obtain the same result with a smaller sample?')
  assert.deepEqual(matchLocalScan([rows[0], rows[2]], rows, files), { added: 1, removed: 0 })
  const translated = assembleWithMap(src, [{ ...rows[1], status: 'done', zhLatex: '小样本也能得到相同结果吗？' }])
  assert.equal(translated.text, src.replace(rows[1].payload, '小样本也能得到相同结果吗？'))

  const styled = tex`\framebox{\parbox[t]{7cm}{\small The measured \emph{speed} is $u$ in \eqref{eq:velocity}.}}`
  assert.deepEqual(scanLatex(styled).segments[0].tokens.map(t => t.raw), [tex`\emph{`, '}', '$u$', tex`\eqref{eq:velocity}`])
})

test('framed examples, graphics, prompts and non-static widths remain opaque', () => {
  for (const text of [
    tex`\parbox{\linewidth}{Write the response as a short sentence.}`,
    tex`\parbox{\linewidth}{System: Always give the answer in this format.}`,
    tex`\parbox{\linewidth}{Which answer is correct for the given example?}`,
    tex`\parbox{.7\linewidth}{\includegraphics{the name of an image.png}}`,
    tex`\parbox{.7\linewidth}{Read the field \texttt{api_call} in the file.}`,
    tex`\parbox{\dynamic}{The result can be obtained by induction.}`,
    tex`\parbox{6cm}{The result can be obtained by induction.}Extra copy.`,
  ]) {
    assert.deepEqual(scanLatex('\\fbox{' + text + '}').segments, [])
  }
})

test('a single static etoolbox flag applies to text and input files throughout a paper', () => {
  const files = new Map([
    [main, tex`${preamble}
\begin{document}
The first paragraph.
\iftoggle{published} % packaged version
  {\input{methods}}
  {\input{checklist}}
\iftoggle{published}{}{\input{notes}}
The last paragraph.
\end{document}`],
    ['methods.tex', tex`\iftoggle{published}{Published measurements.}{An unpublished draft.}
\iftoggle{workshop}{Workshop only.}{The complete version.}
\iftoggle{published}{\iftoggle{workshop}{Hidden inner draft.}{Nested text.}}{Hidden outer draft.}`],
    ['notes.tex', 'Notes for the editors.'],
    ['checklist.tex', 'A special checklist for reviewers.'],
  ])
  const rows = read(files)
  assert.deepEqual(rows.map(s => s.payload), [
    'The first paragraph.', 'Published measurements.', 'The complete version.', 'Nested text.', 'The last paragraph.',
  ])
  assert.deepEqual(rows.map(s => files.get(s.file)!.slice(s.start, s.end).trim()), rows.map(s => s.payload))
})

test('ambiguous or reassigned flags do not authorize hiding included files', () => {
  const body = tex`\begin{document}
\iftoggle{published}{\input{released}}{\input{draft}}
\end{document}`
  for (const header of [
    preamble + tex`\togglefalse{published}`,
    preamble + tex`\newcommand{\switch}{\settoggle{published}{false}}`,
    preamble + tex`\togglefalse{\key}`,
    preamble + tex`\csname togglefalse\endcsname{published}`,
    preamble + tex`\renewcommand{\iftoggle}[3]{#3}`,
    preamble.replace('\\newtoggle{published}', '\\iffalse\\newtoggle{published}').replace('\\toggletrue{published}', '\\toggletrue{published}\\fi'),
    preamble.replace('etoolbox', 'graphicx'),
  ]) {
    const files = new Map([[main, header + '\n' + body], ['released.tex', 'Published version.'], ['draft.tex', 'Draft version.']])
    assert.deepEqual(read(files).map(s => s.file), ['released.tex', 'draft.tex'])
  }
  const sources = new Map([[main, preamble + '\n' + body], ['appendix.tex', tex`\togglefalse{published}`]])
  assert.equal(inputExists(sources, main, main).toggles?.has('published'), false)
})

test('empty inactive branches and identical float openers do not split old paragraph boundaries', () => {
  const input = tex`The first expression is simplified.
\iftoggle{workshop}{}{The second expression is unchanged.}

The observations are compared here.
\iftoggle{published}{\begin{figure}[h]} {\begin{figure}[h]}
\caption{Comparisons across regions.}\end{figure}`
  const files = new Map([[main, preamble], ['article.tex', input]])
  const old = scanLatex(input).segments
  const fresh = scanLatex(input, false, undefined, undefined, 0, inputExists(files, main, 'article.tex')).segments
  assert.deepEqual(fresh, old)
})
