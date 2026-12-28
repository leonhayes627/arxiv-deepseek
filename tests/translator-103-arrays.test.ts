import assert from 'node:assert/strict'
import test from 'node:test'
import { translateOne } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

const source = [
  'Our experiment uses 36 cameras in 12 classrooms to investigate how tiny changes in ambient illumination affect the measured signal.',
  'At each location we record 20 samples of the reflected light and require an average exposure of 50 ms to estimate the noise reliably.',
  'Finally the independent evaluation team checks 18 painted surfaces and selects 10 settings for a detailed assessment of color consistency.',
]
const first = '实验在⟦1⟧间教室中使用⟦0⟧台相机，研究环境光的微小变化如何影响测量信号。'
const left = '我们在每个地点记录⟦2⟧份反射光样本。'
const right = '为可靠地估计噪声，平均曝光时间须为⟦3⟧毫秒。'
const last = '最后，独立评估团队检查⟦4⟧块漆面，选出⟦5⟧个设置进行详细的色彩一致性评估。'
const items = [first, left + right, last]
const signal = new AbortController().signal

async function run(reply: unknown[], repair?: string[], payload = source.join(' '), tokens: Segment['tokens'] = []) {
  const row: Segment = { id: 0, file: 'paper.tex', line: 1, start: 0, end: payload.length,
    kind: 'para', payload, tokens, status: 'pending', attempts: 0 }
  const sent: string[][] = []
  const result = await translateOne(row, {}, async ([, user]) => {
    sent.push(JSON.parse(user.content.split('按顺序翻译以下数组：')[1]))
    return JSON.stringify((row.attempts === 2 && repair) || reply)
  }, signal)
  return { result, sent }
}

test('句号与数组边界不一致时，仅按完整的独占标记归组，无需再请求', async () => {
  const original = await run(items)
  assert.ok(original.result.ok)
  for (const array of [[items.join('')], [first, left + right + last], [first, left, right, last]]) {
    const { result, sent } = await run(array)
    assert.deepEqual(sent, original.sent)
    assert.equal(sent.length, 1)
    assert.deepEqual(result, original.result)
  }
})

test('丢句、跨句标记、错序、重复、附言或无法确定句界时不猜测，不写入部分结果', async () => {
  for (const array of [
    [first, left + right], [first + last], [first, left, left, right, last], [first, right + last],
    [first + left.replace('⟦2⟧', '⟦3⟧') + right + last], [first + last + left + right],
    [first.slice(0, -1) + left + right + last], [first + left + right + last.slice(0, -1)],
    [first + left + '额外说明。' + right + last], [first + left + 'Assistant: ' + right + last],
    [first + left + '⟦3⟧。' + last], [first, left, right, null, last], [first, '', left, right, last],
    [first + left + right.replace('估计', '\\input 估计') + last],
  ]) {
    const { result, sent } = await run(array)
    assert.deepEqual(sent.map(x => x.length), [3, 3])
    assert.equal(result.ok, false)
    assert.equal(result.raw, undefined)
  }
  // The last sentence might have been merged with the preceding item or
  // omitted entirely. A markerless sentence cannot safely be reconstructed.
  const extended = source.join(' ') + ' The results are shown below.'
  for (const ending of ['', '结果如下。']) {
    const { result, sent } = await run([first + left + right + last + ending], undefined, extended)
    assert.deepEqual(sent.map(x => x.length), [4, 4])
    assert.equal(result.ok, false)
  }
  // A formatting command by itself cannot establish sentence identity.
  const spaced = source.join(' ') + ' Results ⟦0⟧follow.'
  const merged = items.join('').replace(/⟦(\d+)⟧/g, (_, id) => '⟦' + (+id + 1) + '⟧') + '结果⟦0⟧如下。'
  const spacedResult = await run([merged], undefined, spaced, [{ kind: 'cmd', raw: '\\quad', display: '' }])
  assert.deepEqual(spacedResult.sent.map(x => x.length), [4, 4])
  assert.equal(spacedResult.result.ok, false)
})

test('重组后保留数值与单位校验，第二轮仍只翻译问题句', async () => {
  for (const wrong of [right.replace('毫秒', '秒'), right.replace('毫秒', '毫秒，另加9毫秒')]) {
    const { result, sent } = await run([first + left + wrong + last], [left + right])
    assert.deepEqual(sent[1], [sent[0][1]])
    assert.equal(sent.length, 2)
    assert.deepEqual(result, (await run(items)).result)
  }
  const { result, sent } = await run([first, '', ''], [left, right, last])
  assert.deepEqual(sent[1], sent[0].slice(1))
  assert.deepEqual(result, (await run(items)).result)
})
