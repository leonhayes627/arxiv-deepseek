import test from 'node:test'
import assert from 'node:assert/strict'
import { translateOne } from '../src/lib/translate'
import { recoverEnvelope } from '../src/lib/translation-markers'
import type { Segment } from '../src/lib/types'

function row(payload: string, raw: string[], kind: Segment['kind'] = 'para'): Segment {
  const origLatex = payload.replace(/⟦(\d+)⟧/g, (_, n) => raw[n])
  return { file: 'example.tex', line: 1, start: 0, end: origLatex.length, payload, origLatex, kind,
    status: 'pending', id: 0, attempts: 0, tokens: raw.map(r => ({ kind: 'cmd', raw: r, display: '' })) }
}

const tail = ' We measured the results under a range of difficult conditions and all participating teams followed the same protocol to make their measurements directly comparable. We repeated the evaluation with a different random seed and independently checked the raw observations.'
const tailZh = [
  '我们在多种困难条件下测量了结果，所有参赛队都采用相同的流程，以便直接比较测量结果。',
  '我们改用另一个随机种子重新评估，并独立检查了原始观测记录。',
]
async function retry(segment: Segment, first: string, end = '') {
  return translateOne(segment, {}, async ([, prompt]) => {
    if (segment.attempts === 1) return ''
    const chunks = JSON.parse(prompt.content.split('按顺序翻译以下数组：')[1])
    assert.equal(chunks.length, 3)
    return JSON.stringify([first, tailZh[0], tailZh[1] + end])
  }, new AbortController().signal)
}

test('整句标题和图注边界可由源码准确恢复，型号正常书写亦可，不得猜测缺失值', async () => {
  const source = '⟦0⟧⟦1⟧Pilot-Pro2.5 results.⟦2⟧' + tail + '⟦3⟧'
  const commands = ['\\caption{', '\\textbf{', '}', '}']
  for (const first of ['Pilot-Pro2.5 的结果。', '⟦０⟧⟦2⟧ 的结果。', '⟦1⟧Pilot-Pro2.5 的结果。⟦3⟧']) {
    const result = await retry(row(source, commands, 'caption'), first)
    assert.ok(result.ok, result.reason)
    assert.equal(result.text, '\\caption{\\textbf{Pilot-Pro2.5 的结果。}' + tailZh.join('') + '}')
  }
  for (const first of ['本次实验的结果。', 'Pilot-Pro2.7 的结果。', 'Pilot-Pro2.5b 的结果。',
    '⟦0⟧⟦0⟧⟦2⟧ 的结果。', '⟦1⟧⟦0⟧Pilot-Pro2.5 的结果。', '结果⟦1⟧Pilot-Pro2.5。', '⟦4⟧数据。']) {
    assert.equal((await retry(row(source, commands, 'caption'), first)).ok, false, first)
  }
  const paragraph = row('⟦0⟧Real environments.⟦1⟧' + tail + ' Our 100 systems used 20 seeds for 4 tasks.', ['\\textbf{', '}'])
  const answer = await translateOne(paragraph, {}, async () => paragraph.attempts === 1 ? '错误' :
    JSON.stringify(['真实环境。', ...tailZh, '我们在⟦4⟧项任务中使用了⟦2⟧套系统和⟦3⟧个随机种子。']), new AbortController().signal)
  assert.ok(answer.ok, answer.reason)
  assert.match(answer.text!, /^\\textbf\{真实环境。\}我们/)
})

test('局部强调、并列格式、公式、超链接和未知命令不可从空缺推断', () => {
  for (const item of [
    row('⟦0⟧Word⟦1⟧ after.', ['\\textbf{', '}']),
    row('⟦0⟧Word⟦1⟧ and ⟦2⟧another.⟦3⟧', ['\\emph{', '}', '\\textbf{', '}']),
    row('⟦0⟧Word⟦1⟧', ['$a$', '$b$']),
    row('⟦0⟧Word⟦1⟧', ['\\href{a}{', '}']),
    row('⟦0⟧Word⟦1⟧', ['\\unknown{', '}']),
  ]) assert.equal(recoverEnvelope('词。', item.payload, item), '词。')
})

test('代码名与百分数按唯一精确字面量恢复，拒绝重复、截断、变号、百分比与数字错配', async () => {
  const source = 'It called ⟦0⟧find⟦1⟧ in 26⟦2⟧ of the trials.' + tail
  for (const zh of ['调用find的试验占26%。', '调用⟦0⟧的试验占26%。']) {
    const result = await retry(row(source, ['\\texttt{', '}', '\\%']), zh)
    assert.equal(result.ok, true, result.reason)
    assert.match(result.text!, /\\texttt\{find\}.*26\\%/)
  }
  for (const first of ['调用find的试验占27%。', '调用find的试验占-26%。', '调用find或find的试验占26%。',
    '调用find_next的试验占26%。', '调用find的试验占26。', '调用find的试验占126%。', '调用find的试验占26%和26%。']) {
    const r = await retry(row(source, ['\\texttt{', '}', '\\%']), first)
    assert.equal(r.ok, false, first)
  }
})

test('同一段里重复的代码和百分数必须使用正确编号，引用不可被型号取代', async () => {
  const attempts = [
    row('It used ⟦0⟧fetch⟦1⟧ and ⟦2⟧fetch⟦3⟧.' + tail, ['\\texttt{', '}', '\\texttt{', '}']),
    row('The scores were 78⟦0⟧ and 78⟦1⟧ for groups 1, 2, and 3.' + tail, ['\\%', '\\%']),
    row('We measured Atlas-9~⟦0⟧.' + tail, ['\\cite{ref}']),
  ]
  attempts[2].tokens[0].kind = 'cite'
  for (const [i, reply] of ['调用fetch和⟦1⟧。', '组⟦2⟧、⟦3⟧、⟦4⟧的得分是78%和⟦1⟧。', '测量了Atlas-9。'].entries()) {
    assert.equal((await retry(attempts[i], reply)).ok, false, reply)
  }
})
