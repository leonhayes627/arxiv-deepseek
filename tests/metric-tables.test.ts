import test from 'node:test'
import assert from 'node:assert/strict'
import { readableMetricTables } from '../src/lib/latex/metric-tables'
import { sanitizePreamble } from '../src/lib/latex/preamble'

function example(n = 21, count = 4) {
  const columns = Array.from({ length: n }, (_, i) => '\\tiny c' + i)
  const rows = Array.from({ length: count }, (_, j) => {
    const numbers = columns.map((_, i) => String(j * n + i) + '.5')
    numbers[5] = '\\textbf{' + numbers[5] + '}'
    return '\\tiny Run' + j + '~\\cite{paper' + j + '} & 07+12 & ' + numbers.join(' & ') + '\\\\'
  })
  return [
    '\\begin{table}[ht]\\ssmall', '\\centering', '\\setlength{\\tabcolsep}{1.55pt}',
    '\\begin{tabular*}{\\textwidth}{l|c|c|' + 'c'.repeat(n - 1) + '}',
    '% \\hline', '\\tiny 方法 & 数据 & ' + columns.join(' & ') + '\\\\',
    '\\hline', ...rows, '\\noalign{\\smallskip}', '\\end{tabular*}',
    '\\caption{The results for each category.}', '\\label{tab:results}', '\\end{table}',
  ].join('\n')
}

test('过宽指标表放大字号并复用行名，数值、粗体、列顺序、表题不变', () => {
  for (const n of [18, 21, 24]) {
    const table = example(n)
    const { tex: result, notes } = sanitizePreamble(table)
    const halves = result.split('\\par\\vspace{3pt}\\noindent')
    assert.equal(halves.length, 2)
    assert.equal(result.match(/\\begin\{tabular\}/g)?.length, 2)
    assert.equal(result.match(/\\caption\{/g)?.length, 1)
    assert.equal(result.match(/\\label\{/g)?.length, 1)
    assert.equal(result.match(/% \\hline/g)?.length, 1)
    assert.equal(result.match(/\\textbf\{/g)?.length, 4)
    assert.ok(notes.some(note => note.includes('超宽数值表')))
    assert.equal(readableMetricTables(result), result)
    for (let j = 0; j < 4; j++) {
      const labels = halves.map(half => half.split('\n').find(l => l.includes('Run' + j))!)
      assert.ok(labels.every(l => l.includes('\\cite{paper' + j + '} & 07+12')))
      const values = labels.flatMap(line => line.match(/\d+\.5/g) ?? [])
      assert.deepEqual(values, Array.from({ length: n }, (_, i) => (j * n + i) + '.5'))
    }
  }
})

test('复杂、非数值、隐藏、已有缩放或过高的表格保持原状', () => {
  const table = example()
  for (const item of [
    example(17), example(25), example(19, 13), example(19, 3),
    table.replace('0.5', '$0.5$'), table.replace('4.5', '\\multicolumn{1}{c}{4.5}'),
    table.replace('4.5', '\\cellcolor{red}4.5'), table.replace('Run1', 'Run1\\footnote{rank}'),
    table.replace('1.55pt', '3.2pt'), table.replace('Run1', '\\label{x}Run1'),
    table.replace('07+12 &', ''), table.replace('\\centering', '\\resizebox{\\linewidth}{!}'),
    '\\iffalse\n' + table + '\n\\fi', '\\begin{verbatim}\n' + table + '\n\\end{verbatim}',
  ]) assert.equal(readableMetricTables(item), item)
})
