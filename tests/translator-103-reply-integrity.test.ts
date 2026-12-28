import assert from 'node:assert/strict'
import test from 'node:test'
import { translateOne } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

const signal = new AbortController().signal
const context = {
  title: 'Continuous Observation', section: 'Results', glossary: 'model = 模型',
  abstract: 'A different report measured ambient light.',
}
function row(payload: string, tokens: Segment['tokens'] = []): Segment {
  return { id: 1, file: 'paper.tex', line: 1, start: 0, end: payload.length, kind: 'para',
    tokens, payload, status: 'pending', attempts: 0 }
}

test('不能把本次真实上下文、完整规则或补译指示附在有效中文前后', async () => {
  const answer = '本文研究模型对不同光线的响应。'
  for (const key of ['论文标题：', '论文摘要（', '本段术语（', '当前章节（', '片段类型：',
    '你是专业的', '保留实验数值', '5. 不要翻译', '上次问题：']) {
    for (const first of [true, false]) {
      const seg = row('The article studies how the model responds to different lighting conditions.')
      const result = await translateOne(seg, context, async ([system, user]) => {
        if (key === '上次问题：' && seg.attempts === 1) return ''
        const copied = (system.content + '\n' + user.content).split('\n').find(s => s.startsWith(key))!
        assert.ok(copied)
        const text = copied.replace(/^\d+\. /, '')
        return first ? text + answer : answer + text
      }, signal)
      assert.equal(seg.attempts, 2, key)
      assert.equal(result.ok, false)
      assert.equal(result.raw, undefined)
    }
  }
})

test('保留真实引用、段落类型、论文标题、术语和指令研究中的译例', async () => {
  for (const [en, zh] of [
    ['The example reads “当前章节（仅供理解）：Results” in our setting.', '在我们的设置中，示例为“当前章节（仅供理解）：Results”。'],
    ['Segment type: regular paragraph.', '片段类型：正文段落。'],
    ['Paper title: Continuous Observation.', '论文标题：Continuous Observation。'],
    ['The prompt says: Do not translate proper nouns, algorithm names or people’s names (retain the original English).',
      '提示中写道：不要翻译专有名词、算法名、人名（保留英文原文）。'],
    ['The term model is retained in this example.', '本例中保留了“model = 模型”这一术语。'],
    ['We use a formal academic style.', '我们使用规范的学术中文。'],
  ]) {
    const seg = row(en)
    const result = await translateOne(seg, context, async () => zh, signal)
    assert.equal(result.raw, zh, result.reason)
    assert.equal(seg.attempts, 1)
  }
})

const source = [
  'The satellite estimates the temperature of independent plots at dawn using the model ⟦0⟧ and the historical observations ⟦1⟧.',
  'The department calibrates the internal pressure level of the device before each measurement following the protocol ⟦2⟧.',
  'The classifier groups the agricultural machinery by size using the conversion table ⟦3⟧ supplied by regional administrators.',
  'The authors report the annual rate of seed growth from the coastal study ⟦4⟧ while excluding animals and other species.',
]
const tokens: Segment['tokens'] = [
  { raw: '$T = x^2$', kind: 'math', display: 'T=x²' },
  { raw: '\\cite{original}', kind: 'cite', display: '' },
  { raw: '\\ref{sec:pressure}', kind: 'ref', display: '' },
  { raw: '\\ref{tab:tractors}', kind: 'ref', display: '' },
  { raw: '\\cite{coastal}', kind: 'cite', display: '' },
]
const good = [
  '卫星在黎明时使用模型⟦0⟧和历史观测⟦1⟧估算各地块的温度。',
  '每次测量前，该部门按规程⟦2⟧校准设备的内部压力。',
  '分类器根据地方管理员提供的换算表⟦3⟧按大小对农业机械分类。',
  '作者报告了沿海研究⟦4⟧的种子年生长率，排除了动物及其他物种。',
]

test('少句时即便各项有独占公式或引文，也不能按剩余编号猜测内容位置', async () => {
  for (const reply of [
    good.slice(1), [good[0], good[2], good[3]], good.slice(0, 3),
    [good[0], good[2].replace('⟦3⟧', '⟦2⟧'), good[3]],
    [good[0], good[1], good[1]], [good[0], good[3], good[1]],
    [good[0], good[1], good[2] + '额外说明。'], [...good, '额外说明。'],
  ]) {
    const seg = row(source.join(' '), tokens)
    const result = await translateOne(seg, context, async ([, user]) => {
      assert.deepEqual(JSON.parse(user.content.split('按顺序翻译以下数组：')[1]), source)
      return JSON.stringify(seg.attempts === 1 ? reply : good)
    }, signal)
    assert.equal(result.raw, good.join(''), result.reason)
    assert.equal(seg.attempts, 2)
  }
})

test('完整数组仅一项夹带本次提示时，保留其余公式与引用并只补译该项', async () => {
  const seg = row(source.join(' '), tokens)
  const result = await translateOne(seg, context, async ([, user]) => {
    const sent = JSON.parse(user.content.split('按顺序翻译以下数组：')[1])
    assert.deepEqual(sent, seg.attempts === 1 ? source : [source[2]])
    return JSON.stringify(seg.attempts === 1
      ? good.map((text, i) => i === 2 ? text + '当前章节（仅供理解）：Results' : text) : [good[2]])
  }, signal)
  assert.equal(result.raw, good.join(''), result.reason)
  assert.equal(seg.attempts, 2)
})

const method: Segment['tokens'][number] = { kind: 'cmd', raw: '\\method{}', display: 'DemoNet' }
const variable: Segment['tokens'][number] = { kind: 'math', raw: '$\\Delta$', display: 'Δ' }
const finalReport = '⟦5⟧ significantly outperforms the earlier system under different lighting conditions.'
const finalZh = '⟦5⟧在不同光照条件下显著优于之前的系统。'

test('行内符号或方法宏作主语时不能仅保留标记、漏译整个谓语，只重试丢失的独立句', async () => {
  for (const [subject, tail, zh] of [
    [method, finalReport, finalZh],
    [variable, '⟦5⟧ represents the difference in measured temperature.', '⟦5⟧代表测量温度之差。'],
  ] as const) {
    const seg = row([...source, tail].join(' '), [...tokens, subject])
    const result = await translateOne(seg, context, async ([, user]) => {
      const sent = JSON.parse(user.content.split('按顺序翻译以下数组：')[1])
      assert.deepEqual(sent, seg.attempts === 1 ? [...source, tail] : [tail])
      return JSON.stringify(seg.attempts === 1 ? [...good, '⟦5⟧'] : [zh])
    }, signal)
    assert.equal(result.raw, good.join('') + zh, result.reason)
    assert.equal(seg.attempts, 2)
  }
})

test('缩写、标题、含标点的行内公式、非独立名称和同位语不触发额外断句', async () => {
  const stop = new Error('仅检查离线请求')
  const prefix = source.join(' ')
  for (const [base, tail, subject, kind] of [
    [prefix.replace(/species\.$/, 'species in Thm.'), '⟦5⟧ is a known result.', variable, 'para'],
    [prefix.replace(/species\.$/, 'species in Fig.'), '⟦5⟧ is a model.', method, 'caption'],
    [prefix, finalReport, method, 'title'],
    [prefix, finalReport, { ...variable, raw: '$\\Delta,$' }, 'para'],
    [prefix, finalReport, { ...method, raw: '\\term{DemoNet}' }, 'para'],
    [prefix, '⟦5⟧, which is an alternative.', method, 'para'],
    [prefix, '⟦5⟧ and other methods.', method, 'para'],
  ] as const) {
    const seg = row(base + ' ' + tail, [...tokens, subject])
    seg.kind = kind
    await assert.rejects(translateOne(seg, context, async ([, user]) => {
      const sent: string[] = JSON.parse(user.content.split('按顺序翻译以下数组：')[1])
      assert.equal(sent.length, source.length)
      assert.equal(sent.join(' '), seg.payload)
      throw stop
    }, signal), e => e === stop)
  }
})

test('额外句界不会让原有的 35 项数组退回整段请求', async () => {
  const extra = Array<string>(31).fill('The observations are available on the project website.')
  const seg = row([...extra, ...source, finalReport].join(' '), [...tokens, method])
  const stop = new Error('仅检查离线请求')
  await assert.rejects(translateOne(seg, context, async ([, user]) => {
    const sent: string[] = JSON.parse(user.content.split('按顺序翻译以下数组：')[1])
    assert.equal(sent.length, 35)
    assert.equal(sent.join(' '), seg.payload)
    throw stop
  }, signal), e => e === stop)
})

const style = (raw = '\\emph{'): Segment['tokens'] => [raw, '}'].map(raw => ({ raw, kind: 'cmd', display: '' }))
const prose = 'We compare ⟦0⟧AlphaNet⟦1⟧ against BetaNet in difficult settings.'
const expanded = '我们⟦0⟧比较了 AlphaNet 和 BetaNet 在困难条件下的表现⟦1⟧。'
const narrowed = '我们比较了 ⟦0⟧AlphaNet⟦1⟧ 和 BetaNet 在困难条件下的表现。'

test('完整的唯一方法名被连同正文一起强调时，仅缩回样式边界，保留全部文字', async () => {
  for (const open of ['\\emph{', '\\textbf{', '\\textit{']) {
    const seg = row(prose, style(open))
    const result = await translateOne(seg, context, async () => expanded, signal)
    assert.equal(result.raw, narrowed)
    assert.equal(result.text, narrowed.replace('⟦0⟧', open).replace('⟦1⟧', '}'))
    assert.equal(seg.attempts, 1)
  }
  // Whitespace elsewhere in the reply has no bearing on a pinned spelling.
  const seg = row('We train ⟦0⟧TestNets⟦1⟧ with ⟦2⟧BaselineNet⟦3⟧ under the same settings.', [...style(), ...style()])
  const zh = '我们在相同设置下训练 ⟦0⟧TestNet⟦1⟧ 和 ⟦2⟧BaselineNet⟦3⟧。'
  const result = await translateOne(seg, context, async () => zh, signal)
  assert.equal(result.raw, zh.replace('TestNet', 'TestNets'))
  assert.equal(seg.attempts, 1)
})

test('不能用恢复标识符掩盖数值、否定、公式、宏、代码、复合名称、重复或不明边界', async () => {
  for (const [input, value, opener = '\\emph{'] of [
    [prose, expanded.replace('比较了', '比较了 5 组')],
    [prose, expanded.replace('比较了', '没有比较')],
    [prose, expanded.replace('比较了', '比较⟦7⟧')],
    [prose, expanded.replace('比较了', '比较 $x$')],
    [prose, expanded.replace('比较了', '比较 \\relax')],
    [prose, expanded, '\\texttt{'],
    [prose, expanded.replace('AlphaNet', 'AlphaNetPlus')],
    [prose, expanded.replace('AlphaNet', 'AlphaNet-2')],
    [prose, expanded.replace('AlphaNet', 'AlphaNet 和 AlphaNet')],
    [prose.replace('AlphaNet', 'AlphaNet-L'), expanded.replace('AlphaNet', 'AlphaNet-L')],
    [prose.replace('BetaNet', 'AlphaNet'), expanded.replace('BetaNet', 'AlphaNet')],
    [prose, expanded.replace('AlphaNet', '受测网络')],
  ]) {
    const seg = row(input, style(opener))
    const result = await translateOne(seg, context, async () => value, signal)
    assert.equal(result.ok, false, value)
    assert.equal(result.raw, undefined)
    assert.equal(seg.attempts, 2)
  }
})

test('分句改回名称边界后仍校验原始数据，问题项只补一次，不丢其他公式', async () => {
  const tail = prose.replace('⟦0⟧', '⟦5⟧').replace('⟦1⟧', '⟦6⟧')
  const wide = expanded.replace('⟦0⟧', '⟦5⟧').replace('⟦1⟧', '⟦6⟧')
  const fixed = narrowed.replace('⟦0⟧', '⟦5⟧').replace('⟦1⟧', '⟦6⟧')
  const seg = row([...source, tail].join(' '), [...tokens, ...style()])
  const result = await translateOne(seg, context, async ([, user]) => {
    const sent: string[] = JSON.parse(user.content.split('按顺序翻译以下数组：')[1])
    assert.deepEqual(sent, seg.attempts === 1 ? [...source, tail] : [tail])
    return JSON.stringify(seg.attempts === 1 ? [...good, wide.replace('我们', '我们共测了 5 组，')] : [wide])
  }, signal)
  assert.equal(result.raw, good.join('') + fixed, result.reason)
  assert.equal(seg.attempts, 2)
})
