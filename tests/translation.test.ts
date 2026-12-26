import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deepSeekCompletion, testDeepSeek, TranslationError } from '../src/lib/deepseek'
import { translateSegments } from '../src/lib/translate'
import { preserveIdentifiers, restorePayload } from '../src/lib/latex/restore'
import type { Segment } from '../src/lib/types'

const key = 'sk-offline-fixture'
const model = 'deepseek-flash'
const signal = new AbortController().signal

test('译文保留代码文件名，数值区间可用中文连接，独立基准名不发请求', async () => {
  const original = '⟦0⟧tools/cam⟦1⟧snap.py⟦2⟧'
  const tokens = ['\\texttt{', '\\_', '}'].map(raw => ({ raw, kind: 'cmd' as const, display: '' }))
  assert.equal(preserveIdentifiers(original, '⟦0⟧工具/相机⟦1⟧拍照.py⟦2⟧', tokens), original)
  const row = sample(0, 'We compare rows 130--234.')
  const name = sample(1, 'CaP-Bench')
  name.kind = 'caption'
  let calls = 0
  await translateSegments([row, name], {context: {}, complete: async () => { calls++; return '我们比较第 130 至 234 行。' }})
  assert.equal(row.status, 'done')
  assert.equal(calls, 1)
})
function sample(id: number, payload = 'We compare the results.'): Segment {
  return { id, kind: 'para', file: 'main.tex', start: 0, end: payload.length, line: id + 1, tokens: [],
    payload, origLatex: payload, status: 'pending', attempts: 0 }
}

test('查询模型与实际翻译使用官方端点，记录用量且不返回推理内容', async t => {
  const usage: unknown[] = []
  const mock = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'error')
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + key)
    if (init.method === 'GET') {
      assert.equal(url, 'https://api.deepseek.com/models')
      return Response.json({ data: [{ id: model }] })
    }
    assert.equal(url, 'https://api.deepseek.com/chat/completions')
    const body = JSON.parse(String(init.body))
    assert.equal(body.model, model)
    assert.equal(body.stream, false)
    assert.equal(body.thinking.type, 'disabled')
    assert.match(body.messages[1].content, /We compare/)
    return Response.json({ choices: [{ message: { content: '我们比较了结果。', reasoning_content: 'ignored' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 21, completion_tokens: 6 } })
  })
  await testDeepSeek(key, model, signal)
  await assert.rejects(testDeepSeek(key, 'other', signal), /没有所选模型/)
  const row = sample(0)
  await translateSegments([row], { context: {}, complete: deepSeekCompletion(key, model, u => usage.push(u)) })
  assert.equal(mock.mock.callCount(), 3)
  assert.equal(row.zhText, '我们比较了结果。')
  assert.deepEqual(usage, [{ promptTokens: 21, completionTokens: 6 }])
})

test('鉴权、余额、参数等永久错误立即停止，不记录上游密钥或错误正文', async t => {
  for (const status of [400, 401, 402, 403, 422]) {
    const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { message: key } }, { status }))
    const rows = Array.from({ length: 10 }, (_, i) => sample(i, 'We compare these methods ' + i))
    await assert.rejects(translateSegments(rows, { complete: deepSeekCompletion(key, model), context: {}, concurrency: 1 }),
      err => err instanceof TranslationError && !err.message.includes(key) && err.code === 'DEEPSEEK_' + status)
    assert.equal(mock.mock.callCount(), 1)
    assert.ok(rows.every(s => s.status === 'pending'))
    mock.mock.restore()
  }
})

test('限流短暂退避后恢复，截断回复不当成有效译文', async t => {
  let hits = 0
  t.mock.method(globalThis, 'fetch', async () => ++hits === 1
    ? new Response(null, { status: 429, headers: { 'Retry-After': '0' } })
    : Response.json({ choices: [{ message: { content: '中文结果' }, finish_reason: hits === 2 ? 'length' : 'stop' }] }))
  const row = sample(0)
  await translateSegments([row], { complete: deepSeekCompletion(key, model), context: {} })
  assert.equal(hits, 3)
  assert.equal(row.zhText, '中文结果')
  assert.equal(row.attempts, 2)
})

test('重复段落只付费一次，数字、标记、公式与不合格返回都经校验', async () => {
  const text = 'The score is 91.2 and 91.2 on 30 samples ⟦0⟧.'
  const rows = [sample(0, text), sample(1, text)]
  for (const row of rows) row.tokens = [{ raw: '$x$', display: '$x$', kind: 'math' }]
  let hits = 0
  await translateSegments(rows, { context: {}, complete: async messages => {
    if (++hits === 1) return '在 30 个样本上得分为 91.2 ⟦0⟧。'
    assert.match(messages[1].content, /数字缺失/)
    return '在 30 个样本上得分为 91.2 和 91.2 ⟦ 0 ⟧。'
  } })
  assert.equal(hits, 2)
  assert.ok(rows.every(row => row.status === 'done' && row.zhLatex?.endsWith('$x$。')))
  const bad = sample(3)
  await translateSegments([bad], { context: {}, complete: async () => '译文：\\foo{中文}\n附注' })
  assert.equal(bad.status, 'fallback')
  assert.equal(bad.zhLatex, bad.origLatex)
  assert.equal(restorePayload('异常⟦xxx⟧', []).ok, false)
})

test('并发任务被暂停后，不再调度后续段落或提交未完成译文', async () => {
  const controller = new AbortController()
  let calls = 0
  const rows = Array.from({ length: 10 }, (_, i) => sample(i, 'We compare these methods ' + i))
  await assert.rejects(translateSegments(rows, {
    signal: controller.signal, concurrency: 2, context: {},
    complete: async () => { if (++calls === 2) controller.abort(new Error('pause')); return '译文' },
  }), /pause/)
  assert.equal(calls, 2)
  assert.ok(rows.every(s => s.status === 'pending'))
})

test('长段校验失败后按句恢复，保留公式并带上章节语境', async () => {
  const english = 'We measure the performance of the proposed robot control policy under several initial conditions and evaluate its ability to generalize to previously unseen tasks.'
  const row = sample(1, english + ' ' + english + ' The score is 12 ⟦0⟧.')
  row.tokens = [{ kind: 'math', raw: '$x$', display: '$x$' }]
  const heading = { ...sample(0, 'Evaluation'), kind: 'heading' as const, status: 'done' as const }
  const zh = '我们在多种初始条件下测量所提出的机器人控制策略的性能，并评估它对未见任务的泛化能力。'
  await translateSegments([heading, row], { context: {}, complete: async messages => {
    assert.match(messages[1].content, /当前章节（仅供理解）：Evaluation/)
    if (row.attempts === 1) return '漏译'
    assert.match(messages[1].content, /按顺序翻译以下数组/)
    return JSON.stringify([zh, zh, '得分为 12 ⟦0⟧。'])
  } })
  assert.equal(row.status, 'done')
  assert.equal(row.zhLatex, zh + zh + '得分为 12 $x$。')
})

test('英语日期允许中文年月日顺序，拒绝错月、错日和额外数值', async () => {
  for (const [source, translated, ok] of [
    ['We evaluated on 17 December 2026.', '我们于 2026 年 12 月 17 日评测。', true],
    ['We ran from 27 October to November 17, 2026.', '我们于2026年十月27日至11月17日运行。', true],
    ['We released the data in April 2022.', '我们于2022年4月发布了数据。', true],
    ['We evaluated on Sept. 17, 2026.', '我们于2026年9月17日评测。', true],
    ['We released the data in Apr. 2022.', '我们于2022年5月发布了数据。', false],
    ['We evaluated on 17 December 2026.', '我们于 2026 年 11 月 17 日评测。', false],
    ['We evaluated on 17 December 2026.', '我们于 2026 年 12 月 16 日评测。', false],
    ['We evaluated on 17 December 2026.', '我们于 2026 年 12 月 17 日评测了 12 次。', false],
  ] as const) {
    const row = sample(0, source)
    await translateSegments([row], { context: {}, complete: async () => translated })
    assert.equal(row.status, ok ? 'done' : 'fallback')
    assert.equal(row.attempts, ok ? 1 : 2)
  }
})

test('型号中的数字相同也不能改名，保留可翻译的英文修饰词', async () => {
  const row = sample(0, 'We compare GPT-6-Astra with a LLaMA-2-based system.')
  await translateSegments([row], { context: {}, complete: async messages => {
    if (row.attempts === 1) return '我们将 GPT-6-Other 与基于 LLaMA-2 的系统进行了比较。'
    assert.match(messages[1].content, /型号或专有名称被改写/)
    assert.match(messages[1].content, /a ⟦1⟧-based system/)
    return '我们将 ⟦0⟧ 与基于 ⟦1⟧ 的系统进行了比较。'
  } })
  assert.equal(row.attempts, 2)
  assert.equal(row.zhLatex, '我们将 GPT-6-Astra 与基于 LLaMA-2 的系统进行了比较。')
})

test('中等长度段落和单独漏译的长句不能被简短中文回复蒙混通过', async () => {
  const sentence = 'We study how changes in camera pose affect the accuracy of a robot control policy.'
  const row = sample(0, sentence)
  await translateSegments([row], { context: {}, complete: async () => '已完成。' })
  assert.equal(row.status, 'fallback')
  assert.match(row.error!, /明显过短/)
  const long = sample(1, Array(5).fill(sentence).join(' '))
  const complete = '我们研究了相机位姿变化对机器人控制策略准确率的影响。'
  await translateSegments([long], { context: {}, complete: async () => long.attempts === 1
    ? '' : JSON.stringify([complete, complete, '好。', complete, complete]) })
  assert.equal(long.status, 'fallback')
  assert.match(long.error!, /第 3 句译文明显过短/)
  assert.equal(long.attempts, 2)
})

test('数值密集片段重试时保护型号、区间、百分比和公式，缓存仍使用原始标记', async () => {
  const source = 'With GPT-6.3-Astra on RoboCasa365, the 3,390 tests use seeds ⟦0⟧152--161⟦1⟧, scoring 75.6⟦2⟧ and 90.8⟦3⟧ on 17 December 2026 ⟦4⟧.'
  const row = sample(0, source)
  row.tokens = ['\\mbox{', '}', '\\%', '\\%', '$x^2$'].map((raw, i) =>
    ({ raw, kind: i === 4 ? 'math' : 'cmd', display: '' }))
  row.origLatex = source.replace(/⟦(\d+)⟧/g, (_, i) => row.tokens[Number(i)].raw)
  const tokens = structuredClone(row.tokens)
  row.error = '前一次校验失败'
  await translateSegments([row], { context: {}, complete: async messages => {
    if (row.attempts === 1) return '数据缺失'
    const prompt = messages[1].content
    assert.match(prompt, /⟦0⟧ = GPT-6\.3-Astra/)
    assert.match(prompt, /⟦1⟧ = RoboCasa365/)
    assert.match(prompt, /⟦2⟧ = 3,390/)
    assert.match(prompt, /⟦4⟧ = 152--161/)
    assert.match(prompt, /⟦6⟧ = 75\.6%/)
    assert.match(prompt, /⟦7⟧ = 90\.8%/)
    assert.match(prompt, /⟦10⟧ = \$x\^2\$/)
    return '在 ⟦ 1 ⟧ 上用 ⟦0⟧ 进行了 ⟦2⟧ 次测试，种子为 ⟦3⟧⟦4⟧⟦5⟧，得分为 ⟦6⟧ 和 ⟦7⟧，日期为 ⟦9⟧ 年 12 月 ⟦8⟧ 日 ⟦10⟧。'
  } })
  assert.equal(row.attempts, 2)
  assert.equal(row.status, 'done')
  assert.equal(row.error, undefined)
  assert.equal(row.payload, source)
  assert.deepEqual(row.tokens, tokens)
  assert.equal(row.zhPayload, '在 RoboCasa365 上用 GPT-6.3-Astra 进行了 3,390 次测试，种子为 ⟦0⟧152--161⟦1⟧，得分为 75.6⟦2⟧ 和 90.8⟦3⟧，日期为 2026 年 12 月 17 日 ⟦4⟧。')
  assert.equal(row.zhLatex, '在 RoboCasa365 上用 GPT-6.3-Astra 进行了 3,390 次测试，种子为 \\mbox{152--161}，得分为 75.6\\% 和 90.8\\%，日期为 2026 年 12 月 17 日 $x^2$。')
})

test('重试丢失或重复数据标记、插入数值时保留英文，拒绝对调百分号前的数值', async () => {
  for (const bad of [
    '我们用 ⟦0⟧ 比较了 ⟦1⟧、⟦1⟧ 和 ⟦3⟧。',
    '我们用 ⟦0⟧ 比较了 ⟦1⟧、⟦2⟧ 和 ⟦4⟧。',
    '我们用 ⟦0⟧ 比较了 ⟦1⟧、⟦2⟧ 和 ⟦3⟧，新增 5 次。',
  ]) {
    const row = sample(0, 'We compare GPT-6 with 10⟦0⟧, 10⟦1⟧ and 20⟦2⟧.')
    row.tokens = Array.from({ length: 3 }, () => ({ kind: 'cmd', raw: '\\%', display: '' }))
    row.origLatex = row.payload.replace(/⟦\d+⟧/g, '\\%')
    await translateSegments([row], { context: {}, complete: async () => row.attempts === 1
      ? '我们比较 GPT-6 的 10⟦0⟧、20⟦1⟧ 和 10⟦2⟧。' : bad })
    assert.equal(row.status, 'fallback')
    assert.equal(row.attempts, 2)
    assert.equal(row.zhLatex, row.origLatex)
    assert.equal(row.zhPayload, undefined)
  }
})

test('百分比与对应标记一起移动时允许符合中文习惯的比较顺序', async () => {
  const row = sample(0, 'This represents a 7.52⟦0⟧ absolute gain compared with 75.17⟦1⟧.')
  row.tokens = Array.from({ length: 2 }, () => ({ kind: 'cmd', raw: '\\%', display: '' }))
  await translateSegments([row], { context: {}, complete: async () => '相比 75.17⟦1⟧，绝对提升为 7.52⟦0⟧。' })
  assert.equal(row.attempts, 1)
  assert.equal(row.zhLatex, '相比 75.17\\%，绝对提升为 7.52\\%。')
})

test('按句重试容忍标记内空格，禁止两个相同数值跨句交换编号', async () => {
  const first = 'We evaluate the proposed system on 500 validation examples under different lighting conditions and with variations in camera pose, background texture and the spatial arrangement of the objects ⟦0⟧.'
  const second = 'We then measure the accuracy and robustness of VLA-2 using another 500 test examples with previously unseen objects and 3D positions sampled from the test distribution ⟦1⟧.'
  for (const swap of [false, true]) {
    const row = sample(0, first + ' ' + second)
    row.tokens = ['$a$', '$b$'].map(raw => ({ kind: 'math', raw, display: raw }))
    await translateSegments([row], { context: {}, complete: async messages => {
      if (row.attempts === 1) return '漏译'
      const chunks = JSON.parse(messages[1].content.split('按顺序翻译以下数组：')[1])
      assert.equal(chunks.length, 2)
      assert.match(chunks[0], /⟦0⟧ validation examples/)
      assert.match(chunks[1], /⟦3⟧ test examples/)
      return JSON.stringify([
        '我们在不同的照明条件、相机位姿、背景纹理和物体空间排列下，利用 ⟦ ' + (swap ? 3 : 0) + ' ⟧ 个验证样本评估所提系统 ⟦ 1 ⟧。',
        '然后我们用另外 ⟦' + (swap ? 0 : 3) + '⟧ 个测试样本，测量 ⟦2⟧ 在未见物体和从测试分布采样的 ⟦4⟧ 位置上的准确性与鲁棒性 ⟦5⟧。',
      ])
    } })
    assert.equal(row.attempts, 2)
    assert.equal(row.status, swap ? 'fallback' : 'done')
    if (swap) assert.match(row.error!, /第 1 句/)
    else {
      assert.match(row.zhLatex!, /500 个验证样本.*\$a\$.*500 个测试样本.*VLA-2.*3D.*\$b\$/)
      assert.deepEqual(row.zhPayload?.match(/⟦\d+⟧/g), ['⟦0⟧', '⟦1⟧'])
    }
  }
})

test('独立强调的模型名在译文中保留，普通强调短语继续翻译，错位标记不得抹掉', async () => {
  const tokens = ['\\emph{', '}'].map(raw => ({ raw, kind: 'cmd' as const, display: '' }))
  for (const name of ['PagedAttention', 'OpenRUA', 'XGBoost', 'SmolVLA']) {
    const original = '⟦0⟧' + name + '⟦1⟧'
    assert.equal(preserveIdentifiers(original, '⟦0⟧方法⟦1⟧', tokens, { methodNames: true }), original)
    assert.equal(preserveIdentifiers(original, '⟦0⟧错误⟦2⟧⟦1⟧', tokens, { methodNames: true }), '⟦0⟧错误⟦2⟧⟦1⟧')
  }
  assert.equal(preserveIdentifiers('⟦0⟧Self Attention⟦1⟧', '⟦0⟧自注意力⟦1⟧', tokens, { methodNames: true }), '⟦0⟧自注意力⟦1⟧')
  assert.equal(preserveIdentifiers('⟦0⟧ResNets⟦1⟧', '⟦0⟧ResNet⟦1⟧', tokens), '⟦0⟧ResNet⟦1⟧')
  assert.equal(preserveIdentifiers('⟦0⟧RoboDojo.⟦1⟧', '⟦0⟧RoboDojo。⟦1⟧', tokens, { methodNames: true }), '⟦0⟧RoboDojo。⟦1⟧')
  const standalone: Segment = { ...sample(1, '⟦0⟧PagedAttention⟦1⟧'), kind: 'heading', tokens, origLatex: '\\emph{PagedAttention}' }
  const title: Segment = { ...sample(2, 'Improving inference with ⟦0⟧PagedAttention⟦1⟧'), kind: 'title', tokens }
  let calls = 0
  await translateSegments([standalone, title], { context: {}, complete: async () => {
    calls++
    return '使用⟦0⟧分页注意力⟦1⟧改进推理'
  } })
  assert.equal(calls, 1)
  assert.equal(standalone.zhLatex, standalone.origLatex)
  assert.equal(title.zhLatex, '使用\\emph{PagedAttention}改进推理')
})
