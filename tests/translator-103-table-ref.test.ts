import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareSegments } from '../src/lib/latex/segments'
import { restorePayload, toReadable } from '../src/lib/latex/restore'
import { translateOne } from '../src/lib/translate'
import { referenceOrder, repeatedPair } from '../src/lib/translation-markers'
import type { ProtectedToken, Segment } from '../src/lib/types'

const source = 'We report the result in row ⟦0⟧(ii)⟦1⟧ of Table~⟦2⟧.'
const answer = '结果见表⟦2⟧第⟦0⟧(ii)⟦1⟧行。'
function token(raw: string, kind: ProtectedToken['kind'] = 'cmd'): ProtectedToken {
  return { kind, raw, display: '' }
}
const tokens = [token('\\textbf{'), token('}'), token('\\ref{tab:quality}', 'ref')]

const method = { ...token('\\method{}'), display: 'TestModel' }
const pair = [method, token('\\ref{tab:models}', 'ref')]
const compare = 'We compare ⟦0⟧ and BaseNet in Table~⟦1⟧.'
const compareZh = '我们在表⟦1⟧中比较了⟦0⟧与 BaseNet。'

test('明确的表、图、节或附录引用可以与无参数的完整方法名在同句换序', async () => {
  for (const [label, key, cue] of [
    ['Table', 'tab', '表⟦1⟧'], ['Fig.', 'figure', '图 ⟦1⟧'], ['Section', 'sec', '第⟦1⟧节'],
    ['Sec.', 'section', '第 ⟦1⟧ 节'], ['Appendix', 'app', '附录⟦1⟧'],
  ]) {
    const source = compare.replace('Table', label)
    const target = compareZh.replace('表⟦1⟧', cue)
    const ref = token('\\ref{' + key + ':details}', 'ref')
    const row: Segment = { id: 1, file: 'paper.tex', line: 1, start: 0, end: source.length, kind: 'para',
      payload: source, tokens: [method, ref], status: 'pending', attempts: 0 }
    const result = await translateOne(row, {}, async () => target, new AbortController().signal)
    assert.equal(result.text, target.replace('⟦1⟧', ref.raw).replace('⟦0⟧', method.raw), result.reason)
    assert.equal(row.attempts, 1)
  }
  assert.ok(referenceOrder("See Appendix~⟦0⟧ on ⟦1⟧'s limitations.", '关于⟦1⟧的局限，见附录⟦0⟧。',
    [token('\\ref{sec:limitations}', 'ref'), { ...method, raw: '\\model', display: 'M3W' }]))
})

test('名称宏和引用不能错配类别、跨句、跨数值或跨其他标记', () => {
  for (const changed of [
    compareZh.replace('在表', '在图'), compareZh.replace('在表', '在第').replace('中', '章'),
    compareZh.replace('⟦0⟧', 'TestModel⟦0⟧'), compareZh.replace('中', '⟦1⟧中'),
    compareZh.replace('中', '。'), compareZh.replace('中', '；'), compareZh.replace('中', '中分 5 次'),
    '前人已经报告过。' + compareZh, compareZh.replace('⟦0⟧', '⟦5⟧'),
  ]) assert.equal(referenceOrder(compare, changed, pair), false, changed)
  for (const changed of [
    [method, token('\\ref{fig:models}', 'ref')], [method, token('\\cite{tab:models}', 'cite')],
    [method, token('\\ref{eq:models}', 'ref')], [method, token('\\footnote{tab:models}', 'ref')],
    [token('$x$', 'math'), pair[1]], [{ ...method, raw: '\\model{unknown}' }, pair[1]],
    [{ ...method, display: '' }, pair[1]], [{ ...method, display: '1.5' }, pair[1]],
  ]) assert.equal(referenceOrder(compare, compareZh, changed), false)
  assert.equal(referenceOrder(compare.replace('BaseNet', 'BaseNet 3.1'), compareZh.replace('BaseNet', 'BaseNet 3.1'), pair), false)
  for (const extra of [token('$a$', 'math'), token('\\ref{tab:b}', 'ref'), token('\\cite{b}', 'cite'), token('\\%')]) {
    assert.equal(referenceOrder(compare.replace('and', '⟦2⟧ and'), compareZh.replace('与', '⟦2⟧与'), [...pair, extra]), false)
  }
})

test('只允许唯一不变的英文专名与其单一引文一起跨完整方法名，不把版本号当作独立数值', async () => {
  const cite = token('\\cite{benchmark}', 'cite')
  const pair = [method, cite]
  const en = 'We evaluate ⟦0⟧ on benchmark BENCH-v3~⟦1⟧.'
  const zh = '我们在基准 BENCH-v3⟦1⟧上评估⟦0⟧。'
  for (const [input, target] of [
    [en, zh], [en.replace('BENCH-v3', 'StudyNet'), zh.replace('BENCH-v3', 'StudyNet')],
    [en.replace('BENCH-v3', '(ScN)'), zh.replace(' BENCH-v3', '（ScN）')],
  ]) {
    const seg: Segment = { id: 2, file: 'paper.tex', line: 1, start: 0, end: input.length, kind: 'para',
      payload: input, tokens: pair, status: 'pending', attempts: 0 }
    const result = await translateOne(seg, {}, async () => target, new AbortController().signal)
    assert.equal(result.text, target.replace('⟦1⟧', cite.raw).replace('⟦0⟧', method.raw), result.reason)
    assert.equal(seg.attempts, 1)
  }
  for (const bad of ['BENCH-v2', 'BENCH-v3 extra', 'BENCH-v3 和 BENCH-v3', 'NewBENCH-v3',
    'BENCH-v3.1', 'BENCH-v3。', '(BENCH-v3', ' (BENCH-v3)', '参见', '']) {
    assert.equal(referenceOrder(en, zh.replace('BENCH-v3', bad), pair), false, bad)
  }
  assert.equal(referenceOrder('Other BENCH-v3. ' + en, '另一个 BENCH-v3。' + zh, pair), false)
  assert.equal(referenceOrder(en.replace('on', 'twice on 2 versions of'), zh.replace('基准', '两个版本的基准'), pair), false)
  assert.equal(referenceOrder(en, zh.replace('上评估', '。评估'), pair), false)
  assert.equal(referenceOrder(en, zh, [method, token('\\cite{first,second}', 'cite')]), false)
  assert.equal(referenceOrder(en, zh, [token('$x$', 'math'), cite]), false)
})

test('同句中相邻的两个相同引用或无参名称宏对换，恢复后 LaTeX 和阅读文本逐字一致', async () => {
  const first = 'We use ⟦0⟧ for training and compare with ⟦1⟧ for evaluation.'
  const rest = 'In the additional evaluation we first consider the case where the model is trained using only observations ' +
    'collected by the robot itself, then report the overall performance after replacing some examples with images ' +
    'collected independently by the second team under constraints ⟦2⟧, ⟦3⟧ and ⟦4⟧.'
  const payload = first + ' ' + rest
  const swapped = '评估时与⟦1⟧比较，训练时使用⟦0⟧。'
  const original = '评估时与⟦0⟧比较，训练时使用⟦1⟧。'
  const tail = '补充实验先考虑仅用机器人自身观测数据训练的情况，再报告用第二组在⟦2⟧、⟦3⟧及⟦4⟧约束下独立采集的图像替换部分样例后的整体性能。'
  for (const same of [token('\\cite{same:work}', 'cite'), { ...token('\\method{}'), display: 'TestModel' }]) {
    const pair = [same, { ...same }, ...['$a$', '$b$', '$c$'].map(raw => token(raw, 'math'))]
    const row: Segment = { id: 1, file: 'paper.tex', line: 1, start: 0, end: payload.length, kind: 'para',
      payload, tokens: pair, status: 'pending', attempts: 0 }
    const result = await translateOne(row, {}, async ([, user]) => {
      assert.deepEqual(JSON.parse(user.content.split('按顺序翻译以下数组：')[1]), [first, rest])
      return JSON.stringify([swapped, tail])
    }, new AbortController().signal)
    assert.equal(row.attempts, 1)
    assert.equal(result.raw, original + tail, result.reason)
    assert.equal(result.text, restorePayload(swapped + tail, pair).latex)
    assert.equal(toReadable(result.raw!, pair, 'zh'), toReadable(swapped + tail, pair, 'zh'))
  }
})

test('不可用相同标记的例外放过跨句、跨标记、重复、不同类型或不同显示内容', () => {
  const a = 'Example ⟦0⟧ follows ⟦1⟧.', b = '遵照⟦1⟧给出示例⟦0⟧。'
  const x = token('\\cite{same}', 'cite')
  for (const other of [token('\\cite{else}', 'cite'), { ...x, display: 'other' }, token(x.raw)]) {
    assert.equal(repeatedPair(a, b, [x, other]), undefined)
  }
  for (const item of [token('$x$', 'math'), token('\\%', 'other'), token('\\footnote{'),
    token('\\ref{tab:same}', 'ref'), token('\\cite[2]{same}', 'cite'), token('\\unknown{}')]) {
    assert.equal(repeatedPair(a, b, [item, item]), undefined)
  }
  for (const [s, z] of [[a, b + '⟦1⟧'], [a, '⟦1⟧⟦1⟧'], [a, '⟦1⟧'], [a, '⟦1⟧。再看⟦0⟧。'],
    ['⟦0⟧. Next ⟦1⟧', b], ['⟦0⟧⟦1⟧⟦2⟧', '⟦2⟧⟦1⟧⟦0⟧'], [a, '前文。' + b],
    ['⟦0⟧⟦1⟧⟦2⟧⟦3⟧', '⟦1⟧⟦0⟧⟦3⟧⟦2⟧']]) assert.equal(repeatedPair(s, z, [x, x, x, x]), undefined)
})

test('原表引用和完整加粗行号一起译为中文语序，保留命令和值，无需补译', async () => {
  const latex = '\\begin{document}\nWe report the result in row \\textbf{(ii)} of Table~\\ref{tab:quality}.\n\\end{document}'
  const rows = prepareSegments(new Map([['test.tex', latex]]), [], { id: 'test' }, 'test.tex').get('test.tex')!
  assert.equal(rows.length, 1)
  assert.equal(rows[0].payload, source)
  const result = await translateOne(rows[0], {}, async () => answer, new AbortController().signal)
  assert.equal(result.text, '结果见表\\ref{tab:quality}第\\textbf{(ii)}行。', result.reason)
  assert.equal(rows[0].attempts, 1)
  assert.ok(referenceOrder(source, '结果见表 ⟦2⟧ 的第 ⟦0⟧(ii)⟦1⟧ 行。', tokens))
  assert.ok(referenceOrder(source.replace('(ii)', '(12)'), answer.replace('(ii)', '(12)'), tokens))
  assert.ok(referenceOrder(source + ' Next we use ⟦3⟧.', answer + '接着使用⟦3⟧。', [...tokens, token('$x$', 'math')]))
})

test('不能改动行号、行列、脚注、引用命令、样式边界或其他公式与数据位置', () => {
  for (const value of [
    answer.replace('(ii)', '(iv)'), answer.replace('行', '列'), answer.replace('表', '图'),
    answer.replace('⟦1⟧行', '行⟦1⟧'), answer.replace('⟦0⟧', '⟦0⟧⟦0⟧'),
    answer.replace('⟦2⟧', '⟦1⟧'), answer.replace('第', '。第'), '前文。' + answer,
  ]) assert.equal(referenceOrder(source, value, tokens), false, value)
  for (const input of [
    source.replace('row', 'column'), source.replace('of Table', 'of Figure'),
    source.replace('of Table', 'in the footnote of Table'), 'The setting differs. ' + source,
  ]) assert.equal(referenceOrder(input, answer, tokens), false, input)
  for (const bad of [
    [token('\\footnote{'), ...tokens.slice(1)],
    [token('\\emph{'), ...tokens.slice(1)],
    [...tokens.slice(0, 2), token('\\ref{fig:quality}', 'ref')],
    [...tokens.slice(0, 2), token('\\cite{tab:quality}', 'cite')],
    [...tokens.slice(0, 2), token('$x$', 'math')],
  ]) assert.equal(referenceOrder(source, answer, bad), false)
  for (const other of [token('$x$', 'math'), token('\\ref{tab:other}', 'ref'), token('\\%', 'other')]) {
    assert.equal(referenceOrder('⟦3⟧ ' + source, answer + '⟦3⟧', [...tokens, other]), false)
    assert.equal(referenceOrder(source.replace('of Table', '⟦3⟧ of Table'), answer + '⟦3⟧', [...tokens, other]), false)
  }
})
