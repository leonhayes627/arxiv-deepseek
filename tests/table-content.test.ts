import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assembleWithMap } from '../src/lib/latex/assemble'
import { fillLayoutSample } from '../src/lib/latex/sample'
import { scanLatex } from '../src/lib/latex/scan'
import { prepareSegments } from '../src/lib/latex/segments'
import { isExplanatoryCell, readScaledTable, readSpanningCell } from '../src/lib/latex/table-content'

const tex = String.raw
const note = 'The model was evaluated on a separate validation set.'
const span = (text: string) => '\\multicolumn{3}{@{}l}{' + text + '}'
const table = (body: string) => '\\begin{tabular}{lll}\n' + body + '\n\\end{tabular}'

test('跨列和跨行说明只取第三个参数的正文，跳过缩进、列格式、可选移动量和注释', () => {
  for (const head of [
    tex`\multicolumn{3}{|>{\raggedright\arraybackslash}p{.4\linewidth}|}`,
    tex`\multirow[t]{-3}[2]{3.5cm}[-1.5pt]`,
    tex`\multirow % span
 {2.5} % width
 {=}`,
  ]) {
    const source = '123 & ' + head + '{~~ ' + note + ' ~~} & 456'
    const name = /^\\([a-z]+)/.exec(head)![1]
    const pos = source.indexOf(note)
    assert.deepEqual(readSpanningCell(source, name, source.indexOf(name) + name.length), {
      cs: pos, ce: pos + note.length, end: source.indexOf(' & 456'),
    })
  }
})

test('数字、模型名、代码、公式、嵌套表格和提示词不作为解释性单元送译', () => {
  for (const literal of [
    '17.5', 'top-1 Accuracy', 'BERT base uncased whole word masking', 'average pool, 1000-d fc, softmax',
    'OpenAI CLIP ViT Large 14', 'GPT-2 1.5B', 'def get_value(x) return the number of results',
    tex`$\text{a long sentence embedded inside a formula}$`, tex`\texttt{get the largest of these values}`,
    tex`\begin{tabular}{l}An embedded table with multiple rows\\Second row\end{tabular}`,
    tex`\multirow{3}{*}{This is a nested layout command}`, tex`\custom{Some text in an unknown macro}`,
    tex`\textbf{Prompt}: Tell me about your favorite subject.`,
    'You are a helpful assistant that speaks English.', 'Describe the scene in this image.',
    'Answer the question using a single word or phrase.', 'Write the answer in a single sentence.',
  ]) {
    assert.equal(isExplanatoryCell(literal), false, literal)
    assert.equal(readSpanningCell(span(literal), 'multicolumn', '\\multicolumn'.length), undefined)
  }
  for (const malformed of [
    span(note).slice(0, -1), span(note).replace('{3}', '{#1}'),
    span(note).replace('{3}', '{1}'), span(note).replace('{3}', '{0}'),
    span('a'.repeat(7000) + ' ' + note),
  ]) assert.equal(readSpanningCell(malformed, 'multicolumn', '\\multicolumn'.length), undefined)
})

test('直接扫描保留真实表格的单元边界，字号、列数、色名与模型名留在原位', () => {
  const source = tex`\rowcolors{1}{white}{white}
\begin{tabular}{lll}
\multicolumn{3}{l}{\it Only using a subset of training data}\\
\multicolumn{3}{c}{positional embedding instead of sinusoids}\\
\multirow[t]{2}[1]{3.5cm}[-1pt]{\textit{A new mix of publicly available online data}} & 1 & 2 \\
\multicolumn {3} {c} {BERT Large} \\
\end{tabular}`
  const cells = scanLatex(source).segments
  assert.equal(cells.length, 3)
  assert.deepEqual(cells.map(r => [r.kind, r.line]), [['cell', 3], ['cell', 4], ['cell', 5]])
  assert.ok(cells[0].payload.includes('Only using a subset'))
  assert.ok(cells[1].payload.includes('positional embedding'))
  assert.ok(cells[2].payload.includes('A new mix'))
  for (const c of cells) {
    assert.doesNotMatch(c.payload, /cm|1pt|white|BERT|multicolumn|multirow/)
    assert.ok(c.start < c.end && source.slice(c.start, c.end).includes(' '))
  }
})

test('只展开完整的独立缩放表，保留夹图、复合布局、空参数与残缺源码', () => {
  const body = table(span(note))
  for (const head of [
    tex`\scalebox{0.82}`, tex`\scalebox{.8}[.9]`, tex`\resizebox*{\textwidth}{!}`,
  ]) {
    const source = head + '{' + body + '}\\label{remaining}'
    const name = /^\\([a-z]+)/.exec(head)![1]
    const group = readScaledTable(source, name, name.length + 1)!
    assert.equal(source.slice(group.cs, group.ce), body)
    assert.equal(source.slice(group.end), tex`\label{remaining}`)
    assert.deepEqual(scanLatex(source).segments.map(row => row.payload), [note])
  }
  for (const value of [
    body + body, body + '\\includegraphics{plot.pdf}', '\\includegraphics{plot.pdf}',
    table('\\input{data}'), table('\\includegraphics[width=4cm]{graphic.png}'), table(body),
    body.replace('{lll}', '{#1}'), body.replace('end{tabular}', 'end{tabularx}'),
  ]) assert.equal(readScaledTable('\\scalebox{.7}{' + value + '}', 'scalebox', '\\scalebox'.length), undefined)
})

test('带原始提示示例的缩放表整张跳过，叙述模型使用方式的普通表仍识别', () => {
  for (const header of [
    'Response formatting prompts', 'Normal prompt', 'Ambiguous prompt',
    'Visual input example, Different Format Prompts', tex`\textbf{Prompt}:`,
  ]) {
    const body = table(header + ' & 1 & 2 \\\\\nResponse & The man is wearing a yellow shirt. & 4')
    for (const head of ['\\scalebox{.74}', '\\scalebox {.74}  ', '\\scalebox{.74}%\n', '\\resizebox{\\linewidth}{!}\n']) {
      const source = head + '{' + body + '}'
      const name = /^\\([a-z]+)/.exec(head)![1]
      assert.equal(readScaledTable(source, name, name.length + 1), undefined)
      assert.deepEqual(scanLatex(source).segments, [], head)
    }
  }
  assert.ok(isExplanatoryCell('The results compare two ways of training with user prompts.'))
})

test('长说明中的重复模型宏原样保留，不把宏参数或程序作为说明', () => {
  const explanation = '\\modelname is evaluated using an independent test set. ' +
    'The results compare \\modelname with other methods under the same conditions. ' +
    'The final results for \\modelname are averaged over five trials conducted with different seeds.'
  const source = '\\scalebox{.82}{' + table(span(explanation)) + '}'
  const rows = scanLatex(source).segments
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'cell')
  assert.ok(rows[0].payload.includes('averaged over five trials'))
  assert.doesNotMatch(rows[0].payload, /modelname/)
  assert.equal(isExplanatoryCell(explanation.replaceAll('\\modelname', '\\custom{mode}')), false)
})

test('中文压力样张保留缩进、宏、公式、引用与表格结构，不把波浪号排成文字', () => {
  const raw = tex`\resizebox{\linewidth}{!}{%
\begin{tabular}{lll}
\multicolumn{3}{l}{~~$^\dagger$We compare the reported results with the original study \cite{paper2020}.~~}\\
\end{tabular}}`
  for (const profile of ['normal', 'long'] as const) {
    const rows = prepareSegments(new Map([['main.tex', raw]]), [], { id: 'test' }, 'main.tex').get('main.tex')!
    assert.equal(rows.length, 1)
    assert.equal(rows[0].kind, 'cell')
    assert.equal(rows[0].line, 3)
    fillLayoutSample(rows, profile)
    const assembled = assembleWithMap(raw, rows).text
    assert.match(assembled, /[\u4e00-\u9fff]/)
    assert.ok(assembled.includes(tex`\multicolumn{3}{l}{~~$^\dagger$`))
    assert.ok(assembled.includes(tex`\cite{paper2020}`))
    assert.ok(assembled.endsWith(raw.slice(raw.lastIndexOf('~~'))))
    assert.doesNotMatch(assembled, /textasciitilde|⟦\d+⟧/)
  }
})

test('short continuations from a table heading are measured, while names and identifiers stay untouched', () => {
  for (const line of ['... is prolate', '... is highly unsaturated', '… has low-lying vibrational states', '... is large (12 atoms, 60 amu)',
    tex`... is nearly prolate ($\kappa$~=~-0.84)`]) assert.ok(isExplanatoryCell(line), line)
  for (const line of ['ProlateModel', '... is RGB-D', '... train 32', '... is method/v1', '... is called (42 ModelX)', 'frame_rate = 1']) {
    assert.ok(!isExplanatoryCell(line), line)
  }
  const source = table(tex`\textbf{Possible neighbour} & Effects & Train \\
    ... is nearly prolate ($\kappa$~=~-0.84) & Truck & Train \\`)
  const rows = prepareSegments(new Map([['t.tex', source]]), [], { id: 'test' }, 't.tex').get('t.tex')!
  fillLayoutSample(rows, 'long')
  const out = assembleWithMap(source, rows).text
  assert.ok(out.includes(tex`\textbf{可能的邻居}`))
  assert.ok(out.includes('影响'))
  assert.doesNotMatch(out, /nearly prolate/)
  assert.ok(out.includes(tex`$\kappa$~=~-0.84`))
  assert.ok(out.includes('Truck & Train'))
})

test('缩放表内带类别编号的描述保留字母、列数与行末数值，只翻译正文', () => {
  const source = tex`\resizebox{\linewidth}{!}{%
\begin{tabular}{lrr}
\toprule
Error type & ModelZ & All \\
\midrule
A\; Measurement failed during the first trial & 16 & 23 \\
B\, Parameter exceeds the limit & 8 & 10 \\
C\; Write the answer as a single word & 1 & 2 \\
D\; Budget exhausted while handling undocumented machine behavior & 2 & 3 \\
\bottomrule
\end{tabular}}`
  const rows = prepareSegments(new Map([['x.tex',source]]), [], {id:'test'}, 'x.tex').get('x.tex')!
  assert.deepEqual(rows.map(r => r.zhPayload), ['错误类型', '合计', undefined, undefined, undefined])
  assert.equal(rows[2].tokens[0].raw, tex`A\;`)
  assert.equal(rows[3].tokens[0].raw, tex`B\,`)
  assert.equal(rows[4].tokens[0].raw, tex`D\;`)
  assert.equal(rows[3].payload, '⟦0⟧ Parameter exceeds the limit')
  assert.equal(rows[3].enText, 'B Parameter exceeds the limit')
  fillLayoutSample(rows, 'long')
  const out = assembleWithMap(source, rows).text
  assert.match(out, /A\\;\s*[\u4e00-\u9fff]/)
  assert.match(out, /B\\,\s*[\u4e00-\u9fff]/)
  assert.ok(out.includes(tex`C\; Write the answer as a single word`))
  assert.equal(out.match(/&/g)?.length, source.match(/&/g)?.length)
  assert.ok(out.includes(tex`& 8 & 10 \\`))
  const other = source.replace(tex`A\;`, 'ABC').replace(tex`B\,`, 'Model-A').replace(tex`D\;`, 'Model-D')
  assert.ok(!prepareSegments(new Map([['x.tex',other]]), [], {id:'test'}, 'x.tex')
    .get('x.tex')!.some(r => r.zhPayload === '合计'))
})

test('识别组合表头和多行指标，保留跨列参数、原始数值、标识符、注释和表外示例', async () => {
  const { sanitizePreamble } = await import('../src/lib/latex/preamble')
  const source = tex`\begin{tabular}{lrr}
\toprule
& \multicolumn{2}{c|}{Processed images} \\
Benchmark & Depth view & \makecell{Processed\\images} \\
\midrule
% Scene & Verify & Inspect \\
Test-Model & 22\% & 9 \\
\bottomrule
\end{tabular}`
  const out = sanitizePreamble(source).tex
  assert.ok(out.includes(tex`\multicolumn{2}{c|}{处理后图像}`))
  assert.ok(out.includes(tex`基准 & 深度图 & \makecell{处理后\\图像}`))
  assert.ok(out.includes(tex`Test-Model & 22\% & 9 \\`))
  for (const token of ['&', tex`\\`, tex`\%`]) assert.equal(out.split(token).length, source.split(token).length)
  assert.ok(out.includes('% Scene & Verify & Inspect'))
  const example = tex`\toprule Purpose & Depth view \\ \midrule`
  assert.equal(sanitizePreamble(example).tex, example)
  const other = source.replace('Benchmark & Depth view', 'Benchmark & Inspect').replace('Processed images', 'Model')
  assert.equal(sanitizePreamble(other).tex, other)
  const labels = table(tex`Class & Sub-cause & Count \\
A & Color threshold & 12 \\
& Failed episodes & 12 \\`)
  const rows = prepareSegments(new Map([['x.tex',labels]]), [], {id:'test'}, 'x.tex').get('x.tex')!
  for (const label of ['类别','具体原因','颜色阈值','失败回合数']) assert.ok(rows.some(r => r.zhPayload === label),label)
})
