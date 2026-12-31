import assert from 'node:assert/strict'
import test from 'node:test'
import type { Segment } from '../src/lib/types'
import { translateOne } from '../src/lib/translate'
import { normalizeMarkers } from '../src/lib/translation-markers'
import { restoreCounts } from '../src/lib/translation-literals'

function segment(payload: string): Segment {
  const tokens = [...payload.matchAll(/⟦\d+⟧/g)].map((_, i) => ({ kind: 'math' as const, display: '', raw: '$x_{' + i + '}$' }))
  return { id: 0, file: 'long.tex', line: 1, kind: 'para', payload, tokens,
    start: 0, end: payload.length, status: 'pending', attempts: 0 }
}
const signal = new AbortController().signal

test('long contributions keep per-sentence checks and retry just the damaged sentence', async () => {
  for (const size of [36, 44, 96]) {
    const sentences = Array.from({ length: size }, (_, i) =>
      'The experiment uses ⟦' + i + '⟧ to evaluate the accuracy of the new method.')
    const target = sentences.map((_, i) => '实验使用⟦' + i + '⟧来评估新方法的准确性。')
    const row = segment(sentences.join(' '))
    const bad = size - 3
    const requests: string[][] = []
    const result = await translateOne(row, {}, async ([, user]) => {
      requests.push(JSON.parse(user.content.split('按顺序翻译以下数组：').at(-1)!))
      return JSON.stringify(requests.length === 1
        ? target.map((s, i) => i === bad ? '我们省略了公式。' : s) : [target[bad]])
    }, signal)
    assert.ok(result.ok, result.reason)
    assert.deepEqual(requests, [sentences, [sentences[bad]]])
    assert.equal(result.raw, target.join(''))
    assert.equal(row.attempts, 2)
  }
})

test('only unambiguous double brackets are restored, with the full ordered set of marker IDs', async () => {
  const source = 'We compare ⟦0⟧ and ⟦1⟧ in 17 runs.'
  for (const value of ['经过17次运行，我们比较[[0]]与[[ 1 ]]。', '经过17次运行，我们比较［［０］］与⟦1⟧。']) {
    const row = segment(source)
    const result = await translateOne(row, {}, async () => value, signal)
    assert.ok(result.ok, result.reason)
    assert.equal(row.attempts, 1)
    assert.equal(result.text, '经过17次运行，我们比较$x_{0}$与$x_{1}$。')
  }
  for (const reply of ['[0] [1]', '[[0]] [[1]', '[[0]] [[0]]', '[[1]] [[0]]', '[[0]] [[2]]',
    '[[0]] [[1]] [2]', '[[0]] [[1]] [[2]]', '[[0］］ [[1]]', '[[0]] [[\n1]]', '[[00]] [[01]]']) {
    assert.equal(normalizeMarkers(source, reply), reply)
  }
  const json = 'We use [[0]] and ⟦0⟧.'
  assert.equal(normalizeMarkers(json, '使用[[0]]。'), '使用[[0]]。')
  const changed = await translateOne(segment(source), {}, async () => '经过18次运行，我们比较[[0]]与[[1]]。', signal)
  assert.equal(changed.ok, false)
})

test('exact mixed-scale quantities retain their original digits, labels and units', async () => {
  const pairs = [
    ['We collected 40K training sentences and used 16K tokens.', '我们收集了4万条训练句子，使用了16K词元。', '我们收集了40K条训练句子，使用了16K词元。'],
    ['We used 1.2M publicly available data.', '我们使用了120万条公开数据。', '我们使用了1.2M条公开数据。'],
    ['We ran 1 million gradient-calculation steps.', '我们进行了100万步梯度计算。', '我们进行了1M步梯度计算。'],
    ['We sampled 30K RGB facial images.', '我们采集了3万张RGB面部图像。', '我们采集了30K张RGB面部图像。'],
    ['We used 427k image-text pairs and 1.44 million examples.', '使用427k个图文对和144万个样本。', '使用427k个图文对和1.44M个样本。'],
  ]
  for (const [source, reply, expected] of pairs) {
    assert.equal(restoreCounts(source, reply), expected)
    const row = segment(source)
    const result = await translateOne(row, {}, async () => reply, signal)
    assert.ok(result.ok, result.reason)
    assert.equal(result.raw, expected)
    assert.equal(row.attempts, 1)
  }
})

test('mixed counts cannot disguise a swapped unit, range, changed value, rate or missing term', () => {
  const source = 'There are 40K training sentences and 16K tokens.'
  for (const reply of ['有4万条验证句子以及16K词元。', '有4万条训练句子以及16K张图片。',
    '有4万条训练句子以及17K词元。', '有4万条训练句子。', '有4万条训练句子以及16K词元/秒。',
    '有16K词元及4万条训练句子。', '有4.1万条训练句子以及16K词元。', '有负4万条训练句子以及16K词元。',
    '有4万条训练句子以及16K词元和16K词元。']) assert.equal(restoreCounts(source, reply), reply)
  for (const [en, zh] of [
    ['Use 30K RGB facial images.', '使用3万张红外面部图像。'],
    ['Use 1.2M publicly available data.', '使用120万个私有样本。'],
    ['We use 1 million gradient-calculation steps.', '使用100万个参数。'],
    ['40K training sentences ⟦0⟧ and 16K tokens.', '4万条训练句子和16K词元⟦0⟧。'],
  ]) assert.equal(restoreCounts(en, zh), zh)
})
