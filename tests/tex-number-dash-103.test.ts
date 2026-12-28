import assert from 'node:assert/strict'
import test from 'node:test'
import { translateOne } from '../src/lib/translate'
import { dataOrMarker, dataProblem } from '../src/lib/translation-values'
import { conservativeReview } from '../src/lib/translation-review'
import type { Segment } from '../src/lib/types'

function review(payload: string, zhPayload: string) {
  const row: Segment = {
    id: 1, file: 'example.tex', line: 1, kind: 'para', start: 0, end: payload.length,
    status: 'done', attempts: 1, tokens: [], payload, zhPayload,
  }
  return conservativeReview(row)
}

const measurements = (text: string) => text.split(dataOrMarker).filter(chunk => /\d/.test(chunk))

test('正文单词后的 TeX 破折号不会把正值保护为负值，恢复时仍检查正负号', () => {
  for (const dash of ['---', '--', ' ---', '--- ']) {
    const source = 'We use 152 layers' + dash + '8 times as deep.'
    assert.deepEqual(measurements(source), ['152', '8'])
    assert.equal(dataProblem(source, '使用 152 层，深度为原来的 8 倍。', []), undefined)
    assert.match(dataProblem(source, '使用 152 层，深度为原来的 −8 倍。', [])!, /数字/)
    assert.equal(review(source, '使用 152 层，深度为原来的 8 倍。'), undefined)
    assert.match(review(source, '使用 152 层，深度为原来的 −8 倍。')!, /数值/)
  }
})

test('破折号之后的小数与测量值不带负号，分隔符之后真正的负数仍须精确对应', () => {
  assert.deepEqual(measurements('Latency---.5 ms and time---8 ms.'), ['.5', '8'])
  assert.equal(dataProblem('Latency---.5 ms.', '延迟为 0.5 毫秒。', []), undefined)
  assert.equal(dataProblem('Latency---8 ms.', '延迟为 8 毫秒。', []), undefined)
  assert.match(dataProblem('Latency---8 ms.', '延迟为 8 秒。', [])!, /单位/)
  for (const text of ['Loss--- -8 dB.', 'Loss---−8 dB.', 'Loss -8 dB.', 'Loss −8 dB.']) {
    assert.equal(dataProblem(text, '损失为 −8 dB。', []), undefined)
    assert.match(dataProblem(text, '损失为 8 dB。', [])!, /数字/)
    assert.ok(review(text, '损失为 8 dB。'))
  }
})

test('负值区间的右端点不会被当作正文破折号吞掉', () => {
  for (const text of ['Range -5---2 dB.', 'Range -5 -- -2 dB.', 'Range -5--−2 dB.']) {
    const good = '范围为 -5 至 -2 dB。'
    const bad = '范围为 -5 至 2 dB。'
    assert.equal(dataProblem(text, good, []), undefined, text)
    assert.ok(dataProblem(text, bad, []), text)
    assert.equal(review(text, good), undefined, text)
    assert.ok(review(text, bad), text)
  }
  assert.deepEqual(measurements('We use 3--5 samples at -2.5e-3 dB.'), ['3--5', '-2.5e-3'])
})

test('空回复自动补译时不把原排版符号写进最终中文数字', async () => {
  const payload = 'We evaluated 152 layers---8 times as deep as the previous stack, while reducing the cost of training. ' +
    'The architectures used 108 and 64 filters at a resolution of 512 pixels and 120 pixels, respectively.'
  const row: Segment = {
    id: 2, file: 'example.tex', line: 1, kind: 'para', start: 0, end: payload.length,
    status: 'pending', attempts: 0, tokens: [], payload, origLatex: payload,
  }
  let attempts = 0
  const result = await translateOne(row, {}, async ([, prompt]) => {
    if (++attempts === 1) return ''
    assert.match(prompt.content, /layers---⟦1⟧/)
    return '我们评估了 ⟦0⟧ 层网络，深度为之前的 ⟦1⟧ 倍，同时降低了训练成本。' +
      '这些架构分别使用 ⟦2⟧ 和 ⟦3⟧ 个滤波器，分辨率分别为 ⟦4⟧ 像素和 ⟦5⟧ 像素。'
  }, new AbortController().signal)
  assert.ok(result.ok)
  assert.equal(attempts, 2)
  assert.match(result.raw!, /深度为之前的 8 倍/)
  assert.doesNotMatch(result.raw!, /-8|⟦/)
})
