import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assembleWithMap } from '../src/lib/latex/assemble'
import { matchLocalScan } from '../src/lib/latex/cache-match'
import { restorePayload } from '../src/lib/latex/restore'
import { scanLatex } from '../src/lib/latex/scan'
import { prepareSegments } from '../src/lib/latex/segments'
import type { Segment } from '../src/lib/types'

const tex = String.raw
const mark = tex`\hangindent6pt\noindent
\hbox to6pt{\footnotemark[$*$]\hss}\unskip`
const sources = (s: string) => new Map([['main.tex', s]])
const scan = (s: string, saved: Segment[] = []) =>
  prepareSegments(sources(s), saved, { id: 'example' }, 'main.tex').get('main.tex')!

test('悬挂缩进和定宽脚注标号不单独送译，前后文字和脚注说明仍能按原位回填', () => {
  const note = 'Only the red points were selected.'
  const detail = 'A second pass confirmed the measurements.'
  const s = 'A complete sentence precedes the table.\n\n' + mark + '%\n' + note + tex`\footnote{` + detail + '}'
  const rows = scan(s)
  assert.equal(rows.length, 2)
  assert.equal(rows[1].line, 5)
  assert.equal(rows[1].payload, note + '⟦0⟧' + detail + '⟦1⟧')
  const zhPayload = '只选择了红点。⟦0⟧复核确认了测量结果。⟦1⟧'
  const restored = restorePayload(zhPayload, rows[1].tokens, rows[1].origLatex)
  assert.ok(restored.ok)
  const paid = { ...rows[1], status: 'done' as const, attempts: 1, reviewed: true, zhPayload, zhLatex: restored.latex }
  const repeat = scan(s, [paid])
  assert.equal(repeat[1].reviewed, true)
  assert.equal(repeat[1].zhPayload, zhPayload)
  assert.equal(assembleWithMap(s, repeat).text, s.replace(note, '只选择了红点。').replace(detail, '复核确认了测量结果。'))
  assert.deepEqual(scan(mark), [])
})

test('箱子偏移、定宽和伸缩前缀整体保护，不把盒内自然语言或紧接的句子隐藏', () => {
  for (const prefix of [
    tex`\hbox to6pt`,
    tex`\vtop to \parindent`,
    tex`\vbox spread -1.5true mm`,
    tex`\raise.2ex\hbox`,
    tex`\lower 2pt\hbox to.45\linewidth`,
    tex`\moveright 8bp\vtop spread+3pt`,
    tex`\moveleft .2\textwidth\vbox`,
    tex`\hbox to
    20pt`,
  ]) {
    const s = 'Before the box ' + prefix + '{use all samples} and record the values.'
    const [row] = scan(s)
    assert.equal(row.payload, 'Before the box ⟦0⟧use all samples⟦1⟧ and record the values.', prefix)
    assert.deepEqual(row.tokens.map(t => t.raw), [prefix + '{', '}'])
    const restored = restorePayload('框前⟦0⟧使用所有样本⟦1⟧并记录数值。', row.tokens, s)
    assert.ok(restored.ok)
    assert.equal(restored.latex, '框前' + prefix + '{使用所有样本}并记录数值。')
  }
  const stored = tex`\setbox0=\hbox to 20pt{\hss\footnotemark[1]}\par`
  assert.deepEqual(scan(stored), [])
  const [r] = scan(tex`The result \raise 2pt\copy12 follows the table.`)
  assert.deepEqual(r.tokens.map(t => t.raw), [tex`\raise 2pt\copy12`])
  assert.ok(r.payload.endsWith(' follows the table.'))
})

test('尺寸后直接跟普通单词、疑似单位和无花括号的 to/spread 不扩大保护区间', () => {
  for (const [line, expected] of [
    [tex`\hangindent=3pt plus 2mm of material remains visible.`, 'plus 2mm of material remains visible.'],
    [tex`\hangindent7 points remain to be evaluated.`, '7 points remain to be evaluated.'],
    [tex`\hangindent4inside observations form a separate group.`, '4inside observations form a separate group.'],
    [tex`\hbox to 6pt beyond the stated size.`, 'to 6pt beyond the stated size.'],
    [tex`\vtop spread 4pt before the next reading.`, 'spread 4pt before the next reading.'],
    [tex`\raise 2pt more than the previous value.`, '2pt more than the previous value.'],
    [tex`\lower 2pt\hboxtop Another test follows.`, 'Another test follows.'],
    [tex`\hbox to4pt{\footnotemark[2]\hss}\unskip These data remain visible.`, 'These data remain visible.'],
  ]) assert.ok(scanLatex(line).segments.some(r => r.payload.includes(expected)), line)
})

test('旧稿人工校对过误识别的尺寸行时，不能静默丢弃该行', () => {
  const old = mark.slice(tex`\hangindent`.length)
  const s = mark + '%\nA separate explanatory note follows.'
  const rows = scan(s)
  const entry: Segment = {
    ...rows[0], id: 0, start: s.indexOf(old), end: s.indexOf(old) + old.length,
    origLatex: old, line: 1, status: 'done', reviewed: true,
    payload: '6pt⟦0⟧ ⟦1⟧ to6pt⟦2⟧⟦3⟧⟦4⟧⟦5⟧⟦6⟧',
    tokens: [tex`\noindent`, tex`\hbox`, '{', tex`\footnotemark[$*$]`, tex`\hss`, '}', tex`\unskip`]
      .map(raw => ({ kind: 'cmd', raw, display: '' })),
    zhPayload: '作者补充说明', zhLatex: '作者补充说明',
  }
  const saved = [entry, { ...rows[0], id: 1 }]
  assert.ok(!matchLocalScan(saved, scan(s, saved), sources(s), true))
})
