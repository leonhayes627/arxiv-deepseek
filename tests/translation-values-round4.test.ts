import test from 'node:test'
import assert from 'node:assert/strict'
import { dataProblem } from '../src/lib/translation-values'
import { translateOne } from '../src/lib/translate'
import type { ProtectedToken, Segment } from '../src/lib/types'

type Pair = [source: string, translation: string]

function check(expected: RegExp | undefined, pairs: Pair[], tokens: ProtectedToken[] = []) {
  for (const [source, translation] of pairs) {
    const reason = dataProblem(source, translation, tokens)
    const message = source + ' → ' + translation + ' (' + (reason ?? '通过') + ')'
    if (expected) assert.match(reason ?? '', expected, message)
    else assert.equal(reason, undefined, message)
  }
}

test('复合单位和前缀必须与各自数值对应，速率的时间分母不能丢失或调换', () => {
  check(/单位/, [
    ['A 10-ms delay.', '延迟10-ns。'],
    ['The bandwidth is 10 MB/s.', '带宽为10 MB/ms。'],
    ['The speed is 10 km/s.', '速度是10公里。'],
    ['The energy is 50 keV.', '能量为50 MeV。'],
    ['We use 5 mAh.', '使用5 Ah。'],
    ['We use 5 micrograms.', '使用5纳克。'],
    ['The laser operates at 5 THz.', '激光工作在5 PHz。'],
    ['The rate is 4 tokens/s.', '速率为4 tokens/min。'],
    ['We generate 20 samples/s.', '每小时生成20个样本。'],
    ['The temperature is 300 K.', '温度为300千。'],
  ])
  check(undefined, [
    ['The bandwidth is 10 MB/s.', '每秒传输10兆字节。'],
    ['We transfer 10 MB every second.', '我们每秒传输10 MB。'],
    ['Read speeds are 10 MB/s and 12 MB/s.', '每秒分别读取10 MB和12 MB。'],
    ['The bandwidth is 10 Mb/s.', '带宽为10 Mbps。'],
    ['The bandwidth is 10 Mbit/s.', '带宽为每秒10兆比特。'],
    ['A 10-ms delay.', '延迟10毫秒。'],
    ['We generate 10 tokens/s.', '每秒生成10个 token。'],
    ['We sample at 10 samples/s.', '每秒采样10次。'],
    ['The speed is 10 km/h.', '速度为每小时10千米。'],
    ['The temperature is 300 K.', '温度为300开尔文。'],
    ['We test on 30K examples at a temperature of 0.7.', '在温度0.7下用30千个样本测试。'],
    ['A 256x512 pixel image.', '一幅256×512像素的图像。'],
  ])
})

test('重复阈值逐一匹配，区分最大值、最小值、否定句和后置限制', () => {
  check(/比较方向/, [
    ['Use at least 5 rows and at least 5 columns.', '至少用5行，至多用5列。'],
    ['Use at least 5 samples.', '使用5个样本以下。'],
    ['Use at least 5 samples.', '至少5个样本以下。'],
    ['Use at most 10 samples.', '使用约10个样本。'],
    ['Use at least 10 samples.', '使用10个样本。'],
    ['The rate does not exceed 5%.', '速率超过5%。'],
    ['The peak is below 10 K.', '峰值高于10 K。'],
    ['The duration is shorter than 5 ms.', '持续时间大于5毫秒。'],
    ['The duration is longer than 5 ms.', '持续时间小于5毫秒。'],
    ['The count is no larger than 5.', '数量大于5。'],
    ['The rate is higher than 4%.', '速率低于4%。'],
    ['Use an upper bound of 5.', '使用下界5。'],
    ['Use 5 or more samples.', '样本不超过5个。'],
    ['Use 5 or fewer samples.', '样本不少于5个。'],
  ])
  check(undefined, [
    ['Use at most 5 samples.', '样本不会超过5个。'],
    ['Use at least 5 items.', '数量不应少于5项。'],
    ['Use 10 or fewer samples.', '我们要求样本至多10个。'],
    ['Use at least 10 samples.', '至少需要使用10个样本。'],
    ['Use at least 10 samples.', '我们使用10个样本或更多。'],
    ['Use at least 5 rows and at most 5 columns.', '使用至多5列和至少5行。'],
    ['We need a value greater than or equal to 3.', '需要大于等于3的值。'],
  ])
})

test('行内文字的不等式保留两侧约束和变量归属，允许正确交换操作数', () => {
  check(/比较方向/, [
    ['We require 0 < p < 0.05.', '要求0 > p < 0.05。'],
    ['We require x > 5 and y < 5.', '要求x < 5且y > 5。'],
    ['We set x = 3 and y = 4.', '设置x = 4且y = 3。'],
    ['We set α = 1 and β = 2.', '设置α = 2且β = 1。'],
  ])
  check(undefined, [
    ['We require 0 < p < 0.05.', '要求0.05 > p > 0。'],
    ['We require x > 5 and y < 5.', '要求5 > y且5 < x。'],
    ['We set α = 1 and β = 2.', '设置β = 2且α = 1。'],
    ['样本数不得超过2700万。', '样本数量不得超过2700万。'],
  ])
})

test('增减方向、变化量和终值与数字绑定，保留正确换序和受保护的百分号', () => {
  check(/增减方向/, [
    ['The error decreased by 5%.', '误差增加了5%。'],
    ['Throughput grew from 20 to 30.', '吞吐量从20降至30。'],
    ['We reduced the latency from 8 ms to 3 ms.', '我们将延迟从8毫秒提高到3毫秒。'],
    ['The average number increased by 10%.', '平均数量增至10%。'],
    ['The count fell from 10 to 2.', '数量由10升至2。'],
  ])
  const percent: ProtectedToken[] = [{ kind: 'cmd', raw: '\\%', display: '%' }]
  check(/增减方向/, [['The loss fell to 5⟦0⟧.', '损失减少了5⟦0⟧。']], percent)
  check(undefined, [
    ['The cost increased by 5⟦0⟧.', '成本上升了5⟦0⟧。'],
    ['The loss fell to 5⟦0⟧.', '损失减少到5⟦0⟧。'],
  ], percent)
  check(undefined, [
    ['The cost grew by 3 and the latency dropped by 5 ms.', '延迟降低了5毫秒，成本增长了3。'],
    ['The loss was reduced from 10% to 5%.', '损失从10%下降到5%。'],
  ])
})

test('图表编号、指标、数值归属和乘法结构保持原义，允许中文调整顺序', () => {
  check(/对调/, [
    ['The height was 2 and the width was 3.', '高度为3，宽度为2。'],
    ['Our dataset has 50 training and 20 test samples.', '训练集20个，测试集50个。'],
    ['Training and inference require 5 and 3 ms, respectively.', '训练和推理分别耗时3和5毫秒。'],
    ['The model has 8 layers and 12 heads.', '模型有12层和8个头。'],
    ['We use 13 datasets and 14 images.', '使用14个数据集和13张图像。'],
    ['Precision is 80% and recall is 90%.', '精确率为90%，召回率为80%。'],
    ['Recall and precision are 70 and 80 percent, respectively.', '召回率和精确率分别为80%和70%。'],
    ['Figure 3 and Table 2.', '图2和表3。'],
    ['The mean was 10 and the median was 20.', '平均值为20，中位数为10。'],
  ])
  check(/乘法|幂次/, [
    ['The count is 10^6.', '数量为10至6。'],
    ['The image measures 3 x 5 pixels.', '图像尺寸为3和5像素。'],
  ])
  check(undefined, [
    ['Figure 3 and Table 2.', '表2与图3。'],
    ['Recall and precision are 70 and 80 percent, respectively.', '精确率和召回率分别为80%和70%。'],
    ['Training and inference require 5 and 3 ms, respectively.', '推理和训练分别耗时3和5毫秒。'],
    ['We use a 3 x 5 kernel, with 3 and 5 channels.', '使用3×5的核，通道数为3和5。'],
  ])
})

test('区分硬件和模型编号、相反术语，兼容缩写、复数及多术语共现', () => {
  check(/型号/, [
    ['We use gpt-4o for translation.', '使用claude-4o翻译。'],
    ['We use A100 GPUs.', '使用H100 GPU。'],
  ])
  check(/术语/, [
    ['We use four GPUs.', '使用四个CPU。'],
    ['We report the true positive rate.', '报告假阳性率。'],
    ['We report the false negative rate.', '报告假阳性率。'],
    ['The model improves recall.', '模型改善了精确率。'],
    ['We use an encoder.', '我们使用解码器。'],
    ['We use the training set.', '我们使用测试集。'],
    ['We test the baseline GPT in a new environment.', '我们在新环境下测试基准模型BERT。'],
  ])
  check(undefined, [
    ['We use A100s in Stage 3.', '在第3阶段使用A100。'],
    ['The test split and the training set.', '测试集和训练数据。'],
    ['We use a GPU and a central processing unit.', '我们使用一块图形处理单元和一个CPU。'],
    ['The precision and the true positive rate.', '精度与召回率。'],
    ['We use a decoder following the encoder.', '使用编码器接解码器。'],
  ])
})

test('仅调用本机模拟回调，错误术语最多重试一次且不修改原始片段', async () => {
  const source = 'The encoder processes the input image.'
  for (const corrected of [true, false]) {
    const row: Segment = { id: 1, file: 'main.tex', line: 1, start: 0, end: source.length,
      payload: source, origLatex: source, tokens: [], kind: 'para', status: 'pending', attempts: 0 }
    let calls = 0
    const result = await translateOne(row, {}, async messages => {
      if (++calls === 2) assert.match(messages[1].content, /关键术语/)
      return calls === 2 && corrected ? '编码器处理输入图像。' : '解码器处理输入图像。'
    }, new AbortController().signal)
    assert.equal(calls, 2)
    assert.equal(result.ok, corrected)
    assert.equal(row.payload, source)
    assert.equal(row.origLatex, source)
    assert.deepEqual(row.tokens, [])
  }
})
