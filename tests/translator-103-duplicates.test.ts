import assert from 'node:assert/strict'
import test from 'node:test'
import { translateOne, translateSegments } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

const optics = 'The model estimates optical signals from isolated markers captured during separate nighttime laboratory procedures.'
const motion = 'The model generates navigation trajectories before mobile robots approach complicated manufacturing environments.'
const variant = 'The model evaluates light impulses through individual fiducials acquired under independent evening experimental protocols.'
const controls = 'We evaluated 5 devices, 10 sensors and 15 actuators during 20 trials, using 25 workers and 30 different instruments to confirm each result.'
const a = '该模型根据独立夜间实验流程中采集的孤立标记来估算光学信号。'
const b = '该模型在移动机器人接近复杂制造环境之前生成导航轨迹。'
const c = '我们在⟦3⟧次试验中评估了⟦0⟧台设备、⟦1⟧个传感器和⟦2⟧个执行器，并由⟦4⟧位工作人员使用⟦5⟧台不同仪器确认每项结果。'

function paragraph(first = optics, second = motion, tokens: Segment['tokens'] = []): Segment {
  const payload = [first, second, controls].join(' ')
  return { id: 0, file: 'example.tex', line: 1, start: 0, end: payload.length, kind: 'para', payload,
    status: 'pending', attempts: 0, tokens, enText: payload,
    origLatex: payload.replace(/⟦(\d+)⟧/g, (_, id) => tokens[Number(id)].raw) }
}

test('只有一个普通长词相同的不同长句发生整句复制时，只重试冲突项，批次内相同原文共用结果', async () => {
  for (const repaired of [true, false]) {
    const saved: Segment = { ...paragraph(), id: 2, status: 'done', reviewed: true, zhPayload: '人工确认过的旧版本' }
    const rows = [paragraph(), { ...paragraph(), id: 1, file: 'other.tex' }, structuredClone(saved)]
    const sent: string[][] = []
    const commits: number[][] = []
    await translateSegments(rows, { context: {}, concurrency: 1, complete: async ([, user]) => {
      sent.push(JSON.parse(user.content.split('按顺序翻译以下数组：')[1]))
      return JSON.stringify(sent.length === 1 ? [a, a, c] : [a, repaired ? b : a])
    }, onProgress: async (_done, _total, group) => {
      if (group) commits.push(group.map(r => r.id))
    } })
    assert.deepEqual(sent.map(s => s.length), [3, 2])
    assert.deepEqual(sent[1], [optics, motion])
    assert.deepEqual(commits, [[0, 1]])
    assert.deepEqual(rows[2], saved)
    assert.deepEqual(rows.slice(0, 2).map(r => r.attempts), [2, 0])
    for (const row of rows.slice(0, 2)) {
      assert.equal(row.status, repaired ? 'done' : 'fallback')
      assert.equal(row.zhLatex, rows[0].zhLatex)
      assert.equal(row.zhPayload, rows[0].zhPayload)
      if (repaired) {
        assert.ok(row.zhPayload!.startsWith(a + b))
        assert.match(row.zhPayload!, /20次试验中评估了5台设备、10个传感器和15个执行器/)
      } else {
        assert.equal(row.zhPayload, undefined)
        assert.equal(row.zhLatex, row.origLatex)
        assert.match(row.error!, /原文不同却返回了相同译文/)
      }
    }
  }
})

test('真重复、同义改写、引语和相同专名不因新判据被迫重试', async () => {
  for (const [first, second] of [
    [optics, optics], [optics, optics.replace('estimates', 'measures')], [optics, 'In other words, ' + variant],
    [optics.replace('model', 'VLA model'), variant.replace('model', 'VLA model')],
    [optics.replace('The model', 'Aster'), variant.replace('The model', 'Aster')],
    [optics.replace('optical signals', '"optical signals"'), variant.replace('light impulses', '"light impulses"')],
    [optics, variant.replace('impulses', 'signals')],
  ]) {
    const row = paragraph(first, second)
    const result = await translateOne(row, {}, async () => JSON.stringify([a, a, c]), new AbortController().signal)
    assert.ok(result.ok, result.reason)
    assert.equal(row.attempts, 1)
  }
})

test('两段相同说明各有独立引用时，不因中文相同而合并标记或重发', async () => {
  const tokens = ['a', 'b'].map(id => ({ kind: 'cite' as const, raw: '\\cite{' + id + '}', display: '' }))
  const row = paragraph(optics.slice(0, -1) + '~⟦0⟧.', variant.slice(0, -1) + '~⟦1⟧.', tokens)
  const body = a.slice(0, -1)
  const reply = [body + '⟦0⟧。', body + '⟦1⟧。', c.replace(/⟦(\d+)⟧/g, (_, n) => '⟦' + (+n + 2) + '⟧')]
  const result = await translateOne(row, {}, async () => JSON.stringify(reply), new AbortController().signal)
  assert.equal(row.attempts, 1)
  assert.ok(result.text?.startsWith(body + '\\cite{a}。' + body + '\\cite{b}。'), result.reason)
})
