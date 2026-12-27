import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assembleWithMap } from '../src/lib/latex/assemble'
import { matchLocalScan } from '../src/lib/latex/cache-match'
import { fillLayoutSample } from '../src/lib/latex/sample'
import { collectMacroSpecs, scanLatex } from '../src/lib/latex/scan'
import { prepareSegments } from '../src/lib/latex/segments'
import { readSpanningCell } from '../src/lib/latex/table-content'

const tex = String.raw
const panel = tex`\newcommand{\specimen}[4]{%
  \includegraphics[width=\linewidth]{#1}\\[-.3mm]
  \begin{minipage}{.3\linewidth}A\end{minipage}\\
  {\small\bfseries #2}\\[1pt]
  {\small\textcolor{gray}{\texttt{#3}}}\\[-.2mm]
  {\scriptsize #4}}`
const call = tex`\specimen{plots/region_3.pdf}{(b)~Ice crystal growth}{ice\_grid}{Larger grains at $x_i=2$.}`
const words = 'Darker regions indicate a smaller fraction of reflected light.'
const box = tex`\multicolumn{3}{c}{\parbox{.92\linewidth}{\centering\scriptsize
  ` + words + '}}'

test('only standalone heading and observation parameters become captions, with the panel key outside', () => {
  const source = tex`\begin{figure}
  ` + call + tex`
  \caption{Independent measurements.}
\end{figure}`
  const rows = scanLatex(source, false, undefined, collectMacroSpecs([panel])).segments
  assert.deepEqual(rows.map(row => [row.kind, source.slice(row.start, row.end)]), [
    ['caption', 'Ice crystal growth'], ['caption', 'Larger grains at $x_i=2$.'],
    ['caption', '\\caption{Independent measurements.}'],
  ])
  assert.equal(rows[1].tokens[0].raw, '$x_i=2$')
  assert.doesNotMatch(rows.map(row => row.payload).join(' '), /region|grid|x_i|\(b\)/)
  assert.equal(rows[0].line, 2)
})

test('a different argument order and optional argument do not turn a graphic filename into prose', () => {
  const defs = tex`\newcommand{\plate}[4][.8]{\centering\includegraphics[width=#1\linewidth]{assets/#3.png}\par
    {\footnotesize\itshape #2}\par
    {\small #4}}`
  const input = tex`\plate[.7]{(iv) Deep ocean cooling}{polar_station}{Measured at several depths}`
  assert.deepEqual(scanLatex(input, false, undefined, collectMacroSpecs([defs])).segments.map(r => r.payload),
    ['Deep ocean cooling', 'Measured at several depths'])
})

test('redefined image macros expose only headings shared by both declarations', () => {
  const first = '\\newcommand{\\preview}[3]{\\includegraphics{#1}\\\\{\\small #2}\\\\{\\small #3}}'
  const alternate = '\\renewcommand{\\preview}[3]{\\includegraphics{#3}\\\\{\\small #2}\\\\{\\small #1}}'
  const src = '\\preview{winter lake}{Glacier extent}{summer lake}'
  for (const defs of [[first, alternate], [alternate, first], [first, alternate, first]]) {
    const rows = scanLatex(src, false, undefined, collectMacroSpecs(defs)).segments
    assert.deepEqual(rows.map(row => [row.kind, row.payload]), [['caption', 'Glacier extent']])
  }
})

test('reused keys, references, filenames, code, nested graphics and non-prose displays stay protected', () => {
  const duplicate = panel.replace('A\\end', '\\label{#2}\\end')
  const preserved = scanLatex(call, false, undefined, collectMacroSpecs([duplicate])).segments
  assert.deepEqual(preserved.map(r => r.payload), ['Larger grains at ⟦0⟧.'])
  for (const literal of [
    'grid_set_v2', 'test-frame.png', 'exports/data model.pdf', tex`\texttt{two words in code}`,
    'Prompt: compare solar and wind energy', 'Describe this scene', 'Where is the comet?',
    tex`\includegraphics{more images.pdf}`, tex`\label{my example key}`, tex`$\mathrm{ice\,sheet}$`,
    tex`\input{a hidden file}`, tex`\custom{This is macro data}`,
  ]) {
    const source = '\\specimen{photo}{' + literal + '}{Stable key}{' + literal + '}'
    assert.deepEqual(scanLatex(source, false, undefined, collectMacroSpecs([panel])).segments, [], literal)
  }
  const nested = tex`\newcommand{\graphic}[2]{\includegraphics{#1}\\\label{a\\{\small #2}}}`
  assert.deepEqual(scanLatex(tex`\graphic{path}{Reference key}`, false, undefined, collectMacroSpecs([nested])).segments, [])
})

test('a spanning paragraph box exposes only its explanatory sentence and preserves layout directives', () => {
  for (const value of [box, box.replace('{.92\\linewidth}', '[t][8mm][c]{4.5cm}'),
    box.replace('\\centering', '\\raggedright% alignment\n')]) {
    const src = tex`\resizebox{\columnwidth}{!}{\begin{tabular}{ccc}` + value + tex`\\\end{tabular}}`
    const cell = readSpanningCell(src, 'multicolumn', src.indexOf('multicolumn') + 'multicolumn'.length)!
    assert.equal(src.slice(cell.cs, cell.ce), words)
    assert.equal(src.slice(cell.end), tex`\\\end{tabular}}`)
    const rows = scanLatex(src).segments
    assert.deepEqual(rows.map(r => [r.kind, src.slice(r.start, r.end)]), [['cell', words]])
  }
})

test('paragraph boxes with a second payload, prompt, nested image, dynamic width or broken delimiters are skipped', () => {
  for (const value of [
    box.slice(0, -1), box.replace('.92\\linewidth', '#2'), box.replace('.92\\linewidth', '\\dimexpr#1\\relax'),
    box.replace('\\parbox', '\\parbox[#1]'), box.replace('.92\\linewidth', '.\\linewidth'),
    box.replace('}}', '}\\label{elsewhere}}'), box.replace(words, 'Describe the colour and shape of this object.'),
    box.replace(words, tex`\texttt{Only script arguments should appear here}`),
    box.replace(words, tex`A diagram appears in this cell \includegraphics{hidden.pdf}.`),
    box.replace(words, tex`What is the main colour in the picture?`),
  ]) assert.equal(readSpanningCell(value, 'multicolumn', '\\multicolumn'.length), undefined, value)
})

test('cached translations bind to source offsets when the new captions and note are inserted', () => {
  const file = 'main.tex'
  const src = panel + '\n\\begin{document}\n\\begin{figure}\n' + call +
    '\n\\end{figure}\n\\begin{tabular}{lll}\n' + box + '\\\\\n\\end{tabular}\n\nUnchanged body text.\n\\end{document}'
  const sources = new Map([[file, src]])
  const fresh = prepareSegments(sources, [], { id: 'fixture' }, file).get(file)!
  assert.deepEqual(fresh.map(row => row.kind), ['caption', 'caption', 'cell', 'para'])
  const cached = [{ ...fresh[3], id: 0, status: 'done' as const, zhPayload: '正文译文保持不变。' }]
  const current = prepareSegments(sources, cached, { id: 'fixture' }, file).get(file)!
  assert.deepEqual(matchLocalScan(cached, current, sources), { added: 3, removed: 0 })
  assert.equal(current[3].zhPayload, cached[0].zhPayload)
  assert.ok(current.slice(0, 3).every(row => !row.zhPayload))
})

test('both local sample profiles preserve executable markup, dimensions, panel keys and equations', () => {
  const source = panel + '\n\\begin{figure}\n' + call + '\n\\end{figure}\n' +
    '\\begin{tabular}{ccc}\n' + box + '\\\\\n\\end{tabular}'
  for (const profile of ['normal', 'long'] as const) {
    const rows = prepareSegments(new Map([['test.tex', source]]), [], { id: 'fixture' }, 'test.tex').get('test.tex')!
    fillLayoutSample(rows, profile)
    const { text, ranges } = assembleWithMap(source, rows)
    assert.equal(ranges.length, 3)
    assert.ok(text.startsWith(panel))
    assert.ok(text.includes('\\specimen{plots/region_3.pdf}{(b)~'))
    assert.ok(text.includes('}{ice\\_grid}{'))
    assert.ok(text.includes('$x_i=2$'))
    assert.ok(text.includes('\\multicolumn{3}{c}{\\parbox{.92\\linewidth}{\\centering\\scriptsize'))
    assert.ok(text.endsWith('}}\\\\\n\\end{tabular}'))
    assert.match(text, /\p{Script=Han}/u)
    assert.doesNotMatch(text, /Ice crystal growth|Larger grains at|Darker regions|⟦\d+⟧/)
  }
})

const noteMacro = '\\newcommand{\\spot}[1]{{\\bfseries\\color{blue!70}#1}}'
const multi = (body: string) => '\\multicolumn{4}{c}{' + body + '}'
const grid = (rows: string[]) => '\\begin{tabular}{cccc}\n' + rows.map(multi).join('\\\\\n') + '\n\\end{tabular}'
const divider = '\\;\\textemdash\\;\n  \\texttt{ice\\_level}'
const shortPanel = '\\scriptsize (g) Seasonal snow cover ' + divider + ' trial 4, see \\ref{map:key}'
const highlighted = "The observer found \\spot{dense foliage} after rain and \\spot{new growth} in spring \\cite{flora}."
const quotation = "\\parbox{.95\\linewidth}{\\centering\\scriptsize Notes from the observer: \\itshape \x60\x60" + highlighted + "''}"

test('spanning panel labels retain letters and atomically preserve code, dashes and references', () => {
  const src = grid([shortPanel, '(B) Flow velocity\\cite{water}---\\texttt{run\\_42}'])
  const rows = scanLatex(src).segments
  assert.deepEqual(rows.map(row => row.kind), ['caption', 'caption'])
  assert.equal(rows[0].payload, 'Seasonal snow cover ⟦0⟧ trial 4, see ⟦1⟧')
  assert.equal(rows[1].payload, 'Flow velocity⟦0⟧⟦1⟧')
  assert.deepEqual(rows[0].tokens.map(token => token.raw), [divider, '\\ref{map:key}'])
  assert.deepEqual(rows[1].tokens.map(token => token.raw), ['\\cite{water}', '---\\texttt{run\\_42}'])
  assert.equal(src.slice(rows[0].start, rows[0].end), shortPanel.slice(shortPanel.indexOf('Seasonal')))
  assert.equal(rows[0].line, 2)
})

test('recognized emphasis exposes only the words in an attributed quote, including in a scaled grid', () => {
  const source = '\\resizebox{\\linewidth}{!}{' + grid([shortPanel, quotation]) + '}'
  const paper = new Map([['notes.tex', source], ['defs.tex', noteMacro]])
  for (const profile of ['normal', 'long'] as const) {
    const rows = prepareSegments(paper, [], { id: 'fixture' }, 'notes.tex').get('notes.tex')!
    assert.deepEqual(rows.map(row => row.kind), ['caption', 'caption'])
    const quote = rows[1]
    assert.match(quote.payload, /dense foliage/)
    assert.match(quote.payload, /new growth/)
    assert.doesNotMatch(quote.payload, /spot|itshape|flora|\x60|''/)
    assert.deepEqual(quote.tokens.map(t => t.raw), [
      "\\itshape \x60\x60", '\\spot{', '}', '\\spot{', '}', '\\cite{flora}', "''",
    ])
    fillLayoutSample(rows, profile)
    const { text } = assembleWithMap(source, rows)
    assert.ok(text.includes('(g) '))
    assert.ok(text.includes(divider))
    assert.ok(text.includes('\\ref{map:key}'))
    assert.ok(text.includes("\\itshape \x60\x60"))
    assert.ok(text.includes("''}}"))
    assert.ok(text.includes('\\cite{flora}'))
    assert.equal(text.match(/\\spot\{/g)?.length, 2)
    assert.doesNotMatch(text, /Seasonal|foliage|⟦\d+⟧/)
  }
})

test('unsafe or ambiguous table material does not become prose through a panel label', () => {
  for (const value of [
    shortPanel.replace('(g)', '(2011)'), shortPanel.replace('(g)', ''), shortPanel.replace('Seasonal', 'Prompt'),
    shortPanel.replace('ice\\_level', 'folder/plot.pdf'), shortPanel.replace('ice\\_level', 'two words'),
    shortPanel.replace('ice\\_level', '\\hidden{mask}'), shortPanel.replace('ice\\_level', '#2'),
    shortPanel + ' \\texttt{second}', shortPanel + ' \\label{marker}', shortPanel + ' \\input{secret}',
    shortPanel + ' \\includegraphics{image.pdf}', shortPanel.replace('\\textemdash', '\\unknown'),
    quotation.replace("''", ''), quotation.replace('Notes', 'Prompt'),
    quotation.replace('The observer found', 'Please describe'), quotation.replace('spot', 'unknown'),
  ]) {
    assert.deepEqual(scanLatex(grid([value]), false, undefined, collectMacroSpecs([noteMacro])).segments, [], value)
  }
  for (const replacement of ['\\label{#1}', '\\includegraphics{#1}', '\\texttt{#1}', '\\color{blue}#1#1']) {
    const defs = noteMacro.replace('\\bfseries\\color{blue!70}#1', replacement)
    assert.deepEqual(scanLatex(grid([quotation]), false, undefined, collectMacroSpecs([defs])).segments, [])
  }
})
