import { test } from 'node:test'
import assert from 'node:assert/strict'
import { conservativeReview, translationEnvelopeProblem, unchangedReviewData } from '../src/lib/translation-review'
import type { Segment } from '../src/lib/types'

function row(payload: string, zhPayload: string, tokens: string[] = []): Segment {
  return {
    id: 7, kind: 'para', file: 'main.tex', line: 3, start: 100, end: 100 + payload.length,
    status: 'done', attempts: 1, payload, zhPayload,
    tokens: tokens.map(raw => ({ raw, display: '', kind: raw.startsWith('$') ? 'math' : 'cmd' })),
  }
}

function check(cases: [string, string, RegExp | undefined, string[]?][]) {
  for (const [source, target, expected, tokens] of cases) {
    const segment = row(source, target, tokens)
    const old = structuredClone(segment)
    const warning = conservativeReview(segment)
    const detail = source + ' → ' + target + ' (' + (warning ?? '无提示') + ')'
    if (expected) assert.match(warning ?? '', expected, detail)
    else assert.equal(warning, undefined, detail)
    assert.deepEqual(segment, old)
  }
}

test('旧译文的比较方向提示区分排除条件与等价的保留条件', () => {
  check([
    ['We do not use samples below 50%.', '我们不使用高于50%的样本。', /比较方向/],
    ['We never process items above 60%.', '我们从不处理低于60%的条目。', /比较方向/],
    ['The measured rate is below 25 fps.', '测得速率高于每秒25帧。', /比较方向/],
    ['The dose is above 2 mg but not above 8 mg.', '剂量低于2毫克但不超过8毫克。', /比较方向/],
    ['The score is at least 80%.', '得分至多为百分之80。', /比较方向/],
    ['We do not use samples below 50%.', '我们使用不低于50%的样本。', undefined],
    ['We never process items above 60%.', '我们只处理不超过60%的条目。', undefined],
    ['The score is above 80% if this criterion is met.', '得分低于80%时条件不成立。', undefined],
    ['No data point is above 80%.', '所有数据点至多为80%。', undefined],
    ['It is not true that the score is above 80%.', '得分至多为80%。', undefined],
    ['The latency fell from 14 ms to 8 ms.', '新旧延迟为8毫秒、14毫秒。', undefined],
    ['We report -2.5%.', '结果为负百分之2.50。', undefined],
  ])
})

test('帧率提示避开普通帧数与有定义的样本，提醒不改变校对保存判断', t => {
  const network = t.mock.method(globalThis, 'fetch', () => { throw new Error('不得联网') })
  for (const unit of ['fps', 'FPS', 'frames/s', 'frames per second', 'frames every second', 'frames each second']) {
    const source = 'We run at 30 ' + unit + '.'
    check([
      [source, '速度为30帧。', /时间单位/],
      [source, '速度为每秒处理30个样本。', /一帧/],
      [source, '我们处理30帧。', undefined],
      [source, '帧率为30帧。', undefined],
      [source, '每秒速度为30帧。', undefined],
      [source, '速度为每分钟1800帧。', undefined],
      [source, '每个样本是一帧，速度为每秒处理30个样本。', undefined],
    ])
    const current = row(source, '速度为30帧。')
    assert.equal(unchangedReviewData(current, '处理速度为30帧。'), true)
    assert.equal(unchangedReviewData(current, '处理速度为31帧。'), false)
  }
  check([
    ['The camera runs at 30 fps.', '相机速度为30帧。', undefined],
    ['We run at 0 fps.', '速度为0帧。', undefined],
    ['We use one frame per sample at 30 fps.', '速度为每秒处理30个样本。', undefined],
    ['A video frame rate of 30 fps.', '视频播放速度为30帧。', undefined],
  ])
  assert.equal(network.mock.callCount(), 0)
})

test('校对只读原始标记，不审核待译、回退或仅有渲染文本的行', t => {
  const mock = t.mock.method(globalThis, 'fetch', () => { throw new Error('校对不得联网') })
  const segment = row('We use 50⟦0⟧ms.', '我们使用50⟦0⟧秒。', ['\\,'])
  Object.freeze(segment.tokens[0])
  Object.freeze(segment.tokens)
  Object.freeze(segment)
  assert.match(conservativeReview(segment)!, /单位/)
  for (const status of ['pending', 'fallback', 'failed'] as const) {
    assert.equal(conservativeReview({ ...segment, status }), undefined)
  }
  assert.equal(conservativeReview({ ...segment, zhPayload: undefined, zhText: '图3，4秒' }), undefined)
  assert.equal(mock.mock.callCount(), 0)
})

test('旧译文中的中英文量级、千位分隔和单位等价转换不误报', () => {
  check([
    ['We train 5.5B parameters.', '训练55亿个参数。', undefined],
    ['We collect 27M videos.', '收集2700万个视频。', undefined],
    ['A set of 1.8 billion images and 312 million captions.', '18亿张图片与3.12亿条描述。', undefined],
    ['The set has 43.3M pages.', '共4330万个网页。', undefined],
    ['It has 1000 billion parameters.', '有一万亿个参数。', undefined],
    ['The set has 1,500 examples.', '含１，５００个样本。', undefined],
    ['We need 0.1500 s.', '需要150毫秒。', undefined],
    ['The gap is 5⟦0⟧mm.', '间距为0.5⟦0⟧厘米。', undefined, ['\\,']],
    ['The run takes 1.5 hours.', '耗时90分钟。', undefined],
    ['The buffer holds 1024 bytes.', '缓冲区为1 KiB。', undefined],
    ['From 35.0 to 33.7 thousand characters.', '从35.0千字符缩短到33.7千字符。', undefined],
    ['The models use 15.3/19.6 billion FLOPs.', '模型使用153亿/196亿FLOPs。', undefined],
    ['From 10k-100k images.', '从1万至10万张图片。', undefined],
  ])
})

test('不把阶段编号、序数、拼写和正常句式变化报告为错译', () => {
  check([
    ['0-shot evaluation', '零样本评测', undefined],
    ['Stage 1 and stage-2 results', '第一阶段和第二阶段的结果', undefined],
    ['More than 8 layers---8 times deeper.', '超过8层，深度为8倍。', undefined],
    ['The top-5 error on CIFAR-10.', 'CIFAR-10上的前五错误率。', undefined],
    ['The best result on 4/5 benchmarks.', '在五项基准中，有四项结果最佳。', undefined],
    ['We report 3D perception.', '我们报告三维感知结果。', undefined],
    ['A 1000-d output.', '1000维输出。', undefined],
    ['It runs on eight GPUs.', '使用8块GPU运行。', undefined],
    ['We evaluate GPT4V.', '我们评测GPT-4V。', undefined],
    ['We use 3 A100s.', '我们使用3块A100。', undefined],
    ['We test 1/54 of the original size.', '我们测试原规模的五十四分之一。', undefined],
    ['We tested on 17 December 2026.', '我们于2026年12月17日测试。', undefined],
    ['We cite ⟦0⟧ and ⟦1⟧.', '引用⟦1⟧与⟦0⟧。', undefined, ['\\cite{a34}', '\\cite{b15}']],
  ])
})

test('数值确实不等时提示原始差异，不做浮点舍入或自动修复', () => {
  check([
    ['We test 300 examples.', '我们测试301个样本。', /300.+301/],
    ['We test 5.5B parameters.', '我们测试56亿个参数。', /5\.5B.+56亿/],
    ['We require 27M examples.', '我们要求27万个示例。', /数量级/],
    ['The score is 0.123456789012345678.', '得分为0.123456789012345679。', /数值/],
    ['We use 2e-4.', '使用0.0002。', undefined],
    ['We use 2e-4.', '使用0.002。', /数值/],
    ['The difference was −0.42.', '差值为0.42。', /数值/],
    ['We trained in April 2022.', '我们在2023年4月训练。', /年份/],
    ['We require 1,200 records.', '需要若干记录。', /未找到/],
    ['We compare 4 ms and 8 s.', '我们对比4秒和8毫秒。', /单位/],
    ['We use 5 MB.', '使用5 Mb。', /单位/],
    ['We sample at 50⟦0⟧Hz.', '以50⟦0⟧GHz采样。', /单位/, ['\\,']],
  ])
})

test('只提示有证据的型号替换，保留正确的名称及顺序变化', () => {
  check([
    ['We compare Llama-3 and Qwen2.', '我们比较Qwen2和Llama-3。', undefined],
    ['We evaluate Qwen2.', '我们评测Llama2。', /型号/],
    ['We evaluate InternVL 2.5.', '我们评测InternVL 2.0。', /型号/],
    ['We use GPT-6.3-Astra.', '使用GPT-6.3-Other。', /型号/],
    ['We use GPT-4o.', '使用GPT-4。', /型号/],
    ['We compare GPT-4o against LLaMA-2-based models.', '将GPT-4o与基于LLaMA-2的模型进行比较。', undefined],
  ])
})

test('密集百分数检查覆盖漏项、占位符和共用后缀', () => {
  const pct = ['\\%', '\\%', '\\%']
  check([
    ['Scores: 93, 73, and 91 percent.', '得分为93%、73%和91%。', undefined],
    ['Scores: 93⟦0⟧, 73⟦1⟧, and 91⟦2⟧.', '得分为91⟦2⟧、93⟦0⟧和73⟦1⟧。', undefined, pct],
    ['Scores: 93⟦0⟧, 73⟦1⟧, and 91⟦2⟧.', '得分为93⟦0⟧和91⟦2⟧。', /73%/, pct],
    ['Scores: 93%, 73%, and 91%. The gap is 73.', '得分为93%和91%。差值为73。', /73%/],
    ['Gains: 6%, 28%, 6.0%, 6.9%.', '提高28%、6.0%、6.9%。', /6%/],
    ['Scores: 6% and 6%.', '得分均为6%。', undefined],
    ['Scores: 93%, 73%, and 91%.', '得分为93、73和91。', /百分/],
    ['Scores: 93%, 73%, and 91%.', '得分为93、73和91%。', undefined],
    ['Scores: 93%, 73%, and 91%.', '得分为百分之93、百分之73和百分之91。', undefined],
  ])
})

test('识别空间方向、比较方向、公式顺序和区间端点，等价倒装不误报', () => {
  const offset = 'The path stays within 3⟦0⟧cm of the line and no more than 1⟦1⟧cm below its end points.'
  const spaces = ['\\,', '\\,']
  const xy = ['$x$', '$y$']
  check([
    [offset, '与直线的偏差保持在3⟦0⟧cm以内且不高于其端点1⟦1⟧cm以上。', /1cm.+上下方向/, spaces],
    [offset, '路径与直线偏差在3⟦0⟧cm以内，低于端点的距离不超过1⟦1⟧cm。', undefined, spaces],
    ['We use at least 30 samples.', '我们最多使用30个样本。', /方向/],
    ['We use at most 30 samples.', '我们使用30个以上的样本。', /方向/],
    ['We use at least 30 samples.', '我们使用至多30个样本。', /方向/],
    ['We use no more than 30 samples.', '我们使用至少30个样本。', /方向/],
    ['We use at least 30 samples.', '我们使用不少于30个样本。', undefined],
    ['The filter is ⟦0⟧ < ⟦1⟧.', '条件为⟦1⟧大于⟦0⟧。', undefined, xy],
    ['The filter is ⟦0⟧ < ⟦1⟧.', '条件为⟦1⟧小于⟦0⟧。', /公式/, xy],
    ['We use rows 350--3,000.', '我们使用第3,000至350行。', /区间/],
    ['We use rows 30--50.', '我们使用第300至500行。', /区间/],
    ['Between 75 and 100 samples.', '样本数为75至100。', undefined],
  ])
})

test('手工校对可以沿用旧中文换算，不能借此更改数值或量级', () => {
  const r = row('The model has 5.5B parameters.', '模型有55 亿个参数。')
  const old = structuredClone(r)
  assert.equal(unchangedReviewData(r, '该模型包含55亿个参数。'), true)
  assert.equal(unchangedReviewData(r, '模型包含55万个参数。'), false)
  assert.equal(unchangedReviewData(r, '模型有56亿个参数。'), false)
  assert.equal(unchangedReviewData(r, '模型有55亿个参数和3个模块。'), false)
  assert.equal(unchangedReviewData(r, '模型没有参数。'), false)
  assert.equal(unchangedReviewData(row('We collect 27M videos.', '共2700万个视频。'), '共计2700万个视频。'), true)
  assert.equal(unchangedReviewData(row('Stage 1', '阶段一'), '训练阶段一'), true)
  assert.equal(unchangedReviewData(row('Stage 1', '阶段一'), '训练阶段二'), false)
  assert.equal(unchangedReviewData(row('0-shot', '零样本'), '零样本任务'), true)
  assert.equal(unchangedReviewData({ ...r, status: 'pending' }, r.zhPayload!), false)
  assert.equal(unchangedReviewData({ ...r, zhPayload: undefined }, r.zhPayload!), false)
  assert.deepEqual(r, old)
})

test('旧数据例外保持有序数字、百分号标记、公式、型号和符号', () => {
  const r = row('Qwen2 has 5.5B parameters, scoring 70⟦0⟧ and 80⟦1⟧. The offset is -3 ms ⟦2⟧.',
    'Qwen2有55亿参数，得分为70⟦0⟧和80⟦1⟧，偏差为-3毫秒⟦2⟧。', ['\\%', '\\%', '$x$'])
  const good = r.zhPayload!.replace('偏差为', '偏移量为')
  assert.equal(unchangedReviewData(r, good), true)
  for (const bad of [
    good.replace('Qwen2', 'Llama2'),
    good.replace('Qwen2', 'Qwen3'),
    good.replace('-3', '+3'),
    good.replace('-3', '3'),
    good.replace('毫秒', '秒'),
    good.replace('70⟦0⟧和80⟦1⟧', '80⟦0⟧和70⟦1⟧'),
    good.replace('70⟦0⟧和80⟦1⟧', '80⟦1⟧和70⟦0⟧'),
    good.replace('⟦0⟧', '⟦00⟧'),
    good.replace('⟦0⟧', '%'),
    good.replace('⟦2⟧', ''),
    good.replace('⟦2⟧', '⟦2⟧⟦2⟧'),
  ]) assert.equal(unchangedReviewData(r, bad), false, bad)
})

test('上限、下限及区间顺序不可改变，旧版有确切方向疑点不能套用例外', () => {
  const r = row('Use at most 27M examples and a range of 3 to 5 ms.', '样本数不得超过2700万，范围为3至5毫秒。')
  const good = '样本数量不得超过2700万，范围为3至5毫秒。'
  assert.equal(unchangedReviewData(r, good), true)
  for (const bad of [
    good.replace('不得超过', '超过'),
    good.replace('不得超过', '至少'),
    good.replace('不得超过', '为'),
    good.replace('3至5', '5至3'),
    good.replace('3至5', '3和5'),
  ]) assert.equal(unchangedReviewData(r, bad), false, bad)
  const wrong = row('We require no more than 1⟦0⟧cm below both end points.', '不高于其端点1⟦0⟧cm以上。', ['\\,'])
  assert.equal(unchangedReviewData(wrong, '路径不高于其端点1⟦0⟧cm以上。'), false)
  assert.equal(unchangedReviewData({ ...wrong, status: 'fallback' }, '路径不高于其端点1⟦0⟧cm以上。'), false)
  assert.equal(unchangedReviewData(row('We tested 16 tasks.', '共测试17项任务。'), '总计测试17项任务。'), false)
})

test('完整图注及标题不得移出所属命令，保留嵌套样式和合法标点', () => {
  for (const open of ['\\caption{', '\\caption*[Short]{', '\\captionof{figure}[Short]{',
    '\\subcaption{', '\\tablecaption{', '\\title{', '\\icmltitle{', '\\section*{', '\\subsection{', '\\footnote{']) {
    const r = row('⟦0⟧The ⟦1⟧plot⟦2⟧ shows ⟦3⟧.⟦4⟧', '', [open, '\\textbf{', '}', '$x$', '}'])
    const good = '⟦0⟧如⟦1⟧图⟦2⟧所示，结果为⟦3⟧。⟦4⟧'
    assert.equal(translationEnvelopeProblem(r, good), null, open)
    assert.equal(translationEnvelopeProblem(r, ' ⟦ 0 ⟧中文⟦1⟧标题⟦2⟧（⟦3⟧）⟦4⟧ '), null, open)
    for (const value of ['正文' + good, good + '正文', '校订图注。⟦0⟧⟦1⟧⟦2⟧⟦3⟧⟦4⟧', '⟦0⟧⟦1⟧⟦2⟧⟦3⟧⟦4⟧']) {
      assert.ok(translationEnvelopeProblem(r, value), open + value)
    }
  }
})

test('不把非完整图注、普通行内格式、正文引用和标题内容误认为整段的外层命令', () => {
  const samples: [string, string, string[]][] = [
    ['⟦0⟧One example.⟦1⟧.', '⟦0⟧举例⟦1⟧。', ['\\caption{', '}']],
    ['⟦0⟧⟦1⟧First part.⟦2⟧', '⟦0⟧⟦1⟧第一部分⟦2⟧。', ['\\caption{', '\\textbf{', '}']],
    ['⟦0⟧A.⟦1⟧ ⟦2⟧B.⟦3⟧', '⟦0⟧甲⟦1⟧，⟦2⟧乙⟦3⟧。', ['\\caption{', '}', '\\caption{', '}']],
    ['⟦0⟧Results.⟦1⟧', '主要⟦0⟧结果⟦1⟧。', ['\\textbf{', '}']],
    ['⟦0⟧ is shown in ⟦1⟧', '见⟦1⟧中的⟦0⟧。', ['$x$', '\\ref{fig:example}']],
    ['Plain title', '正常标题', []],
  ]
  for (const [source, target, tokens] of samples) {
    const r = { ...row(source, '', tokens), kind: 'caption' as const }
    assert.equal(translationEnvelopeProblem(r, target), null, source)
  }
})
