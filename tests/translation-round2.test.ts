import { test } from 'node:test'
import assert from 'node:assert/strict'
import { translateOne, translateSegments } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

function segment(payload: string, rawTokens: string[] = []): Segment {
  const tokens = rawTokens.map(raw => ({ kind: raw.startsWith('$') ? 'math' as const : 'cmd' as const, raw, display: '' }))
  const origLatex = payload.replace(/⟦(\d+)⟧/g, (_, i) => tokens[Number(i)].raw)
  return { id: 1, file: 'main.tex', line: 1, start: 0, end: origLatex.length,
    payload, tokens, origLatex, kind: 'para', status: 'pending', attempts: 0 }
}

// Exercise the actual completion path, including the existing single retry.
// On a failure, verify the reason seen before temporary retry markers exist.
async function check(cases: [string, string, RegExp | true, string[]?][]) {
  for (const [source, target, outcome, tokens] of cases) {
    const row = segment(source, tokens)
    const original = structuredClone(row.tokens)
    let retry = ''
    const result = await translateOne(row, {}, async messages => {
      if (row.attempts === 2) retry = messages[1].content.match(/上次问题：(.*?)。/)?.[1] ?? ''
      return target
    }, new AbortController().signal)
    const detail = source + ' → ' + target + ' (' + retry + ')'
    assert.equal(result.ok, outcome === true, detail)
    assert.equal(row.attempts, outcome === true ? 1 : 2, detail)
    if (outcome !== true) assert.match(retry, outcome, detail)
    assert.deepEqual(row.tokens, original)
  }
}

test('小数点、全角数字、千位分隔和科学计数法只允许等价写法', async () => {
  await check([
    ['We measure .5 mm.', '测得0.5毫米。', true],
    ['We measure .5 mm.', '测得5毫米。', /数字/],
    ['We measure 12.50 mm.', '测得１２．５０毫米。', true],
    ['We measure 12.50 mm.', '测得12.5毫米。', /数字/],
    ['The sample rate is 1,024Hz.', '采样率为1024赫兹。', true],
    ['The sample rate is 1,024Hz.', '采样率为1至024赫兹。', /数字/],
    ['We use 1,234,567.89 samples.', '使用1\u202f234\u202f567.89个样本。', true],
    ['The score is 8.', '得分为8，满分为９。', /数字/],
    ['The difference is − 0.8.', '差值为负0.8。', true],
    ['The difference is − 0.8.', '差值为0.8。', /数字/],
    ['The score is 8.', '得分为负8。', /数字/],
    ['We set the rate to 2e5.', '速率设为5e2。', /数字/],
    ['We use 3.4e−5.', '使用3.4和-5。', /数字/],
    ['We use 3 × 10⁻⁵.', '使用3×10^-5。', true],
    ['We use 3 × 10^5.', '使用5×10^3。', /科学计数法/],
    ['The score is 8 ± 2.', '得分为2±8。', /误差/],
  ])
})

test('物理单位、前缀和量级与数值绑定，共用单位可展开', async () => {
  await check([
    ['We measured 50 ms and 80 s.', '结果为50秒和80毫秒。', /单位/],
    ['We measured 50 ms.', '测得50。', /单位/],
    ['We measured 50 ms.', '测得50万毫秒。', /单位/],
    ['This takes 3 hours.', '耗时3个小时。', true],
    ['The size is 3⟦0⟧mm.', '尺寸为3⟦0⟧厘米。', /单位/, ['\\,']],
    ['We require ⟦0⟧ minutes.', '需要⟦0⟧小时。', /单位/, ['$t$']],
    ['We use 1,000 records.', '使用1000万条记录。', /数量级/],
    ['We use 12 million tokens.', '使用12亿个词元。', /数量级/],
    ['The model has 7B parameters.', '模型有7M个参数。', /数量级/],
    ['This uses 5 MB.', '此项使用了5 Mb。', /单位/],
    ['This uses 3D shapes.', '使用3K形状。', /单位/],
    ['We use 3 to 5 mm.', '使用3毫米至5毫米。', true],
    ['We use 3 and 4 mm, and run 5 tests.', '使用3和4毫米，运行5毫米测试。', /单位/],
    ['We measured 93, 73, and 91 percent.', '测得93%、73%和91%。', true],
    ['We measured 13⟦0⟧.', '测得13⟦0⟧%。', /百分比/, ['\\%']],
    ['We measured 13 points.', '测得13%。', /百分比/],
    ['The gain is 4.6 percentage points.', '提高4.6个百分点。', true],
    ['The gain is 4.6 percentage points.', '提高4.6。', /单位/],
    ['The success rate varies by 0.7 points.', '成功率变化了0.7个百分点。', true],
    ['We use 3 points in space.', '使用空间中的3个百分点。', /单位/],
  ])
})

test('复合词、中文量词和上下文里的其他数字不被强制加上单位', async () => {
  await check([
    ['We store UTF-8 bytes.', '保存UTF-8编码的字节。', true],
    ['We use 32-bit models.', '使用32位模型。', true],
    ['We save at 10-minute intervals.', '我们每10分钟保存一次。', true],
    ['We evaluate 6-D poses.', '评估6维位姿。', true],
    ['We use 4 pixels.', '使用4个像素。', true],
    ['We exclude components with fewer than 50 pixels.', '剔除像素数少于50的连通分量。', true],
    ['We command arm 1 to 0.008 m.', '指令机械臂1每根手指设为0.008米。', true],
    ['We train on VOC 2007 and 16k images.', '使用VOC 2007中的16k张图像训练。', true],
    ['We trained on three tasks.', '我们在二十项任务上训练。', /数量词/],
    ['We test two models.', '我们测试两个模型。', true],
    ['We ran three experiments.', '我们进行了四次实验。', /数量词/],
  ])
})

test('区间、比较边界和公式标记允许等价换序，拒绝反向或连接词丢失', async () => {
  const xy = ['$x$', '$y$']
  await check([
    ['We use rows 3--8.', '我们使用第3至8行。', true],
    ['We use rows 3--8.', '我们使用第8至3行。', /范围/],
    ['We use rows 3--8.', '我们使用第3和8行。', /范围/],
    ['We use rows 1, 3--8.', '我们使用第1、8至3行。', /范围/],
    ['We use the range -8 to -3.', '我们使用-3至-8的区间。', /范围/],
    ['We use between 40 and 258 images.', '我们使用258至40张图像。', /范围/],
    ['We use between 40 and 258 images.', '图像数量介于40和258之间。', true],
    ['We require at least 12 samples.', '要求至多12个样本。', /比较方向/],
    ['We require at most 3 ms.', '需要3毫秒以上。', /比较方向/],
    ['The path stays no more than 1⟦0⟧cm below its endpoints.', '路径不高于其端点1⟦0⟧cm以上。', /比较方向/, ['\\,']],
    ['The path stays no more than 1⟦0⟧cm below its endpoints.', '路径低于端点的距离不超过1⟦0⟧cm。', true, ['\\,']],
    ['We require at least 98⟦0⟧.', '要求达到98⟦0⟧以上。', true, ['\\%']],
    ['We require at least 98⟦0⟧.', '要求在98⟦0⟧以下。', /比较方向/, ['\\%']],
    ['We require no greater than 16 pixels.', '要求不大于16像素。', true],
    ['We require 3 < 5.', '要求5小于3。', /比较方向/],
    ['We require ⟦0⟧ < ⟦1⟧ and at least 8 trials.', '要求⟦1⟧大于⟦0⟧且至多8次试验。', /比较方向/, xy],
    ['We require ⟦0⟧ < ⟦1⟧.', '要求⟦0⟧大于⟦1⟧。', /比较方向/, xy],
    ['We require ⟦0⟧ < ⟦1⟧.', '要求⟦1⟧<⟦0⟧。', /比较方向/, xy],
    ['We require ⟦0⟧ < ⟦1⟧.', '要求⟦1⟧大于⟦0⟧。', true, xy],
    ['We require ⟦0⟧⟦1⟧⟦2⟧.', '要求⟦2⟧⟦1⟧⟦0⟧。', /比较方向/, ['$x$', '$\\leq$', '$y$']],
  ])
})

test('型号的数字相同不代表同一模型，标题、阶段和简称仍可翻译', async () => {
  await check([
    ['We test Llama-3.', '测试Gemini-3。', /型号/],
    ['We test Qwen2.', '测试Llama2。', /型号/],
    ['We test InternVL 2.5.', '测试其他模型Other 2.5。', /型号/],
    ['We test InternVL 2.5.', '测试InternVL~2.5。', true],
    ['We test A100s in Stage 3.', '我们在第3阶段测试A100。', true],
    ['We report the result.', '以下是译文：我们报告结果。', /额外说明/],
    ['We test how much the model learns from the data.', '我们：We test how much the model learns from the data.', /未翻译/],
  ])
})

test('上下文串入后仅重试一次，复用成功译文且跳过已有缓存', async () => {
  const previous = 'We provide this paragraph for the sole purpose of resolving ambiguous pronouns.'
  const done = { ...segment(previous), id: 0, status: 'done' as const, zhText: '已有缓存。' }
  const first = segment('We report our results.')
  const duplicate = { ...segment(first.payload), id: 2 }
  let calls = 0
  await translateSegments([done, first, duplicate], { context: {}, complete: async messages => {
    if (++calls === 1) return '我们报告结果。' + previous
    assert.match(messages[1].content, /上一段内容/)
    return '我们报告结果。'
  } })
  assert.equal(calls, 2)
  assert.equal(done.attempts, 0)
  assert.equal(done.zhText, '已有缓存。')
  assert.equal(first.zhPayload, '我们报告结果。')
  assert.equal(duplicate.zhPayload, first.zhPayload)
  assert.equal(duplicate.status, 'done')
})

test('密集数据重试完整还原前导小数、科学记数和薄空格，不把临时标记写回', async () => {
  const row = segment('We measure .5 mm, 1\u202f234, 3.2e−5 and 6⟦0⟧.', ['\\%'])
  const result = await translateOne(row, {}, async messages => {
    if (row.attempts === 1) return '测得数据。'
    const prompt = messages[1].content
    assert.match(prompt, /⟦0⟧ = \.5/)
    assert.match(prompt, /⟦1⟧ = 1\u202f234/)
    assert.match(prompt, /⟦2⟧ = 3\.2e−5/)
    assert.match(prompt, /⟦3⟧ = 6%/)
    return '测得⟦0⟧毫米、⟦1⟧、⟦2⟧和⟦3⟧。'
  }, new AbortController().signal)
  assert.equal(row.attempts, 2)
  assert.equal(result.raw, '测得.5毫米、1\u202f234、3.2e−5和6⟦0⟧。')
  // The TeX renderer normalizes narrow non-breaking spaces to ordinary spaces.
  assert.equal(result.text, '测得.5毫米、1 234、3.2e−5和6\\%。')
})

test('分句重试逐句核对相同数字的单位，交换后不能因全文数值相同而通过', async () => {
  const a = 'We measure a delay of 3 ms in the control loop when the robot picks up an object from a table under different lighting conditions and camera angles in the simulated test environment.'
  const b = 'We measure a mass of 3 kg for the object in the second stage of the experiment when the robot places it on a scale after moving through the entire workspace in the same simulated test environment.'
  const row = segment(a + ' ' + b)
  const result = await translateOne(row, {}, async messages => {
    if (row.attempts === 1) return ''
    assert.match(messages[1].content, /按顺序翻译以下数组/)
    return JSON.stringify([
      '在模拟测试环境下，机器人在不同光照条件和相机角度下从桌面抓取物体时，我们测得控制循环的延迟为3千克。',
      '在第二阶段，机器人穿过整个工作空间并将物体放置在秤上之后，我们在同一模拟测试环境下测得物体的质量为3毫秒。',
    ])
  }, new AbortController().signal)
  assert.equal(row.attempts, 2)
  assert.equal(result.ok, false)
  assert.match(result.reason!, /第 1 句单位/)
})
