import test from 'node:test'
import assert from 'node:assert/strict'
import type { Segment } from '../src/lib/types'
import { scanLatex } from '../src/lib/latex/scan'
import { prepareSegments } from '../src/lib/latex/segments'
import { matchLocalScan, sameSource } from '../src/lib/latex/cache-match'
import { assembleWithMap } from '../src/lib/latex/assemble'
import { fillLayoutSample } from '../src/lib/latex/sample'

const tex = String.raw
const file = 'tables.tex'
const prepare = (src: string, old: Segment[] = []) =>
  prepareSegments(new Map([[file, src]]), old, { id: '2401.00001' }, file).get(file)!

test('tabularray keeps column keys, row styling and label arguments out of translation', () => {
  const header = tex`\begin{tblr}
  {colspec={X[l]Q[r]},row{1}={bg=blue!10,font=\bfseries},
   width=\linewidth, % caption={not a title}
   hlines,vlines}`
  const directive = tex`\SetCell [c=2] {c,bg=blue!10}`
  const rules = tex`\SetHline [1] {1-2} {red,solid}`
  const input = tex`${header}
${directive} Observed quantity & \\
${rules}
The average volume of each sample under pressure & 4.1 \\
\end{tblr}
The follow-up experiment used a second apparatus.`
  const rows = prepare(input)
  assert.deepEqual(rows.map(s => [s.kind, s.payload]), [
    ['cell', 'Observed quantity'],
    ['cell', 'The average volume of each sample under pressure'],
    ['para', 'The follow-up experiment used a second apparatus.'],
  ])
  for (const profile of ['normal', 'long'] as const) {
    const copy = structuredClone(rows)
    fillLayoutSample(copy, profile)
    const sample = assembleWithMap(input, copy).text
    for (const part of [header, directive, rules]) assert.ok(sample.includes(part))
    assert.match(sample, /\p{Script=Han}/u)
  }
})

test('multipage and tall tables expose only a top-level braced caption, never other keys', () => {
  for (const env of ['longtblr', 'talltblr']) {
    const input = tex`\begin{${env}} %
 [note{a}={First note,caption={Not the title}},label={tab:sensitive}, % caption={Ignored}
  caption = {Values of $x$ in \ref{tab:earlier}.}, entry={Short entry}]
 {rowhead=1,colspec={X[l]Q[r]},hlines}
Measured quantity & 42\\
\end{${env}}`
    const rows = prepare(input)
    assert.deepEqual(rows.map(s => [s.kind, s.payload]), [
      ['caption', 'Values of ⟦0⟧ in ⟦1⟧.'], ['cell', 'Measured quantity'],
    ])
    assert.equal(rows[0].line, 3)
    assert.deepEqual(rows[0].tokens.map(t => t.raw), ['$x$', tex`\ref{tab:earlier}`])
    const translated = tex`在\ref{tab:earlier}中，$x$ 的取值为 [a,b]。`
    const output = assembleWithMap(input, [{ ...rows[0], status: 'done', zhLatex: translated }]).text
    assert.equal(output, input.replace(rows[0].origLatex!, '{' + translated + '}'))
  }
})

test('extended table signatures hide mandatory widths and column lists, including trailing nicematrix keys', () => {
  for (const [env, args] of [
    ['xltabular', tex`[l]{\linewidth}{>{\raggedright\arraybackslash}Xrrr}`],
    ['NiceTabular', tex`[corners]{p{6cm}rc}[hvlines,cell-space-limits=2pt]`],
    ['NiceTabular*', tex`{\linewidth}[t]{lrr}[hvlines]`],
    ['NiceTabularX', tex`{.9\linewidth}[b]{Xlr}[color-inside]`],
  ]) {
    const src = tex`\begin{${env}}${args}
The first column describes the instrument & 27 & 3\\
\end{${env}}
The experiment is reproducible.`
    assert.deepEqual(scanLatex(src).segments.map(r => [r.kind, r.payload]), [
      ['cell', 'The first column describes the instrument'], ['para', 'The experiment is reproducible.'],
    ])
  }
  const literal = tex`\begin{NiceTabular}{c} [Quoted data]\\\end{NiceTabular}`
  assert.equal(scanLatex(literal).segments[0].payload, '[Quoted data]')
})

test('offline migration reuses translated cells verbatim without authorizing changed paid retries', () => {
  const src = tex`\begin{tblr}{colspec={Xl},hlines}
The instrument has a reduced sensitivity & 3.2 \\
\end{tblr}`
  const sources = new Map([[file, src]])
  const text = '仪器的灵敏度下降。'
  const paragraph: Segment = { ...prepare(src)[0], kind: 'para', status: 'done', reviewed: true, attempts: 1,
    zhPayload: text, zhLatex: text, zhText: text }
  const setup: Segment = {
    ...paragraph, kind: 'para', start: src.indexOf('colspec'), end: src.indexOf('hlines') + 6, id: 12,
    origLatex: 'colspec={Xl},hlines', payload: 'colspec=⟦0⟧Xl⟦1⟧,hlines',
    status: 'fallback', zhPayload: undefined, reviewed: undefined, zhLatex: undefined, zhText: undefined,
  }
  const old = [setup, paragraph]
  const scanned = prepare(src, old)
  assert.equal(scanned.length, 1)
  assert.equal(scanned[0].kind, 'cell')
  assert.equal(scanned[0].zhPayload, text)
  assert.equal(scanned[0].reviewed, true)
  assert.equal(sameSource(paragraph, scanned[0]), false)
  assert.deepEqual(matchLocalScan(old, scanned, sources), { added: 0, removed: 1 })
  for (const edit of [{ reviewed: true }, { zhPayload: '不能删除' }, { zhLatex: '手动修改' }, { zhText: '保留的批注' }]) {
    assert.equal(matchLocalScan([{ ...setup, ...edit }, paragraph], scanned, sources), undefined)
  }
  assert.equal(matchLocalScan(old, [{ ...scanned[0], zhPayload: '其他译文' }], sources), undefined)
  assert.equal(matchLocalScan(old, scanned, new Map([[file, '% moved\n' + src]])), undefined)
})
