import assert from 'node:assert/strict'
import test from 'node:test'
import { translateOne } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

const data = 'We evaluated 5 devices, 10 sensors and 15 actuators during 20 trials, using 25 workers and 30 different instruments to confirm each result.'
const counts = '我们在⟦3⟧次试验中评估了⟦0⟧台设备、⟦1⟧个传感器和⟦2⟧个执行器，并由⟦4⟧位工作人员使用⟦5⟧台不同仪器确认每项结果。'

async function verify(parts: [string, string][], commands: string[] = [], retry = -1) {
  const source = parts.map(([text]) => text)
  const answers = [...parts.map(([, reply]) => reply),
    counts.replace(/⟦(\d+)⟧/g, (_, id) => '⟦' + (+id + commands.length) + '⟧')]
  const payload = [...source, data].join(' ')
  const row: Segment = { id: 1, file: 'local.tex', line: 1, kind: 'para', payload, start: 0, end: payload.length,
    tokens: commands.map(raw => ({ kind: 'cmd', raw, display: '' })), status: 'pending', attempts: 0 }
  const result = await translateOne(row, {}, async ([, user]) => {
    const request = JSON.parse(user.content.split('按顺序翻译以下数组：')[1])
    if (row.attempts === 1) {
      assert.deepEqual(request.slice(0, -1), source)
      return JSON.stringify(answers.map((text, i) => i === retry ? '' : text))
    }
    assert.deepEqual(request, [source[retry]])
    return JSON.stringify([answers[retry]])
  }, new AbortController().signal)
  assert.equal(row.attempts, retry === -1 ? 1 : 2)
  assert.ok(result.raw?.startsWith(answers.slice(0, -1).join('')), result.reason)
  assert.match(result.raw!, /20次试验中评估了5台设备/)
}

test('保留段首标点与连续人名缩写，单位和条件单字母不吞掉后句', async () => {
  await verify([
    ['. We evaluate performance in additional settings.', '。我们在额外场景中评估性能。'],
    ['T. R. Archer reviewed the measurements before publication.', 'T. R. Archer 在发表前检查测量值。'],
    ['The unit of temperature is K.', '温度单位为 K。'],
    ['This independent claim describes a separate observation.', '这一独立结论描述另一个观测结果。'],
    ['The analyst reported no changes under condition B.', '分析人员报告条件 B 下没有变化。'],
    ['Another experiment was conducted later.', '另一项实验随后开展。'],
  ])
})

test('短引语内的整句不拆散，闭引号外的独立说明仍分别校验', async () => {
  await verify([
    ["A technician wrote, \x60\x60The platform moved. It stopped suddenly.''", '技术人员写道：“平台动了。它突然停下了。”'],
    ['Another researcher recorded the observation independently.', '另一名研究人员独立记录了该观测结果。'],
    ['The recorder asked, “Were the doors locked?”', '记录员问：“门锁好了吗？”'],
    ['The supervisor answered immediately.', '主管立即回答。'],
    ['They asked "What is this? More water!"', '他们问：“这是什么？多加些水！”'],
    ['The operator continued.', '操作员继续执行。'],
  ])
})

test('引号内外的格式结束标记随当前句重试，不带上下一条说明', async () => {
  await verify([
    ["The central question is ⟦0⟧\x60\x60Is this extra step necessary?''⟦1⟧", '核心问题是⟦0⟧“这个额外步骤有必要吗？”⟦1⟧'],
    ['We describe our alternative implementation.', '我们描述另一种实现方法。'],
    ["We report \x60\x60⟦2⟧the robot was ready.⟦3⟧''", '我们报告“⟦2⟧机器人已就绪。⟦3⟧”'],
    ['These results demonstrate the benefit.', '这些结果体现了其益处。'],
    ['The instrument records observations during multiple independent sessions.', '仪器记录多个独立时段的观测结果。'],
  ], ['\\emph{', '}', '\\textbf{', '}'], 0)
})

test('长段引文仍按内部句界拆分，末尾独立说明不并入引文', async () => {
  await verify([
    ['The guide says \x60\x60Read the following instructions and use only the information provided in the text to prepare your final response.',
      '手册指出：“请阅读以下说明，仅使用所给材料中的信息准备最终回复。'],
    ['Identify the primary motivations as well as technical constraints of the proposed system.', '说明所提系统的主要动机及技术约束。'],
    ["Provide a concise justification for each recommendation and make the supporting evidence explicit.''",
      '简明阐述每项建议的理由，并明确说明依据。”'],
    ['A new section describes the evaluation protocol.', '下一节介绍评估方案。'],
  ])
})
