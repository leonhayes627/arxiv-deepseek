import assert from 'node:assert/strict'
import test from 'node:test'
import { translateOne } from '../src/lib/translate'
import { bindingProblem } from '../src/lib/translation-bindings'
import { referenceOrder } from '../src/lib/translation-markers'
import { dataProblem } from '../src/lib/translation-values'
import type { ProtectedToken, Segment } from '../src/lib/types'

const signal = new AbortController().signal
function sample(payload: string, raw: string[] = []): Segment {
  const tokens: ProtectedToken[] = raw.map(text => ({ raw: text, display: '',
    kind: text.startsWith('$') ? 'math' : text.startsWith('\\cite') ? 'cite' : 'cmd' }))
  return { id: 0, kind: 'para', file: 'paper.tex', start: 0, end: payload.length, line: 1, payload, tokens,
    origLatex: payload.replace(/⟦(\d+)⟧/g, (_, i) => raw[i]), status: 'pending', attempts: 0 }
}

test('美元标记必须跟随各自金额，允许整组移动和币种的中英等值表示', async () => {
  const source = 'The prices are ⟦0⟧31.5 and ⟦1⟧17.2 for the two options.'
  const dollars = ['\\$', '\\$']
  const good = '两种方案中，后一种的价格为⟦1⟧17.2，前一种为⟦0⟧31.5。'
  for (const answer of ['两种方案的价格为⟦0⟧17.2和⟦1⟧31.5。', '⟦0⟧两种方案的价格为31.5和⟦1⟧17.2。']) {
    const row = sample(source, dollars)
    const result = await translateOne(row, {}, async () => row.attempts === 1 ? answer : good, signal)
    assert.equal(row.attempts, 2)
    assert.equal(result.raw, good)
  }
  for (const [en, zh, wrong] of [
    ['We paid USD 45 for this study.', '本研究支付了45美元。', '本研究支付了45欧元。'],
    ['The fee is 1,000 euros.', '费用为1000欧元。', '费用为1000英镑。'],
    ['A costs 75 USD and B costs 89 EUR.', 'B 为89欧元，A 为75美元。', 'B 为89美元，A 为75欧元。'],
  ]) {
    assert.equal(dataProblem(en, zh, []), undefined)
    assert.match(dataProblem(en, wrong, [])!, /币种/)
  }
  assert.equal(dataProblem('The price is 82 dollars.', '价格为82加元。', []), undefined)
})

test('三个赋值、指标或引文的循环错配会拦截，整体换序和同量异单位保留', async () => {
  const source = 'We set ⟦0⟧ to 3, ⟦1⟧ to 8, and ⟦2⟧ to 11.'
  const row = sample(source, ['$x$', '$y$', '$z$'])
  const moved = '我们把⟦2⟧设为11，把⟦0⟧设为3，把⟦1⟧设为8。'
  const bad = '我们把⟦0⟧设为8，把⟦1⟧设为11，把⟦2⟧设为3。'
  const result = await translateOne(row, {}, async () => row.attempts === 1 ? bad : moved, signal)
  assert.equal(result.raw, moved)
  assert.equal(row.attempts, 2)
  assert.equal(bindingProblem('⟦0⟧ is 1 m, ⟦1⟧ is 100 cm and ⟦2⟧ is 1000 mm.',
    '⟦0⟧为100厘米，⟦1⟧为1000毫米，⟦2⟧为1米。', row.tokens), null)
  const cites = sample('We compare OakNet~⟦0⟧, TileNet~⟦1⟧ and LeafNet~⟦2⟧.',
    ['\\cite{o}', '\\cite{t}', '\\cite{l}'])
  assert.match(bindingProblem(cites.payload, '我们比较OakNet⟦1⟧、TileNet⟦2⟧与LeafNet⟦0⟧。', cites.tokens)!, /引用/)
  assert.equal(bindingProblem(cites.payload, '我们比较TileNet⟦1⟧、LeafNet⟦2⟧与OakNet⟦0⟧。', cites.tokens), null)
  assert.equal(bindingProblem(cites.payload, '我们比较三种方法⟦0⟧⟦1⟧⟦2⟧。', cites.tokens), null)
  const metrics = 'Precision is 91, recall is 74, and accuracy is 83.'
  assert.match(dataProblem(metrics, '精确率为74，召回率为83，准确率为91。', [])!, /对调/)
  assert.equal(dataProblem(metrics, '召回率为74，准确率为83，精确率为91。', []), undefined)
})

test('图题中括号内单独的百分号可越过完整字体命令，仍禁止穿插、跨公式和移动测量值', async () => {
  const source = '⟦0⟧Error rates (⟦1⟧) of the ⟦2⟧combined model⟦3⟧.⟦4⟧'
  const row = sample(source, ['\\caption{', '\\%', '\\textbf{', '}', '}'])
  row.kind = 'caption'
  const good = '⟦0⟧⟦2⟧组合模型⟦3⟧的错误率（⟦1⟧）。⟦4⟧'
  assert.equal((await translateOne(row, {}, async () => good, signal)).raw, good)
  assert.equal(row.attempts, 1)
  for (const bad of ['⟦0⟧⟦2⟧组合模型（⟦1⟧）⟦3⟧的错误率。⟦4⟧', good.replace('（⟦1⟧）', '4⟦1⟧'),
    good.replace('组合模型', '5'), good.replace('⟦0⟧', ''), good.replace('⟦2⟧', '⟦2⟧⟦1⟧')]) {
    assert.equal(referenceOrder(source, bad, row.tokens), false)
  }
  assert.equal(referenceOrder(source.replace('(⟦1⟧)', '4⟦1⟧'), good, row.tokens), false)
  const mixed = sample('⟦0⟧Errors (⟦1⟧) of ⟦2⟧x⟦3⟧ and ⟦4⟧.⟦5⟧', ['\\caption{', '\\%', '\\emph{', '}', '$a$', '}'])
  assert.equal(referenceOrder(mixed.payload, '⟦0⟧⟦2⟧x⟦3⟧和⟦4⟧的误差（⟦1⟧）。⟦5⟧', mixed.tokens), false)
})

test('拒绝混入布尔值或空值的多条 JSON、状态前缀和只替换句号的英文，保留真实引文', async () => {
  const sentence = 'The signal processing procedure was repeated at three independent laboratories.'
  const en = 'We saved the files. ' + sentence
  const zh = '我们保存了文件。三家独立实验室重复了信号处理过程。'
  for (const invalid of [JSON.stringify([null, zh]), JSON.stringify([false, { translation: zh }]),
    JSON.stringify([[zh]]), '【译文】' + zh, '我们保存了文件。' + sentence.slice(0, -1) + '。',
    '我们保存了文件。' + sentence.slice(0, -1).replace('was ', 'was  ')]) {
    const row = sample(en)
    assert.equal((await translateOne(row, {}, async () => row.attempts === 1 ? invalid : zh, signal)).raw, zh)
    assert.equal(row.attempts, 2)
  }
  for (const [source, answer] of [['Example: "' + sentence + '"', '示例：“' + sentence + '”'],
    ['[Translation] Trial results.', '[译文] 试验结果。'], ['[1,2] Input signals.', '[1,2] 输入信号。']]) {
    const row = sample(source)
    assert.equal((await translateOne(row, {}, async () => answer, signal)).raw, answer)
    assert.equal(row.attempts, 1)
  }
})
