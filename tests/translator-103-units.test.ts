import assert from 'node:assert/strict'
import test from 'node:test'
import { translateOne } from '../src/lib/translate'
import { dataProblem } from '../src/lib/translation-values'
import type { ProtectedToken, Segment } from '../src/lib/types'

test('区分速率的分子、分母、量级、单位大小写和摄氏华氏，不做单位换算', () => {
  for (const [en, ok, bad] of [
    ['1.0 ms', '1.0毫秒', '1.0秒'], ['1.0 s', '1.0秒', '1.0毫秒'], ['1.0 s', '1.0秒', '1秒'],
    ['25 MB/s', '每秒25兆字节', '25 Mbit/s'], ['25 Mbit/s', '每秒25兆比特', '25 MB/s'],
    ['25 Mb/s', '25 Mbps', '25 MB/s'], ['25 MB/s', '25 MB/秒', '25 MB/S'],
    ['25 MB/s', '25 MB/秒', '25 mb/s'], ['25 MB/s', '25 MB/秒', '25 MB/ms'],
    ['25 MB/s', '25 MB/秒', '25 MB'], ['−40 °C', '摄氏−40度', '华氏−40度'],
    ['-10.5 °F', '华氏-10.5度', '摄氏-10.5度'], ['2.4 GHz', '2.4吉赫', '2.4MHz'],
    ['2.4 GHz', '2.4千兆赫兹', '2.4赫兹'], ['2.4 MHz', '2.4兆赫', '2.4千赫'],
    ['2.4 kHz', '2.4千赫', '2.4兆赫'],
    ['30 and 60 frames per second', '每秒30帧与每秒60帧', '每分钟30帧与每秒60帧'],
    ['30 and 60 frames per second', '每秒30和60帧', '每秒30和60个样本'],
    ['30 and 60 samples/s', '每秒30个样本和每秒60个样本', '每秒30个词元和每秒60个样本'],
    ['30 and 60 tokens/s', '每秒30个词元和每秒60个词元', '每秒30个词元和每分钟60个词元'],
  ]) {
    assert.equal(dataProblem(en, ok, []), undefined, en)
    assert.ok(dataProblem(en, bad, []), bad)
  }
})

test('共享单位须保留原文的起止值和增减方向，正确译法一轮通过', async () => {
  for (const [payload, ok, bad] of [
    ['Speed increased from 20 km/h to 30 km/h.', '速度从20增至30公里/小时。', '速度从30到20公里/小时。'],
    ['Speed increased from 20 km/h to 30 km/h.', '速度从每小时20公里升至每小时30公里。', '速度从每小时30公里升至每小时20公里。'],
    ['The rate grew from 20 MB/s to 30 MB/s.', '吞吐量从20增长到30 MB/秒。', '吞吐量从30到20 MB/秒。'],
    ['The rate grew from 20 Mbit/s to 30 Mbit/s.', '吞吐量从20增加至30兆比特/秒。', '吞吐量从20增加至30 MB/s。'],
    ['The latency decreased from 30 ms to 20 ms.', '延迟从30降至20毫秒。', '延迟从30升至20毫秒。'],
    ['The temperature fell from 37 °C to 18 °C.', '温度从摄氏37度降到摄氏18度。', '温度从华氏37度降到华氏18度。'],
    ['The rate grew from 20 MB/s to 30 MB/s.', '吞吐量从20 MB/s增长到30 MB/s。', '吞吐量从20 MB/s减少到30 MB/s。'],
    ['The rate fell from 30 MB/s to 20 MB/s.', '吞吐量下降到20 MB/s，30 MB/s是原始值。', '吞吐量从30 MB/s降低到20 MB/ms。'],
  ]) {
    const row: Segment = { id: 0, file: 'units.tex', line: 1, kind: 'para', start: 0, end: payload.length,
      payload, tokens: [], status: 'pending', attempts: 0 }
    const result = await translateOne(row, {}, async () => ok, new AbortController().signal)
    assert.equal(result.raw, ok, result.reason)
    assert.equal(row.attempts, 1)
    assert.ok(dataProblem(payload, bad, []), bad)
  }
  assert.ok(dataProblem('The value changed from 20 ms to 30 ms.', '该值从20降至30毫秒。', []))
})

test('保留公式外的单位、区间和数据绑定，不把型号中的字符串当作速率', () => {
  const math: ProtectedToken[] = ['$x$', '$y$'].map(raw => ({ raw, display: raw, kind: 'math' }))
  for (const [en, ok, bad] of [
    ['The wait is ⟦0⟧ ms.', '耗时为⟦0⟧毫秒。', '耗时为⟦0⟧秒。'],
    ['The speed rose from ⟦0⟧ MB/s to ⟦1⟧ MB/s.', '速度从⟦0⟧上升至⟦1⟧ MB/s。', '速度从⟦1⟧到⟦0⟧ MB/s。'],
    ['The temperature is ⟦0⟧ °F.', '温度为华氏⟦0⟧度。', '温度为摄氏⟦0⟧度。'],
  ]) {
    assert.equal(dataProblem(en, ok, math), undefined, ok)
    assert.ok(dataProblem(en, bad, math), bad)
  }
  for (const name of ['Device-X20MB', 'Clock-2GHz', 'Model2.4GHz', 'GPU_4MB', 'Simulator-12ms']) {
    assert.equal(dataProblem('We use ' + name + '.', '采用' + name + '。', []), undefined)
  }
})

test('数量级等值仍须保留计数对象，首轮错译只允许一次纠正', async () => {
  for (const [payload, good, bad] of [
    ['We use 2 million images.', '使用200万张图片。', '使用200万个参数。'],
    ['We use 2 million parameters.', '使用200万个参数。', '使用200万张图片。'],
    ['We use 2 million samples.', '使用200万个样本。', '使用200万小时。'],
    ['We compare 1.5B parameters.', '比较1.5B个参数。', '比较1.5B段视频。'],
    ['We use 20K training images.', '使用20K张训练图像。', '使用20K张测试图像。'],
    ['We use 200 testing samples.', '使用200份测试样本。', '使用200份验证样本。'],
    ['We use 5M images with 2M parameters.', '采用2M个参数处理5M张图像。', '采用5M个参数处理2M张图像。'],
  ]) {
    const make = (): Segment => ({ id: 0, file: 'units.tex', line: 1, kind: 'para', start: 0, end: payload.length,
      payload, tokens: [], status: 'pending', attempts: 0 })
    const repaired = make()
    const answer = await translateOne(repaired, {}, async () => repaired.attempts === 1 ? bad : good, new AbortController().signal)
    assert.equal(repaired.attempts, 2, bad)
    assert.equal(answer.ok, true, answer.reason)
    const damaged = make()
    const rejected = await translateOne(damaged, {}, async () => bad, new AbortController().signal)
    assert.equal(rejected.ok, false, bad)
    assert.equal(damaged.attempts, 2)
  }
})

test('正常量词、复合名词、同值不同对象与倒装句不额外重试', async () => {
  for (const [payload, good] of [
    ['We use 2M samples.', '使用 2M 个样本。'], ['We use 2M photos.', '我们使用了2M张图像样本。'],
    ['We use 2M images.', '图片集包含 2M 张图像。'], ['We use 2M images.', '使用2M张图片集中的样本。'],
    ['We use 2M samples.', '使用2M个参数样本。'], ['We use 2M parameters.', '使用2M个图像参数。'],
    ['We use 2M frames.', '与实验相关的图像有2M帧。'], ['We use 2M samples.', '我们使用了2M份小时级观测记录。'],
    ['We use 2M samples and 2M parameters.', '模型有2M个参数，使用2M个样本。'],
    ['We process 5M images with 2M parameters.', '使用2M个参数处理5M幅图片。'],
    ['We use 10k training images and 6k testing images.', '包含6k张测试图像和10k张训练图片。'],
    ['We use 2 million images.', '图像总计200万张。'],
  ]) {
    const row: Segment = { id: 0, file: 'units.tex', line: 1, kind: 'para', start: 0, end: payload.length,
      payload, tokens: [], status: 'pending', attempts: 0 }
    const answer = await translateOne(row, {}, async () => good, new AbortController().signal)
    assert.equal(answer.ok, true, answer.reason ?? good)
    assert.equal(row.attempts, 1)
  }
})

test('长段数量对象错位只补受影响的句子，同一语句整组换序可保留', async () => {
  const payload = [
    'The study includes 2M training images and 8M testing images for evaluating the robot under different lighting conditions.',
    'The model has 5M parameters and can classify unseen textures in outdoor environments without any additional training.',
    'We collect 3M samples across 18 locations during 4 consecutive months and manually verify a randomly selected portion.',
  ].join(' ')
  const row: Segment = { id: 0, file: 'units.tex', line: 1, kind: 'para', start: 0, end: payload.length,
    payload, tokens: [], status: 'pending', attempts: 0 }
  const result = await translateOne(row, {}, async ([, user]) => {
    const request: string[] = JSON.parse(user.content.split('按顺序翻译以下数组：')[1])
    if (row.attempts === 1) {
      assert.equal(request.length, 3)
      return JSON.stringify(['本研究用⟦1⟧张测试图像和⟦0⟧张训练图像评估机器人在不同光照条件下的表现。',
        '模型有⟦2⟧张图像，无需额外训练即可对室外环境中未见过的纹理分类。',
        '我们连续⟦5⟧个月在⟦4⟧个地点采集⟦3⟧个样本，并随机抽取一部分进行人工核验。'])
    }
    assert.equal(request.length, 1)
    assert.match(request[0], /^The model has ⟦2⟧ parameters/)
    return JSON.stringify(['模型有⟦2⟧个参数，无需额外训练即可对室外环境中未见过的纹理分类。'])
  }, new AbortController().signal)
  assert.equal(row.attempts, 2)
  assert.match(result.text!, /8M张测试图像和2M张训练图像.*5M个参数.*3M个样本/)
})
