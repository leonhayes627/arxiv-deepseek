import assert from 'node:assert/strict'
import test from 'node:test'
import type { Segment } from '../src/lib/types'
import { dataProblem } from '../src/lib/translation-values'
import { conservativeReview, unchangedReviewData } from '../src/lib/translation-review'

function row(payload: string, zhPayload: string): Segment {
  return { id: 0, kind: 'para', file: 'paper.tex', line: 1, start: 0, end: payload.length,
    payload, zhPayload, tokens: [], attempts: 1, status: 'done' }
}

test('成功与失败的转换按方向逐项匹配，允许调整两句的顺序', () => {
  const source = 'The filter turns 8 failures into successes and 6 successes into failures.'
  const good = '筛选器将6次成功转为失败、8次失败转为成功。'
  const bad = '筛选器将8次成功转为失败、6次失败转为成功。'
  assert.equal(dataProblem(source, good, []), undefined)
  assert.equal(conservativeReview(row(source, good)), undefined)
  assert.match(dataProblem(source, bad, [])!, /成功.*失败/)
  assert.match(conservativeReview(row(source, bad))!, /成功.*失败/)
  assert.equal(unchangedReviewData(row(source, bad), bad.replace('筛选器', '该筛选器')), false)
})

test('只有原文明确给出成功与失败的双向含义时才解释 up 和 down', () => {
  const source = 'The filter turns 8 failures into successes and 6 successes into failures. A second filter turns 7 up and 9 down.'
  const start = '筛选器将8次失败转为成功、6次成功转为失败。'
  const bad = '第二个筛选器使7次成功转变为失败、9次失败转变为成功。'
  const good = '第二个筛选器使7次失败转变为成功、9次成功转变为失败。'
  assert.match(dataProblem(source, start + bad, [])!, /方向/)
  assert.match(conservativeReview(row(source, start + bad))!, /方向/)
  assert.equal(dataProblem(source, start + good, []), undefined)
  assert.equal(conservativeReview(row(source, start + good)), undefined)
  assert.equal(dataProblem('The filter turns 7 up and 9 down.', bad, []), undefined)
  assert.equal(dataProblem('It turns 4 failures into successes and 4 successes into failures.',
    '它让4次成功转为失败、4次失败转为成功。', []), undefined)
})

test('计数词可用限定语与名词隔开，英文省略名词时仍核实两个数', () => {
  const source = 'We compare twelve tasks with data. The second method helps one.'
  const good = '比较十二个有数据的任务。第二种方法对一个任务有帮助。'
  assert.equal(dataProblem(source, good, []), undefined)
  assert.match(dataProblem(source, good.replace('十二个', '二十二个'), [])!, /数量词/)
  assert.match(dataProblem(source, good.replace('一个任务', '三个任务'), [])!, /数量词/)
  assert.match(dataProblem('We compare twelve tasks.', '比较三个任务。', [])!, /数量词/)
})

test('小写维度单位识别输出和向量，不把任何单独的 d 都解释成维度', () => {
  const times = [{ kind: 'math' as const, raw: '$\\times$', display: '×' }]
  const source = 'The network has a 32-d output and a 32⟦0⟧8-d output.'
  const good = '网络具有32维输出和32⟦0⟧8维输出。'
  assert.equal(dataProblem(source, good, times), undefined)
  assert.equal(dataProblem('A 64-d vector.', '一个64维向量。', []), undefined)
  assert.match(dataProblem(source, good.replace('8维', '8米'), times)!, /单位/)
  assert.match(dataProblem(source, good.replace('32维', '32'), times)!, /单位/)
  assert.equal(dataProblem('A 7-d follow-up.', '7天随访。', []), undefined)
  assert.equal(conservativeReview(row('A 7-d follow-up.', '7天随访。')), undefined)
  assert.match(conservativeReview(row('A 7-d follow-up.', '7维随访。'))!, /单位/)
  assert.match(dataProblem('A 7-d follow-up.', '7维随访。', [])!, /单位/)
})

test('旧稿复核按时间换算词元及样本速率，新译文仍须保留原始数字和单位', () => {
  for (const [source, ok, bad] of [
    ['The decoder emits 12 tokens per millisecond.', '每秒生成12000个词元。', '每秒生成12个词元。'],
    ['We process 40 samples per second.', '每分钟处理2400个样本。', '每分钟处理40个样本。'],
    ['We emit 24tokens/s.', '每分钟1440个令牌。', '每分钟24个令牌。'],
  ]) {
    assert.equal(conservativeReview(row(source, ok)), undefined)
    assert.match(conservativeReview(row(source, bad))!, /速率/)
    assert.match(dataProblem(source, ok, [])!, /数字/)
    assert.match(dataProblem(source, bad, [])!, /单位/)
    assert.equal(unchangedReviewData(row(source, ok), bad), false)
  }
})

test('速率换算不能掩盖上下限或同句其他数据错误', () => {
  const source = 'We emit 12 tokens per millisecond with a latency of 5 ms.'
  assert.equal(conservativeReview(row(source, '每秒生成12000个词元，延迟为5毫秒。')), undefined)
  assert.match(conservativeReview(row(source, '每秒生成12000个词元，延迟为6毫秒。'))!, /数值/)
  const bound = 'At least 12 tokens per millisecond.'
  assert.equal(conservativeReview(row(bound, '每秒至少12000个词元。')), undefined)
  assert.match(conservativeReview(row(bound, '每秒最多12000个词元。'))!, /比较方向/)
})

test('阶段编号连字符不充当负号，实际负值、编号和型号依然严格检查', () => {
  const source = 'Stage-2 uses GPT-3. The change is -4%.'
  const good = '第2阶段使用GPT-3。变化为-4%。'
  assert.equal(dataProblem(source, good, []), undefined)
  for (const bad of [good.replace('-4%', '4%'), good.replace('第2', '第3'), good.replace('GPT-3', 'GPT3')]) {
    assert.match(dataProblem(source, bad, [])!, /数字|型号/)
  }
  assert.match(dataProblem('Step -3 is skipped.', '跳过步骤3。', [])!, /数字/)
  assert.match(dataProblem('Step−3 is skipped.', '跳过步骤3。', [])!, /数字/)
  assert.match(dataProblem('Phase-2.5 radians.', '相位为2.5弧度。', [])!, /数字/)
})

test('全角千位逗号需要原文相同的数字分组，不能合并独立列表项', () => {
  const source = 'The collection contains 2,300 records.'
  assert.equal(dataProblem(source, '共含２，３００条记录。', []), undefined)
  assert.equal(dataProblem(source, '共含2，300条记录。', []), undefined)
  assert.match(dataProblem(source, '共含2，301条记录。', [])!, /数字/)
  assert.match(dataProblem(source, '分别含2和300条记录。', [])!, /数字/)
  assert.match(dataProblem('We test 2 and 300 records.', '测试2300条记录。', [])!, /数字/)
  assert.equal(dataProblem('We test 2 and 300 records.', '测试2，300条记录。', []), undefined)
})
