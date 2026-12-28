import assert from 'node:assert/strict'
import test from 'node:test'
import { translateOne } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

const signal = new AbortController().signal
function part(payload: string, commands: string[] = []): Segment {
  return { id: 0, file: 'paper.tex', start: 0, end: payload.length, line: 1, kind: 'para',
    status: 'pending', attempts: 0, payload, origLatex: payload.replace(/⟦(\d+)⟧/g, (_, n) => commands[n]),
    tokens: commands.map(raw => ({ kind: raw.startsWith('$') ? 'math' : 'cmd', raw, display: '' })) }
}
const source = [
  'The calibration run involved 6 instruments and 12 technicians who independently measured the optical signal before processing any observations.',
  'During the comparison we recorded 20 samples over 30 intervals and used a separate workflow to reproduce each measurement.',
  'Every one of the 40 independent trials and all 60 controls were checked by a panel convened to confirm the reliability of the observations.',
]
const translations = [
  '校准过程设有⟦0⟧台仪器和⟦1⟧位技术人员，他们在处理观测结果前独立测定光学信号。',
  '我们在比较时分⟦3⟧个时间段记录了⟦2⟧份样本，并用独立流程复现每项测量。',
  '为核实观测结果的可靠性，专家组检查了全部⟦4⟧次独立试验和⟦5⟧个对照。',
]
function tail(offset: number) {
  return translations.map(value => value.replace(/⟦(\d+)⟧/g, (_, n) => '⟦' + (+n + offset) + '⟧'))
}

test('短图题、状态回复、只有型号和空格式不算完成，只重试对应句子', async () => {
  for (const [heading, reply, correct, shift] of [
    ['Overall architecture.', '⟦0⟧⟦1⟧。', '总体架构。', 2],
    ['Overall architecture.', '⟦0⟧Overall architecture.⟦1⟧', '总体架构。', 2],
    ['Overview.', '。', '概述。', 2],
    ['Design details.', '好的。', '设计细节。', 2],
    ['Why choose CellNet7?', '⟦1⟧。', '为何选择⟦1⟧？', 3],
  ] as const) {
    const row = part(['⟦0⟧' + heading + '⟦1⟧', ...source].join(' '), ['\\textbf{', '}'])
    const result = await translateOne(row, {}, async ([, user]) => {
      const pieces = JSON.parse(user.content.split('按顺序翻译以下数组：')[1])
      if (row.attempts === 1) {
        assert.equal(pieces.length, 4)
        return JSON.stringify([reply, ...tail(shift)])
      }
      assert.deepEqual(pieces, ['⟦0⟧' + heading.replace('CellNet7', '⟦1⟧') + '⟦' + (shift - 1) + '⟧'])
      return JSON.stringify([correct])
    }, signal)
    assert.equal(row.attempts, 2)
    assert.equal(result.ok, true, result.reason)
    assert.ok(result.text?.startsWith('\\textbf{' + correct.replace('⟦1⟧', 'CellNet7') + '}'))
  }
})

test('保留独立专名、并列公式、受保护的代码与原文中的状态表达', async () => {
  for (const [heading, tokens, answer, shift] of [
    ['⟦0⟧ and ⟦1⟧.', ['$a$', '$b$'], '⟦0⟧、⟦1⟧。', 2],
    ['⟦0⟧AtlasNet.⟦1⟧', ['\\textbf{', '}'], '⟦0⟧AtlasNet.⟦1⟧', 2],
    ['⟦0⟧read⟦1⟧input⟦2⟧.', ['\\texttt{', '\\_', '}'], '⟦0⟧。', 1],
    ['It is OK.', [], '好的。', 0],
  ] as const) {
    const row = part([heading, ...source].join(' '), [...tokens])
    const result = await translateOne(row, {}, async () => JSON.stringify([answer, ...tail(shift)]), signal)
    assert.equal(result.ok, true, result.reason)
    assert.equal(row.attempts, 1)
  }
})

test('仅检测相同主语的完整肯定句反义，排除条件、否定、引语、其他主语和补语', async () => {
  for (const [en, wrong, right] of [
    ['We failed.', '我们成功了。', '我们失败了。'],
    ['They finally succeeded!', '他们最终失败了！', '他们最终成功了！'],
    ['The model converged.', '模型发散。', '模型收敛。'],
    ['Our algorithms diverge.', '我们的算法均收敛。', '我们的算法均发散。'],
  ]) {
    const row = part(en)
    assert.equal((await translateOne(row, {}, async () => row.attempts === 1 ? wrong : right, signal)).raw, right)
    assert.equal(row.attempts, 2)
  }
  for (const [en, zh] of [
    ['We did not fail.', '我们成功了。'], ['We failed.', '我们没有成功。'],
    ['If it fails, we succeed.', '如果它失败，我们成功。'], ['They reported "we failed".', '他们报告“我们失败”。'],
    ['The attack failed.', '系统成功了。'], ['We failed to converge.', '我们未能收敛。'],
  ]) {
    const row = part(en)
    assert.equal((await translateOne(row, {}, async () => zh, signal)).raw, zh)
    assert.equal(row.attempts, 1)
  }
})

test('漏句导致数组变短不猜测归属，第二轮仍为空则不保存部分译文', async () => {
  const heading = '⟦0⟧Overview.⟦1⟧'
  const row = part([heading, ...source].join(' '), ['\\textbf{', '}'])
  const result = await translateOne(row, {}, async ([, user]) => {
    assert.equal(JSON.parse(user.content.split('按顺序翻译以下数组：')[1]).length, 4)
    return JSON.stringify(['。', ...tail(2).slice(0, row.attempts === 1 ? 2 : 3)])
  }, signal)
  assert.equal(row.attempts, 2)
  assert.equal(result.ok, false)
  assert.equal(result.raw, undefined)
  assert.equal(row.zhPayload, undefined)
})
