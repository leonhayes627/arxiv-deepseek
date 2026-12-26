import test from 'node:test'
import assert from 'node:assert/strict'
import { translateSegments, translateOne } from '../src/lib/translate'
import { dataProblem } from '../src/lib/translation-values'
import { conservativeReview, unchangedReviewData } from '../src/lib/translation-review'
import type { Segment } from '../src/lib/types'

function row(payload: string, zhPayload?: string, kind: Segment['kind'] = 'para'): Segment {
  return {
    id: 0, file: 'article.txt', line: 1, start: 0, end: payload.length, kind, payload,
    tokens: [], attempts: 0, status: zhPayload ? 'done' : 'pending', zhPayload,
  }
}

test('重复片段只共享一致的前文和章节，同一短句仍只请求一次', async () => {
  for (const [sameSection, samePrevious] of [[false, false], [true, false], [false, true], [true, true]]) {
    const first = 'The river bank lies immediately downstream from this station.'
    const second = samePrevious ? first : 'The central bank was audited by our independent investigators.'
    const short = 'It is stable.'
    const rows = [
      row('River erosion', '河流侵蚀', 'heading'), row(first, '已有第一段。'), row(short),
      row(sameSection ? 'River erosion' : 'Financial markets', '已有标题。', 'heading'), row(second, '已有第二段。'), row(short),
    ]
    let calls = 0
    await translateSegments(rows, { context: {}, complete: async messages => {
      calls++
      const prompt = messages.at(-1)!.content
      assert.equal(prompt.includes('River erosion'), sameSection)
      assert.equal(prompt.includes(first), samePrevious)
      assert.equal(prompt.includes('independent investigators'), false)
      assert.equal(prompt.includes('保留原文指代'), !sameSection || !samePrevious)
      return '它是稳定的。'
    } })
    assert.equal(calls, 1)
    assert.equal(rows[2].zhPayload, '它是稳定的。')
    assert.equal(rows[5].zhPayload, rows[2].zhPayload)
  }
})

test('公式前的图题和标题需要翻译，产品或基准清单不提交给模型', async () => {
  const math = { kind: 'math' as const, raw: '$x$', display: '$x$' }
  const cite = { kind: 'cite' as const, raw: '\\cite{a}', display: '[1]' }
  const labels = (['caption', 'title', 'heading'] as const).map(kind =>
    ({ ...row('Results for ⟦0⟧', undefined, kind), tokens: [math] }))
  const skip = [
    { ...row('ImageNet ⟦0⟧, CIFAR-10 ⟦1⟧', undefined, 'caption'), tokens: [cite, cite] },
    { ...row('BERT ⟦0⟧', undefined, 'heading'), tokens: [math] },
    { ...row('Results for ⟦0⟧', undefined, 'para'), tokens: [math] },
    { ...row('World of ⟦0⟧', undefined, 'title'), tokens: [cite] },
  ]
  let calls = 0
  await translateSegments([...labels, ...skip], { context: {}, complete: async () => {
    calls++
    return '关于⟦0⟧的结果'
  } })
  assert.equal(calls, 3)
  assert.ok(labels.every(r => r.zhLatex === '关于$x$的结果'))
  assert.ok(skip.every(r => r.attempts === 0))
})

test('互换操作数要同步反转不等号，阈值、百分数和区间端点不可调换对象', () => {
  const pairs = [
    ['We require x > y.', '要求 y < x。', '要求 y > x。'],
    ['We require α ≤ β.', '要求 β ≥ α。', '要求 α ≥ β。'],
    ['We require x > 7 and y > 3.', '要求3 < y且7 < x。', '要求x大于3且y大于7。'],
    ['Accuracy and recall are 91% and 82%, respectively.', '召回率和准确率分别为82%和91%。', '准确率和召回率分别为82%和91%。'],
    ['Precision increased to 92%, while recall rose to 80%.', '召回率上升至80%，精确率提高至92%。', '精确率提高至80%，召回率上升至92%。'],
    ['Latency decreased from 14 ms to 8 ms.', '延迟缩短至8毫秒，原先为14毫秒。', '延迟由8毫秒缩短至14毫秒。'],
    ['Latency decreased from 14 ms to 8 ms.', '延迟从14毫秒缩短至8毫秒。', '延迟由8毫秒增长至14毫秒。'],
  ]
  for (const [source, good, bad] of pairs) {
    assert.equal(dataProblem(source, good, []), undefined, good)
    assert.equal(conservativeReview(row(source, good)), undefined, good)
    assert.ok(dataProblem(source, bad, []), bad)
    assert.ok(conservativeReview(row(source, bad)), bad)
  }
  assert.equal(dataProblem('We require x + y > z.', '要求 y > z - x。', []), undefined)
  assert.equal(dataProblem('We require x > y.', '要求x的值比y更大。', []), undefined)
  assert.match(dataProblem('Accuracy increased by 8%.', '准确率降幅为8%。', []) ?? '', /增减方向/)
})

test('面积与体积保留幂次，旧译文的等值单位换算不误报', () => {
  for (const [source, good, bad] of [
    ['The area is 3 m².', '面积为3平方米。', '面积为3立方米。'],
    ['We measured 3 cubic centimeters.', '测得3 cm³。', '测得3 cm²。'],
    ['The volume is 3 mm^3.', '体积为3立方毫米。', '体积为3平方毫米。'],
  ]) {
    assert.equal(dataProblem(source, good, []), undefined)
    assert.equal(conservativeReview(row(source, good)), undefined)
    assert.ok(dataProblem(source, bad, []))
    assert.ok(conservativeReview(row(source, bad)))
  }
  assert.ok(dataProblem('We report 2 m² and 3 m³.', '我们报告2立方米和3平方米。', []))
  const area = row('The area is 1 km².', '面积是1,000,000平方米。')
  assert.equal(conservativeReview(area), undefined)
  assert.equal(unchangedReviewData(area, '该区域面积是1,000,000平方米。'), true)
  assert.equal(unchangedReviewData(area, '该区域面积是1,000,000立方米。'), false)
  assert.equal(conservativeReview(row('Height is 1 m and width is 100 cm.', '高度100厘米，宽度1米。')), undefined)
})

test('只有明确把自注意力与交叉注意力替换时才拒绝，普通改写和否定句不重试', async () => {
  for (const [source, target] of [
    ['We use self-attention.', '我们采用注意力机制。'],
    ['We use cross attention.', '我们使用跨注意力。'],
    ['We use self-attention.', '我们没有使用交叉注意力。'],
    ['No self-attention is used.', '仅采用交叉注意力。'],
    ['We use self-attention and cross-attention.', '我们采用交叉注意力和自注意力。'],
  ]) {
    const seg = row(source)
    assert.equal((await translateOne(seg, {}, async () => target, new AbortController().signal)).ok, true)
    assert.equal(seg.attempts, 1)
    assert.equal(conservativeReview(row(source, target)), undefined)
  }
  const seg = row('The network uses cross-attention.')
  const wrong = '网络使用自注意力。'
  assert.ok(conservativeReview(row(seg.payload, wrong)))
  const result = await translateOne(seg, {}, async () => seg.attempts === 1 ? wrong : '网络使用交叉注意力。',
    new AbortController().signal)
  assert.equal(result.raw, '网络使用交叉注意力。')
  assert.equal(seg.attempts, 2)
})

test('否定只作用于紧邻的比较关系，不能反转上下界', async () => {
  const cases = [
    ['Recall does not fall below 82%.', '召回率不低于82%。', '召回率低于82%。'],
    ['The model never drops below 70%.', '模型表现从未低于70%。', '模型表现低于70%。'],
    ['The speed has never risen above 5 m/s.', '速度从未超过每秒5米。', '速度超过每秒5米。'],
    ['The pressure must not drop below 10 kPa.', '压力不得低于10千帕。', '压力低于10千帕。'],
    ['The dose is not above 40 mg.', '剂量不高于40毫克。', '剂量高于40毫克。'],
    ['No value exceeds 50.', '没有一个值超过50。', '每个值都超过50。'],
    ["The input doesn't exceed 16 MB.", '输入大小不超过16 MB。', '输入大小超过16 MB。'],
    ['The method does not require more than 12 examples.', '该方法最多需要12个样本。', '该方法需要超过12个样本。'],
    ['We do not use samples below 50%.', '我们不使用低于50%的样本。', '我们不使用高于50%的样本。'],
    ['We excluded no values above 50.', '我们没有剔除高于50的值。', '我们没有剔除低于50的值。'],
  ]
  for (const [source, good, bad] of cases) {
    const item = row(source, undefined, 'abstract')
    assert.ok((await translateOne(item, {}, async () => good, new AbortController().signal)).ok, good)
    assert.equal(item.attempts, 1)
    assert.equal(conservativeReview(row(source, good)), undefined, good)
    assert.match(dataProblem(source, bad, []) ?? '', /比较方向/, bad)
  }
  assert.match(conservativeReview(row(cases[3][0], cases[3][2])) ?? '', /比较方向/)
})

test('图注与列表的等价写法只请求一次，保留百分号、量级、精度和速率分母', async () => {
  const cases = [
    ['Videos are recorded at 30 fps.', '视频以每秒30帧录制。', '视频以每分钟30帧录制。'],
    ['We process 25 frames every second.', '处理速度为25帧/秒。', '我们处理25帧。'],
    ['The accuracy is 91%, with recall at 85%.', '召回率为百分之85，准确率为百分之91。', '召回率为百分之91，准确率为百分之85。'],
    ['We report −3.6%.', '结果为负百分之3.6。', '结果为百分之3.6。'],
    ['We report 12.50 percent.', '结果为百分之12.50。', '结果为百分之12.5。'],
    ['We report 93 percent.', '得分为百分之93。', '得分为百分之93%。'],
    ['We compare 30 ms, 40 ms and 50 ms.', '我们比较30、40及50毫秒。', '我们比较30、40及50微秒。'],
    ['We use 4 mm, 8 mm or 16 mm.', '我们使用4、8或16毫米。', '我们使用4、8或16厘米。'],
    ['Latency dropped from 14 ms to 8 ms.', '延迟降至8毫秒，14毫秒是原始值。', '延迟由8毫秒降至14毫秒。'],
    ['We collected 12000 samples.', '我们收集了12\u00a0000个样本。', '我们收集了12\u00a0001个样本。'],
  ]
  for (const [i, [source, good, bad]] of cases.entries()) {
    const item = row(source, undefined, i % 2 ? 'item' : 'caption')
    assert.ok((await translateOne(item, {}, async () => good, new AbortController().signal)).ok, good)
    assert.equal(item.attempts, 1)
    assert.equal(conservativeReview(row(source, good)), undefined, good)
    assert.ok(dataProblem(source, bad, []), bad)
  }
  // Explicit model-output preservation remains stricter than review of old conversions.
  assert.ok(dataProblem('It takes 1.5 s.', '需要1500毫秒。', []))
  assert.equal(conservativeReview(row('It takes 1.5 s.', '需要1500毫秒。')), undefined)
  const percent = [{ kind: 'cmd' as const, raw: '\\%', display: '%' }]
  assert.ok(dataProblem('We obtain 93⟦0⟧.', '结果为百分之93⟦0⟧。', percent))
})

test('旧稿帧率仅按明确的双边速率比较，允许精确换算并保留同段其他错误', () => {
  for (const unit of ['fps', 'FPS', 'frames/s', 'frames per second', 'frames every second', 'frames each second']) {
    const source = 'We run at 30 ' + unit + '.'
    for (const good of ['每秒30帧', '30帧/秒', '每秒处理30帧', '每分钟1800帧', '每小时108000帧', '每毫秒0.03帧']) {
      assert.equal(conservativeReview(row(source, '处理速度为' + good + '。')), undefined, unit + ' → ' + good)
    }
    for (const bad of ['每分钟30帧', '30帧/小时', '每小时输出30帧', '每毫秒30帧', '30 帧 / 分钟']) {
      assert.match(conservativeReview(row(source, '处理速度为' + bad + '。')) ?? '', /帧率/, unit + ' → ' + bad)
    }
  }
  assert.equal(conservativeReview(row('We run at 30fps.', '每分钟处理1800帧。')), undefined)
  assert.equal(conservativeReview(row('We run at 0 fps.', '每分钟处理0帧。')), undefined)
  assert.equal(conservativeReview(row('We run at 30 fps.', '我们处理30帧。')), undefined)
  assert.equal(conservativeReview(row('We use 30 fps and 60 fps.', '每秒30帧和60帧。')), undefined)
  assert.ok(conservativeReview(row('At 30 fps, latency is 5 ms.', '每分钟1800帧时延迟为6毫秒。')))
  assert.match(conservativeReview(row('We use at least 30 fps.', '每分钟最多1800帧。')) ?? '', /比较方向/)
})
