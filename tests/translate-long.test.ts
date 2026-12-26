import { test } from 'node:test'
import assert from 'node:assert/strict'
import { translateOne } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

function segment(payload: string, commands: string[], kind: Segment['kind'] = 'para'): Segment {
  const tokens: Segment['tokens'] = commands.map(raw => ({
    raw, kind: raw.startsWith('\\cite') ? 'cite' : /^\\C?ref/.test(raw) ? 'ref' : 'cmd', display: '',
  }))
  const origLatex = payload.replace(/⟦(\d+)⟧/g, (_, i) => tokens[i].raw)
  return { id: 1, file: 'main.tex', line: 1, start: 0, end: origLatex.length,
    payload, tokens, origLatex, kind, status: 'pending', attempts: 0 }
}

async function retry(row: Segment, reply: (chunks: string[], prompt: string) => string) {
  const original = structuredClone(row)
  const result = await translateOne(row, {}, async ([system, user]) => {
    if (row.attempts === 1) {
      assert.ok(user.content.endsWith(row.payload))
      assert.doesNotMatch(system.content, /JSON/)
      return ''
    }
    const chunks: string[] = JSON.parse(user.content.split('按顺序翻译以下数组：')[1])
    assert.ok(system.content.includes('含 ' + chunks.length + ' 项的 JSON 字符串数组'))
    assert.doesNotMatch(system.content, /不要引号/)
    return reply(chunks, user.content)
  }, new AbortController().signal)
  assert.deepEqual(row, { ...original, attempts: 2 })
  return result
}

test('中等长度的嵌套图注在加粗结束后分句，保护日期并逐句核对月份', async () => {
  const text = '⟦0⟧⟦1⟧Observation log.⟦2⟧ We list every recorded trial in the order in which the operators submitted their reports, including runs without a final decision. The log covers daily observations from 27 October to 17 November 2026 and does not describe a controlled experiment.⟦3⟧'
  assert.ok(text.length >= 240 && text.length <= 340)
  for (const month of [10, 11]) {
    const result = await retry(segment(text, ['\\caption{', '\\textbf{', '}', '}'], 'caption'), (chunks, prompt) => {
      assert.equal(chunks.length, 3)
      assert.equal(chunks[0], '⟦0⟧⟦1⟧Observation log.⟦2⟧')
      assert.match(chunks[2], /⟦3⟧ October to ⟦4⟧ November ⟦5⟧/)
      assert.match(prompt, /⟦6⟧ = 格式结束/)
      return JSON.stringify([
        '⟦0⟧⟦1⟧观测日志。⟦2⟧',
        '所有试验记录均按操作员提交报告的时间排序，其中也有尚未作出最终判断的试验。',
        '日志记录的是⟦5⟧年' + month + '月⟦3⟧日至11月⟦4⟧日的日常观测，未涉及受控实验。⟦6⟧',
      ])
    })
    assert.equal(result.ok, month === 10, result.reason)
    if (result.ok) {
      assert.match(result.text!, /^\\caption\{\\textbf\{观测日志。\}.*2026年10月27日至11月17日.*\}$/)
      assert.deepEqual(result.raw!.match(/⟦\d+⟧/g), ['⟦0⟧', '⟦1⟧', '⟦2⟧', '⟦3⟧'])
    } else assert.match(result.reason!, /第 3 句/)
  }
})

test('句首型号和交叉引用可识别，固定区间、引文和百分比恢复原始结构', async () => {
  const text = 'We use seeds ⟦0⟧152--161⟦1⟧ for the experiments and record all individual measurements under identical conditions. VLA-3~⟦2⟧ reaches 91.2⟦3⟧ on the examples in Fig. ⟦4⟧ after the last training stage. ⟦5⟧ shows how the score changes during training and evaluation.'
  const commands = ['\\mbox{', '}', '\\cite{run}', '\\%', '\\ref{fig:run}', '\\Cref{fig:track}']
  const ordered = [
    '我们用种子⟦0⟧开展实验，在相同条件下记录每项测量值。',
    '最后一个训练阶段结束后，⟦1⟧取得⟦2⟧的得分，样例见图⟦3⟧。',
    '⟦4⟧展示了训练和评测期间分数的变化情况。',
  ]
  const result = await retry(segment(text, commands), (chunks, prompt) => {
    assert.equal(chunks.length, 3)
    assert.match(chunks[0], /seeds ⟦0⟧ for/)
    assert.match(chunks[1], /^⟦1⟧ reaches ⟦2⟧ .*Fig\. ⟦3⟧ after/)
    assert.match(chunks[2], /^⟦4⟧ shows/)
    assert.match(prompt, /⟦1⟧ = VLA-3（含原文引用）/)
    assert.match(prompt, /⟦2⟧ = 91\.2%/)
    return '\x60\x60\x60JSON\n' + JSON.stringify(ordered) + '\n\x60\x60\x60'
  })
  assert.equal(result.ok, true, result.reason)
  assert.match(result.raw!, /⟦0⟧152--161⟦1⟧.*VLA-3~⟦2⟧.*91\.2⟦3⟧.*⟦4⟧.*⟦5⟧/)
  assert.match(result.text!, /\\mbox\{152--161\}.*\\cite\{run\}.*91\.2\\%.*\\ref\{fig:run\}.*\\Cref\{fig:track\}/)
  for (const bad of [
    [ordered[0], '最后一个训练阶段结束后，⟦1⟧在图⟦3⟧的样例上达到⟦2⟧。', ordered[2]],
    ['种子152--161。', ...ordered.slice(1)],
    [ordered[0] + '⟦1⟧', ordered[1].replace('⟦1⟧', ''), ordered[2]],
    [ordered[0], ordered[1].replace('⟦1⟧', '⟦1⟧⟦1⟧'), ordered[2]],
    [ordered[0], ordered[1].replace('⟦2⟧', '⟦999⟧'), ordered[2]],
    ordered.slice(0, 2), [...ordered, '附加内容。'],
  ]) {
    const failure = await retry(segment(text, commands), () => JSON.stringify(bad))
    assert.equal(failure.ok, false)
    assert.match(failure.reason!, /标记或数值不匹配|句数不正确/)
  }
})

test('数值和 TeX 细空格共用标记，单位仍须与数值匹配', async () => {
  const text = 'The robot performs a stroke of 15 to 20⟦0⟧cm along the surface in each test, with the speed and pressure held constant throughout. In the control group, a stroke of 10⟦1⟧cm was too short to satisfy the requirement under the same experimental conditions.'
  for (const unit of ['厘米', '毫米']) {
    const result = await retry(segment(text, ['\\,', '\\,']), chunks => {
      assert.match(chunks[0], /⟦0⟧ to ⟦1⟧cm/)
      assert.match(chunks[1], /⟦2⟧cm/)
      return JSON.stringify([
        '机器人在每次试验中沿表面划动⟦0⟧至⟦1⟧厘米，全程保持速度和压力恒定。',
        '在相同的实验条件下，对照组的划动距离只有⟦2⟧' + unit + '，未能达到要求。',
      ])
    })
    assert.equal(result.ok, unit === '厘米', result.reason)
    if (result.ok) assert.match(result.text!, /15至20\\,厘米.*10\\,厘米/)
    else assert.match(result.reason!, /第 2 句单位/)
  }
})

test('只合并同类固定列表和代码标识符，不吞掉图注正文或月份缩写', async () => {
  const text = 'We implemented ⟦0⟧locate⟦1⟧ for the following operations: ⟦2⟧, ⟦3⟧, ⟦4⟧ and ⟦5⟧. We started collecting the evaluation data on Sept. 17, 2026 and obtained 42 usable records after excluding examples from an unrelated experiment under a different protocol.'
  const commands = ['\\texttt{', '}', '\\op{scan}', '\\op{place}', '\\op{lift}', '\\op{rotate}']
  const result = await retry(segment(text, commands), (chunks, prompt) => {
    assert.equal(chunks.length, 2)
    assert.match(chunks[0], /implemented ⟦0⟧ .*⟦1⟧ and ⟦2⟧\.$/)
    assert.match(chunks[1], /Sept\. ⟦3⟧, ⟦4⟧ .*⟦5⟧ usable/)
    assert.match(prompt, /⟦1⟧ = .*3 项固定列表/)
    return JSON.stringify([
      '我们为下列操作实现了⟦0⟧，包括⟦1⟧和⟦2⟧。',
      '我们自⟦4⟧年9月⟦3⟧日开始采集评测数据，剔除采用另一套流程的无关实验样本后得到⟦5⟧条可用记录。',
    ])
  })
  assert.equal(result.ok, true, result.reason)
  assert.match(result.text!, /\\texttt\{locate\}.*\\op\{scan\}, \\op\{place\}, \\op\{lift\}和\\op\{rotate\}.*2026年9月17日.*42条/)
})
