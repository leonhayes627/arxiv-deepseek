import assert from 'node:assert/strict'
import test from 'node:test'
import { translateOne, translateSegments } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

const coast = 'We collected raw recordings from weather stations throughout coastal regions and archived them for public access.'
const memory = 'An adaptive optimizer reduces computational memory usage by discarding redundant checkpoints during numerical training.'
const study = 'Previous studies demonstrate consistent improvements across several independent experiments using randomized initialization strategies.'
const a = '我们从沿海地区的气象站收集了原始记录，并将其归档供公众查阅。'
const b = '自适应优化器在数值训练期间丢弃冗余检查点，从而减少了计算所需的内存。'
const c = '以往研究在采用随机初始化策略的多项独立实验中均观察到持续改善。'
const signal = new AbortController().signal
const pair = coast + ' ' + memory

function row(payload: string, kind: Segment['kind'] = 'para', tokens: Segment['tokens'] = []): Segment {
  return { id: 0, file: 'sample.tex', start: 0, end: payload.length, line: 1, kind,
    attempts: 0, status: 'pending', payload, origLatex: payload, tokens }
}

test('整段回复重复长句或漏译整句时仅用现有的第二轮重试，不能直接删去其中一句', async () => {
  for (const [source, mixed, correct] of [
    [pair, a + a, a + b], [pair, a + a + b, a + b], [pair, a + b + b, a + b],
    [pair, a + memory, a + b], [pair, a + memory.slice(0, -1) + '。', a + b],
    [study + ' ' + coast, study + a, c + a],
  ]) {
    const seg = row(source)
    const result = await translateOne(seg, {}, async ([, request]) => {
      assert.ok(request.content.endsWith(source))
      if (seg.attempts === 1) return mixed
      assert.match(request.content, /相同译文|未翻译的原句/)
      return correct
    }, signal)
    assert.equal(seg.attempts, 2, mixed)
    assert.equal(result.raw, correct, result.reason)
  }
})

test('两轮都错误时保留原文，不重新翻译已通过或人工校对的相邻段落', async () => {
  for (const reply of [a + a, a + memory]) {
    const current = row(pair)
    const saved: Segment = { ...row(coast), id: 1, status: 'done', zhPayload: a, reviewed: true }
    const old = structuredClone(saved)
    let calls = 0
    await translateSegments([current, saved], { context: {}, complete: async () => { calls++; return reply } })
    assert.equal(calls, 2)
    assert.equal(current.status, 'fallback')
    assert.equal(current.zhLatex, pair)
    assert.equal(current.zhPayload, undefined)
    assert.deepEqual(saved, old)
  }
})

test('原文重复、复述、专名、标题、引语和按各自标记出现的公式仍一次通过', async () => {
  const marked = coast.slice(0, -1) + ' ⟦0⟧. ' + memory.slice(0, -1) + ' ⟦1⟧.'
  const symbols = ['$x$', '$y$'].map(raw => ({ kind: 'math' as const, raw, display: '' }))
  const cases: [Segment, string][] = [
    [row(coast + ' ' + coast), a + a],
    [row(coast + ' In other words, ' + memory), a + a],
    [row(pair.replace('optimizer', 'Atlas optimizer')), a + a],
    [row(pair, 'title'), a + memory],
    [row('We cite the title. ' + memory), '我们引用论文标题。' + memory],
    [row(pair), a + '“' + memory + '”'],
    [row(pair.replace('usage', 'usage x')), a + memory.replace('usage', 'usage x')],
    [row(marked, 'para', symbols), a.slice(0, -1) + '⟦0⟧。' + a.slice(0, -1) + '⟦1⟧。'],
  ]
  for (const [seg, reply] of cases) {
    const result = await translateOne(seg, {}, async () => reply, signal)
    assert.equal(result.raw, reply, result.reason)
    assert.equal(seg.attempts, 1)
  }
})
