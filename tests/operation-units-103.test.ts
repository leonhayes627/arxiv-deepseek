import assert from 'node:assert/strict'
import test from 'node:test'
import { dataProblem } from '../src/lib/translation-values'
import { conservativeReview } from '../src/lib/translation-review'
import { translateOne } from '../src/lib/translate'
import { restoreCounts } from '../src/lib/translation-literals'
import type { Segment } from '../src/lib/types'

function row(payload: string, zhPayload?: string): Segment {
  return { id: 5, kind: 'para', file: 'model.tex', line: 1, start: 0, end: payload.length, tokens: [],
    status: zhPayload ? 'done' : 'pending', payload, zhPayload, attempts: 0 }
}

test('浮点运算量的完整写法、SI 前缀和中文单位可逐项对应', () => {
  for (const [source, target] of [
    ['The model requires 3.6 billion FLOPs.', '模型需要 3.6 GFLOPs。'],
    ['The model requires 3.6 GFLOPs.', '模型需要 3.6B FLOPs。'],
    ['The encoder uses 750 million FLOPs.', '编码器需要 750 MFLOPs。'],
    ['The two models use 2.1 and 3.6 billion FLOPs.', '两种模型的计算量为 2.1 GFLOPs 和 3.6 GFLOPs。'],
    ['The budget is 2.1 TFLOPs.', '计算预算为 2.1 万亿次浮点运算。'],
    ['The code executes 640 floating-point operations.', '代码执行 640 次浮点操作。'],
    ['The model requires 3.6 billion FLOPs.', '模型需要 3.6 十亿次浮点运算。'],
  ]) {
    assert.equal(dataProblem(source, target, []), undefined, source)
    assert.equal(conservativeReview(row(source, target)), undefined, target)
  }
})

test('计算量、参数量、速率和数量级不可互换', () => {
  for (const [source, target] of [
    ['3.6 GFLOPs', '3.6 TFLOPs'], ['3.6 GFLOPs', '3.6 FLOPs'], ['3.6 GFLOPS', '3.6 MFLOPS'],
    ['3.6 billion FLOPs', '3.6B 个参数'], ['3.6 billion parameters', '3.6B FLOPs'],
    ['3.6 GFLOPs', '3.6 GFLOPs/s'], ['3.6 GFLOPs/s', '3.6 GFLOPs'],
    ['3.6 billion FLOPs per second', '3.6B FLOPs'], ['3.6 TFLOPs/s', '每小时 3.6 TFLOPs'],
    ['3.6 TFLOPs', '每秒 3.6 万亿次浮点运算'], ['3.6 billion FLOPs', '3.6B FLOPs/秒'],
    ['1 MFLOP and 2 GFLOPs', '1 GFLOPs 和 2 MFLOPs'],
  ]) assert.match(dataProblem(source, target, [])!, /单位|量级/, source + ' → ' + target)
  assert.ok(conservativeReview(row('The cost is 3.6 GFLOPs.', '计算量为 3.6 TFLOPs。')))
})

test('浮点运算速率保留分母，中文精确换算仍恢复到原数值', () => {
  const source = 'We report 3.6 billion FLOPs.'
  assert.equal(dataProblem('We achieve 2.1 trillion FLOPs per second.', '每秒 2.1 TFLOPs。', []), undefined)
  assert.equal(dataProblem('We achieve 2.1 GFLOP/s.', '每秒 2.1 十亿次浮点运算。', []), undefined)
  const stored = restoreCounts(source, '计算量为 36 亿次浮点运算。')
  assert.equal(stored, '计算量为 3.6B次浮点运算。')
  assert.equal(dataProblem(source, stored, []), undefined)
  assert.equal(conservativeReview(row(source, '计算量为 36 亿次浮点运算。')), undefined)
  assert.ok(dataProblem(source, restoreCounts(source, '计算量为 37 亿次浮点运算。'), []))
})

test('合法的 GFLOPs 译文首轮即通过，错译为 TFLOPs 被拒', async () => {
  const source = 'The model requires 3.6 billion FLOPs.'
  const good = '模型需要 3.6 GFLOPs。'
  const signal = new AbortController().signal
  let calls = 0
  const answer = await translateOne(row(source), {}, async () => { calls++; return good }, signal)
  assert.equal(answer.ok, true)
  assert.equal(calls, 1)
  assert.equal(answer.raw, good)
  const wrong = await translateOne(row('The model requires 3.6 GFLOPs.'), {}, async () => '模型需要 3.6 TFLOPs。', signal)
  assert.equal(wrong.ok, false)
})
