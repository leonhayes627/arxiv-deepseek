import assert from 'node:assert/strict'
import test from 'node:test'
import { translateOne } from '../src/lib/translate'
import { restoreCounts } from '../src/lib/translation-literals'
import type { Segment } from '../src/lib/types'

const signal = new AbortController().signal
function segment(payload: string): Segment {
  return { id: 0, file: 'test.tex', line: 1, kind: 'para', start: 0, end: payload.length,
    payload, origLatex: payload, tokens: [], status: 'pending', attempts: 0 }
}

test('明确的阶段、名次、计数和数量级等值改写回原数字，首次答复无需重试', async () => {
  for (const [source, answer, expected] of [
    ['Stage 1: Initialization.', '阶段一：初始化。', '阶段1：初始化。'],
    ['Stage 2 inherits parameters from the first stage.', '第二阶段沿用第一阶段的参数。', '第2阶段沿用第一阶段的参数。'],
    ['Stage 3: We compare the first and second stages.', '阶段三：比较第一阶段和第二阶段。', '阶段3：比较第一阶段和第二阶段。'],
    ['We use stage-1 and stage-2.', '使用第一阶段和第二阶段。', '使用第1阶段和第2阶段。'],
    ['We won 1st place.', '我们获得第一名。', '我们获得第1名。'],
    ['We scaled up to 6 billion parameters.', '我们扩展至60亿参数。', '我们扩展至6B参数。'],
    ['We use 50k training images and 10k validation images.',
      '使用5万张训练图像和1万张验证图像。', '使用50k张训练图像和10k张验证图像。'],
    ['We use 20k testing images and 40K training sentences.',
      '使用2万张测试图片和4万条训练语句。', '使用20k张测试图片和40K条训练语句。'],
    ['We use 1.2 billion English-only image-text pairs and 30 million Chinese image-text pairs.',
      '使用12亿个纯英文图文对和3000万个中文图文对。', '使用1.2B个纯英文图文对和30M个中文图文对。'],
    ['We use 12 million image-text pairs.', '使用1200万对图像-文本。', '使用12M对图像-文本。'],
    ['We use 600K image-text pairs.', '使用60万图像-文本对。', '使用600K图像-文本对。'],
    ['The budget is 3.8 billion FLOPs.', '预算为38亿 FLOPs。', '预算为3.8B FLOPs。'],
    ['We use a 100M subset over 10K iterations.', '在1亿子集上迭代1万次。', '在100M子集上迭代10K次。'],
    ['We add 663 million synthetic captions.', '增加6.63亿条合成图注。', '增加663M条合成图注。'],
    ['We add 43 million webpages.', '添加4300万个网页。', '添加43M个网页。'],
    ['We add 1.5M images and 5M descriptions.', '添加150万张图像和5M条描述。', '添加1.5M张图像和5M条描述。'],
  ]) {
    const row = segment(source)
    const result = await translateOne(row, {}, async () => answer, signal)
    assert.equal(result.raw, expected, result.reason ?? source)
    assert.equal(row.attempts, 1)
    assert.equal(restoreCounts(source, expected), expected)
  }
})

test('不能从倒序、重复、其他名次、型号、范围或不完整数字猜测原阶段', () => {
  for (const [source, reply] of [
    ['Stage 1 and Stage 2.', '第二阶段和第一阶段。'],
    ['Stage 1 and Stage 2.', '第一阶段和第一阶段。'],
    ['Stage 1.', '第一名。'], ['Stage 1.', '第一阶段（阶段一）。'],
    ['Model-Stage-1.', '第一阶段。'], ['Stage 1.5.', '第一阶段。'], ['Stage 1–3.', '第一阶段至第三阶段。'],
    ['The first stage includes Stage 1.', '第一阶段。'], ['Stage 1 includes one label.', '阶段1中包含第一阶段。'],
    ['Stage 2 uses the first stage.', '第一阶段使用第二阶段。'], ['Stage 2 uses the first stage.', '第二阶段使用第二阶段。'],
    ['Stage 3 compares the first and second stages.', '第三阶段比较第二阶段和第一阶段。'],
    ['Stage 2 ⟦0⟧ follows the first stage.', '⟦0⟧第二阶段接在第一阶段后。'],
    ['We placed 2nd.', '我们获得第二名。'], ['We won 1st place.', '我们获得第二名。'],
    ['⟦0⟧ Stage 1. ⟦1⟧ Stage 2.', '⟦1⟧第一阶段。⟦0⟧第二阶段。'],
  ]) assert.equal(restoreCounts(source, reply), reply, source)
})

test('不把训练与验证互换、单位改变、错误量级、负数、区间或错位标记当作等值换算', () => {
  const pair = 'We use 50k training images and 10k validation images.'
  for (const [source, reply] of [
    [pair, '使用5万张验证图片和1万张训练图片。'], [pair, '使用1万张训练图片和5万张验证图片。'],
    ['Use 50k training images.', '使用5万张测试图片。'], ['Use 50k training images.', '使用5万条训练视频。'],
    ['Use 50k testing images.', '使用5万张训练图像。'], ['Use 50K validation sentences.', '使用5万条测试语句。'],
    ['Use 3 million Chinese image-text pairs.', '使用300万个英文图文对。'],
    ['Use 3 million English-only image-text pairs.', '使用300万个英文图文对。'],
    ['Use 3 million image-text pairs.', '使用300万张图像。'],
    ['Use 50k training images.', '使用5万张图像。'], ['Use 50k training images.', '使用5.01万张训练图片。'],
    ['Use -50k training images.', '使用5万张训练图片。'], ['Use 50k training images.', '使用负5万张训练图像。'],
    ['Use Falcon-50k training images.', '使用5万张训练图像。'], ['Use Model 50k training images.', '使用5万张训练图像。'],
    ['Use 20k–50k training images.', '使用2万到5万张训练图像。'], ['Use 20k–50k training images.', '使用5万张训练图像。'],
    ['We scale to 6 billion parameters.', '扩展至60亿个样本。'], ['We scale to 6 billion parameters.', '扩展至负60亿参数。'],
    ['We scale to 6 billion parameters.', '扩展至6亿参数。'], ['Use 6 billion parameters.', '参数量为10至60亿参数。'],
    ['We report 3.8 billion FLOPs.', '报告38亿瓦。'], ['We report 3.8 billion FLOPs.', '报告38亿 FLOPs/s。'],
    ['We report 3.8 billion FLOPs per second.', '报告38亿 FLOPs。'],
    ['We report 3.8 billion FLOPs and 50k training images.', '报告38亿张训练图像和5万 FLOPs。'],
    ['We report ⟦0⟧ before 3.8 billion FLOPs and ⟦1⟧ afterward.', '报告⟦1⟧及38亿 FLOPs 和⟦0⟧。'],
  ]) assert.equal(restoreCounts(source, reply), reply, source)
})
