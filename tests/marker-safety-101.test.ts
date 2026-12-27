import assert from 'node:assert/strict'
import test from 'node:test'
import { correctedRows } from '../src/lib/corrections'
import { restorePayload } from '../src/lib/latex/restore'
import { bindingProblem } from '../src/lib/translation-bindings'
import { recoverEnvelope, recoverLiterals, referenceOrder } from '../src/lib/translation-markers'
import { translateOne } from '../src/lib/translate'
import type { ProtectedToken, Segment } from '../src/lib/types'

function example(payload: string, values: string[]): Segment {
  const origLatex = payload.replace(/⟦(\d+)⟧/g, (_, n) => values[Number(n)])
  const tokens = values.map((raw): ProtectedToken => ({
    raw, display: raw,
    kind: raw.startsWith('$') ? 'math' : raw.startsWith('\\ref') ? 'ref' : raw.startsWith('\\cite') ? 'cite' : 'cmd',
  }))
  return { id: 0, kind: 'para', file: 'sample.tex', line: 1, start: 0, end: origLatex.length,
    origLatex, payload, tokens, status: 'fallback', attempts: 0 }
}

function permutations(parts: string[]): string[][] {
  if (!parts.length) return [[]]
  return parts.flatMap((part, i) => permutations(parts.filter((_, j) => i !== j)).map(rest => [part, ...rest]))
}

test('完整专名和文献可一起换序，不能移动没有唯一归属的引用或跨越公式', () => {
  const names = example('DataBridge Series~II~⟦0⟧, built on Example Sim~⟦1⟧, has many tasks.',
    ['\\cite{data}', '\\cite{sim}'])
  assert.equal(referenceOrder(names.payload, '基于Example Sim⟦1⟧构建的DataBridge Series II⟦0⟧有多项任务。', names.tokens), true)
  assert.equal(referenceOrder(names.payload, '基于Another Sim⟦1⟧构建的DataBridge Series II⟦0⟧有多项任务。', names.tokens), false)
  const model = example('Model-2~⟦0⟧ is reported in ⟦1⟧.', ['\\cite{m}', '\\ref{sec}'])
  assert.equal(referenceOrder(model.payload, '⟦1⟧中列出了Model-2⟦0⟧。', model.tokens), true)
  assert.equal(referenceOrder(model.payload, '⟦1⟧中列出了PreModel-2⟦0⟧。', model.tokens), false)
  assert.equal(referenceOrder(model.payload, '⟦1⟧中列出了Model-2⟦0⟧和Model-2。', model.tokens), false)
  const math = example('Model-2~⟦0⟧ is ⟦1⟧ in ⟦2⟧.', ['\\cite{m}', '$f$', '\\ref{sec}'])
  assert.equal(referenceOrder(math.payload, '⟦2⟧中⟦1⟧代表Model-2⟦0⟧。', math.tokens), false)
})

test('检查五个单元的全部排列，引用只能跨过完整代码和括号内的百分号', () => {
  const code = '⟦0⟧route⟦1⟧map⟦2⟧'
  const parts = [code, '⟦3⟧', '(⟦4⟧)', '⟦5⟧', '⟦6⟧']
  const row = example(parts.join(' and '), ['\\texttt{', '\\_', '}', '\\ref{sec:r}', '\\%', '$x$', '\\cite{item}'])
  const valid = new Set(['01234', '10234', '02134'])
  for (const order of permutations(parts)) {
    const ids = order.map(p => parts.indexOf(p)).join('')
    assert.equal(referenceOrder(row.payload, order.join('和'), row.tokens), valid.has(ids), ids)
  }
  for (const bad of [
    row.payload.replace(code, '⟦0⟧route⟦3⟧⟦1⟧map⟦2⟧').replace(' and ⟦3⟧', ''),
    row.payload.replace('route', 'other'),
    row.payload.replace('(⟦4⟧)', '32⟦4⟧'),
    row.payload.replace('⟦6⟧', '⟦3⟧'),
  ]) assert.equal(referenceOrder(row.payload, bad, row.tokens), false, bad)
})

test('手工校对可前置章节引用，不能把引用移入代码、交换公式和代码或改写数值', () => {
  const code = '⟦0⟧route⟦1⟧map⟦2⟧'
  const row = example('We invoke ' + code + ' in Section~⟦3⟧ for 18 runs with ⟦4⟧.',
    ['\\texttt{', '\\_', '}', '\\ref{sec:r}', '$x$'])
  const save = (text: string) => correctedRows([row], [{ id: row.id, text }])[0].zhLatex
  const good = '按第⟦3⟧节的方法调用' + code + '，使用⟦4⟧运行18次。'
  assert.equal(save(good), '按第\\ref{sec:r}节的方法调用\\texttt{route\\_map}，使用$x$运行18次。')
  for (const bad of [
    good.replace('18', '81'),
    good.replace('⟦3⟧', '').replace('route', 'route⟦3⟧'),
    '使用⟦4⟧按第⟦3⟧节的方法调用' + code + '运行18次。',
    good.replace('⟦4⟧', '⟦3⟧'),
  ]) assert.throws(() => save(bad))
  assert.equal(row.zhLatex, undefined)
})

test('缺失外层图注和句内整段强调时只补首尾，不推测内部公式、引用和百分号', () => {
  const first = '⟦0⟧⟦1⟧At ⟦2⟧, see ⟦3⟧.⟦4⟧'
  const last = 'It reaches 12⟦5⟧.⟦6⟧'
  const row = example(first + ' ' + last, ['\\caption{', '\\emph{', '$x$', '\\ref{fig:r}', '}', '\\%', '}'])
  const body = '在⟦2⟧处，参见⟦3⟧。'
  const end = recoverEnvelope('该值达到12⟦5⟧。', last, row)
  assert.equal(end, '该值达到12⟦5⟧。⟦6⟧')
  for (const input of [body, '⟦0⟧' + body, '⟦1⟧' + body + '⟦4⟧']) {
    const start = recoverEnvelope(input, first, row)
    assert.equal(start, '⟦0⟧⟦1⟧' + body + '⟦4⟧')
    assert.equal(restorePayload(start + end, row.tokens, row.origLatex).latex,
      '\\caption{\\emph{在$x$处，参见\\ref{fig:r}。}该值达到12\\%。}')
  }
  for (const input of [body.replace('⟦2⟧', ''), body.replace('⟦3⟧', ''), body.replace('⟦3⟧', '⟦2⟧')]) {
    const text: string = recoverEnvelope(input, first, row) + end
    assert.equal(restorePayload(text, row.tokens, row.origLatex).ok, false)
  }
  for (const bad of ['在⟦0⟧⟦2⟧处。', '⟦1⟧⟦0⟧' + body, '⟦0⟧⟦0⟧' + body, body + '⟦4⟧文字']) {
    assert.equal(recoverEnvelope(bad, first, row), bad)
  }
})

test('精确字面量只能恢复本句中的唯一标记，不从相邻百分数、路径或型号中截取', () => {
  const aliases = new Map([['⟦1⟧', 'step_on'], ['⟦2⟧', '42%'], ['⟦3⟧', 'Nova-8'], ['⟦4⟧', 'step_off']])
  const recover = (text: string) => recoverLiterals(text, '⟦1⟧, ⟦2⟧, ⟦3⟧.', aliases)
  assert.equal(recover('调用step_on，比例42%，使用Nova-8。'), '调用⟦1⟧，比例⟦2⟧，使用⟦3⟧。')
  for (const bad of ['step_off', 'step_on和step_on', 'lib/step_on', 'step_on.py', 'step_on_v2', '⟦1⟧和step_on',
    '142%', '0.42%', '-42%', '−42%', '+42%', '42%和42%', 'Nova-81', 'Nova-8.1', 'Nova-8-large']) {
    assert.equal(recover(bad), bad)
  }
})

test('型号、测量值和公式可与各自的引用整组换序，不能只把两个引用互换', () => {
  for (const [source, good, bad, raw] of [
    ['We cite Atlas-7~⟦0⟧ and Beta-2~⟦1⟧.',
      '我们引用Beta-2⟦1⟧和Atlas-7⟦0⟧。', '我们引用Beta-2⟦0⟧和Atlas-7⟦1⟧。', []],
    ['We report 12 ms~⟦0⟧ and 40 ms~⟦1⟧.',
      '我们报告40毫秒⟦1⟧和12毫秒⟦0⟧。', '我们报告12毫秒⟦1⟧和40毫秒⟦0⟧。', []],
    ['We report ⟦0⟧~⟦1⟧ and ⟦2⟧~⟦3⟧.',
      '分别为⟦2⟧⟦3⟧与⟦0⟧⟦1⟧。', '分别为⟦2⟧⟦1⟧与⟦0⟧⟦3⟧。', ['$x$', '\\cite{x}', '$y$', '\\cite{y}']],
    ['We report 17⟦0⟧~⟦1⟧ and 28⟦2⟧~⟦3⟧.',
      '结果为28⟦2⟧⟦3⟧和17⟦0⟧⟦1⟧。', '结果为17⟦0⟧⟦3⟧和28⟦2⟧⟦1⟧。', ['\\%', '\\cite{a}', '\\%', '\\cite{b}']],
  ] as const) {
    const { tokens } = example(source, raw.length ? [...raw] : ['\\cite{a}', '\\cite{b}'])
    assert.equal(bindingProblem(source, good, tokens), null, good)
    assert.match(bindingProblem(source, bad, tokens)!, /引用/, bad)
  }
})

test('只在两个明确赋值互换时提示，允许公式和数值一起换序或等值换算', () => {
  const input = 'We set ⟦0⟧ to 3 and ⟦1⟧ to 8.'
  const { tokens } = example(input, ['$x$', '$y$'])
  const check = (source: string, value: string) => bindingProblem(source, value, tokens)
  assert.equal(check(input, '将⟦1⟧设为8，⟦0⟧设为3。'), null)
  assert.match(check(input, '将⟦1⟧设为3，⟦0⟧设为8。')!, /赋值/)
  assert.match(check(input, '将⟦0⟧设为8，⟦1⟧设为3。')!, /赋值/)
  assert.match(check('⟦0⟧ = -2.5 and ⟦1⟧ = 3.1.', '⟦0⟧等于3.1，⟦1⟧等于−2.5。')!, /赋值/)
  assert.match(check('We set ⟦0⟧ to 5ms and ⟦1⟧ to 7ms.', '将⟦0⟧设为7毫秒，⟦1⟧设为5毫秒。')!, /赋值/)
  assert.equal(check('⟦0⟧ is 100 cm and ⟦1⟧ is 1 m.', '⟦0⟧为1米，⟦1⟧为100厘米。'), null)
  assert.equal(check('⟦0⟧ is 2 kg and ⟦1⟧ is 2000 g.', '⟦0⟧为2000克，⟦1⟧为2千克。'), null)
  assert.equal(check('From ⟦0⟧ to 3 and from ⟦1⟧ to 8.', '从⟦1⟧到8，从⟦0⟧到3。'), null)
  assert.equal(check(input, '选取的数值为8和3，分别对应⟦1⟧和⟦0⟧。'), null)
})

test('直接附在完整代码后的引用不能移到另一个标识符，重复引用和普通语序不作推断', () => {
  const a = '⟦0⟧gate⟦1⟧on⟦2⟧', b = '⟦4⟧sync⟦5⟧off⟦6⟧'
  const source = 'We invoke ' + a + '~⟦3⟧ then ' + b + '.'
  const { tokens } = example(source, ['\\texttt{', '\\_', '}', '\\cite{gate}', '\\texttt{', '\\_', '}'])
  assert.equal(bindingProblem(source, '先调用' + a + '⟦3⟧，再调用' + b + '。', tokens), null)
  assert.match(bindingProblem(source, '先调用' + a + '，再调用' + b + '⟦3⟧。', tokens)!, /代码/)
  assert.equal(bindingProblem(source, '据文献⟦3⟧，先调用' + a + '，再调用' + b + '。', tokens), null)
  const repeated = example('12 ms~⟦0⟧ and 40 ms~⟦1⟧.', ['\\cite{same}', '\\cite{same}'])
  assert.equal(bindingProblem(repeated.payload, '40毫秒⟦0⟧和12毫秒⟦1⟧。', repeated.tokens), null)
  const converted = example('100 cm~⟦0⟧ and 1 m~⟦1⟧.', ['\\cite{a}', '\\cite{b}'])
  assert.equal(bindingProblem(converted.payload, '1米⟦0⟧和100厘米⟦1⟧。', converted.tokens), null)
})

test('模型输出恢复代码名后仍校验引用的归属，人工校对也不能绕过', async () => {
  const source = 'We invoke ⟦0⟧gate⟦1⟧on⟦2⟧~⟦3⟧ then ⟦4⟧sync⟦5⟧off⟦6⟧.'
  const row = example(source, ['\\texttt{', '\\_', '}', '\\cite{gate}', '\\texttt{', '\\_', '}'])
  const bad = '先调用⟦0⟧gate⟦1⟧on⟦2⟧，然后调用⟦4⟧sync⟦5⟧off⟦6⟧⟦3⟧。'
  assert.throws(() => correctedRows([row], [{ id: row.id, text: bad }]), /引用/)
  const result = await translateOne(row, {}, async () => row.attempts === 1
    ? '先调用gate_on，然后调用sync_off⟦1⟧。'
    : '先调用gate_on⟦1⟧，然后调用sync_off。', new AbortController().signal)
  assert.equal(row.attempts, 2)
  assert.equal(result.text, '先调用\\texttt{gate\\_on}\\cite{gate}，然后调用\\texttt{sync\\_off}。')
  const model = example('We cite Atlas-7~⟦0⟧ and Beta-2~⟦1⟧.', ['\\cite{a}', '\\cite{b}'])
  assert.throws(() => correctedRows([model], [{ id: 0, text: '引用Beta-2⟦0⟧和Atlas-7⟦1⟧。' }]), /引用/)
})

test('分句恢复嵌套命令后仍核对赋值，第二次只重翻错配的句子', async () => {
  const first = '⟦0⟧⟦1⟧We set ⟦2⟧ to 3 and ⟦3⟧ to 8.⟦4⟧'
  const tail = 'We reran each measurement under a second set of operating conditions and recorded the exact response ' +
    'from the instrument before averaging the observations, so that a separate team of reviewers could verify ' +
    'the reported statistics and reproduce the comparison on another machine using the procedure described in this section.⟦5⟧'
  const translated = '我们在另一组工作条件下重复各项测量，并在求观测平均值前记录仪器的精确读数，以便独立复核小组核验报告中的统计量，并按本节的流程在另一台机器上复现比较结果。'
  const row = example(first + ' ' + tail, ['\\caption{', '\\textbf{', '$x$', '$y$', '}', '}'])
  row.kind = 'caption'
  const result = await translateOne(row, {}, async ([, prompt]) => {
    const items = JSON.parse(prompt.content.split('按顺序翻译以下数组：')[1])
    assert.deepEqual(items, row.attempts === 1 ? [first, tail] : [first])
    return JSON.stringify(row.attempts === 1
      ? ['我们将⟦2⟧设为8，将⟦3⟧设为3。', translated]
      : ['我们将⟦2⟧设为3，将⟦3⟧设为8。'])
  }, new AbortController().signal)
  assert.equal(row.attempts, 2)
  assert.equal(result.text, '\\caption{\\textbf{我们将$x$设为3，将$y$设为8。}' + translated + '}')
})

test('整段模型输出允许有对应关系的换序，拒绝只移动公式或引用', async () => {
  const cases = [
    ['We set ⟦0⟧ to 3 and ⟦1⟧ to 8.', ['$x$', '$y$'],
      '我们将⟦1⟧设为8，将⟦0⟧设为3。', '我们将⟦1⟧设为3，将⟦0⟧设为8。'],
    ['We report 12 ms~⟦0⟧ and 40 ms~⟦1⟧.', ['\\cite{a}', '\\cite{b}'],
      '我们报告40毫秒⟦1⟧和12毫秒⟦0⟧。', '我们报告12毫秒⟦1⟧和40毫秒⟦0⟧。'],
  ] as const
  for (const [source, raw, good, bad] of cases) {
    for (const answer of [good, bad]) {
      const row = example(source, [...raw])
      const result = await translateOne(row, {}, async () => answer, new AbortController().signal)
      assert.equal(result.ok, answer === good)
      assert.equal(row.attempts, answer === good ? 1 : 2)
    }
  }
})
