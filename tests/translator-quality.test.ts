import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareSegments } from '../src/lib/latex/segments'
import { translateOne, translateSegments } from '../src/lib/translate'
import { needsTranslation, shortProse } from '../src/lib/translation-selection'
import type { Segment } from '../src/lib/types'

const signal = new AbortController().signal
function row(payload: string, commands: string[] = []): Segment {
  const origLatex = payload.replace(/⟦(\d+)⟧/g, (_, i) => commands[i])
  return { id: 0, file: 'article.tex', line: 1, kind: 'para', start: 0, end: origLatex.length,
    payload, origLatex, attempts: 0, status: 'pending', tokens: commands.map(raw => ({ raw, display: '', kind: 'cmd' })) }
}

test('扫描出的短结论、证明和交叉引用确实翻译，保留原始公式、代码及文献标记', async () => {
  for (const [source, answer] of [
    ['We failed.', '我们失败了。'], ['No improvement.', '没有改善。'], ['By induction.', '根据归纳法。'],
    ['We prove $x>0$.', '我们证明⟦0⟧。'], ['Assume $y=3$.', '假设⟦0⟧。'],
    ['See Table~\\ref{tab:data}.', '见表⟦0⟧。'], ['See~\\cite{work}.', '见文献⟦0⟧。'],
    ['Proof of Theorem~\\ref{thm}.', '定理⟦0⟧的证明。'], ['We report 20\\%.', '我们报告的数值为20⟦0⟧。'],
  ]) {
    const [s] = prepareSegments(new Map([['article.tex', source]]), [], { id: 'local' }, 'article.tex').get('article.tex')!
    assert.equal(shortProse(s), true, source)
    await translateSegments([s], { context: {}, complete: async () => answer })
    assert.equal(s.zhPayload, answer, source)
    assert.equal(s.attempts, 1)
    for (const t of s.tokens) assert.ok(s.zhLatex?.includes(t.raw))
  }
  for (const s of [row('Vision Transformer'), row('Nova-8.'), row('⟦0⟧run⟦1⟧once⟦2⟧', ['\\texttt{', '\\_', '}'])]) {
    assert.equal(needsTranslation(s), false)
  }
  assert.equal(shortProse(row('We compare the two groups.')), false)
})

test('相邻引用及空格没有指数回溯，纯型号列表保留，尾随正文继续翻译', () => {
  // With two adjacent optional whitespace runs, these 17 entries used to
  // cause more than 3^16 backtracking paths on the final unmatched words.
  const list = Array.from({ length: 17 }, (_, i) => 'Atlas' + i + ' ⟦' + i + '⟧')
  const tokens = list.map((_, i) => ({ kind: 'cite' as const, display: '', raw: '\\cite{item' + i + '}' }))
  for (const sep of ['  ', ', ', ' ,  ']) {
    const payload = list.join(sep)
    const start = performance.now()
    assert.equal(needsTranslation({ kind: 'para', payload, tokens }), false)
    assert.equal(needsTranslation({ kind: 'para', payload: payload + ' led to important improvements.', tokens }), true)
    assert.ok(performance.now() - start < 1000)
  }
})

test('独立响应的单条 JSON 只还原译文本身，拒绝混入说明、多条、截断或数字错配', async () => {
  const source = 'We repeated the measurement 17 times.'
  const zh = '我们重复测量了17次。'
  for (const answer of [JSON.stringify([zh]), JSON.stringify({ translation: zh }),
    '\x60\x60\x60json\n' + JSON.stringify({ translations: [zh] }) + '\n\x60\x60\x60']) {
    const s = row(source)
    assert.equal((await translateOne(s, {}, async () => answer, signal)).raw, zh)
    assert.equal(s.attempts, 1)
  }
  const quote = '实验名称为"控制组": 我们记录了17次测量。'
  assert.equal((await translateOne(row(source), {}, async () => JSON.stringify({ translation: quote }), signal)).raw, quote)
  for (const answer of [JSON.stringify([zh, zh]), JSON.stringify({ translation: zh, note: '说明' }),
    '{"translation":"另一个译文","translation":"' + zh + '"}', '{"translation":"' + zh,
    JSON.stringify({ translation: zh.replace('17', '71') })]) {
    const s = row(source)
    assert.equal((await translateOne(s, {}, async () => answer, signal)).ok, false)
    assert.equal(s.attempts, 2)
  }
})

test('图注和强调标记不能遮住模型拒答，保留原文中的真实拒答引语和标题', async () => {
  const source = '⟦0⟧We evaluate machine translation quality.⟦1⟧'
  for (const body of ['抱歉，我无法完成您的请求。', '请提供需要翻译的原文。', '我无法完成此翻译请求。', '好的，以下是翻译：翻译质量。']) {
    const s = row(source, ['\\caption{', '}'])
    const r = await translateOne(s, {}, async () => '⟦0⟧' + body + '⟦1⟧', signal)
    assert.equal(r.ok, false, body)
  }
  for (const [en, zh] of [
    ['Sorry, I cannot assist with this request.', '抱歉，我无法处理这一请求。'],
    ['Please provide the original text for translation.', '请提供需要翻译的原文。'],
    ['It is OK.', '好的。'],
    ['Translation: calibrating camera models.', '翻译：相机模型的校准。'],
  ]) assert.equal((await translateOne(row(en), {}, async () => zh, signal)).raw, zh)
})

test('重叠的代码名、型号和百分数按完整字面量恢复，缺值及重复仍拒绝', async () => {
  for (const [source, reply, missing, first] of [
    ['We invoke \\texttt{run\\_step} and \\texttt{run\\_step\\_fast}.',
      '我们调用run_step和run_step_fast。', '我们调用run_step_fast。', true],
    ['We evaluate Atlas-7 and Atlas-70 together.',
      '我们对Atlas-7和Atlas-70进行联合评估。', '我们对Atlas-70进行评估。', false],
    ['We compare 5\\% and 15\\% across 3 groups and 4 controls.',
      '我们比较5%和15%，其中包含⟦2⟧组和⟦3⟧个对照。', '我们比较15%和15%，其中包含⟦2⟧组和⟦3⟧个对照。', false],
  ] as const) {
    for (const answer of [reply, missing]) {
      const [s] = prepareSegments(new Map([['a.tex', source]]), [], { id: 'local' }, 'a.tex').get('a.tex')!
      const result = await translateOne(s, {}, async () => first || s.attempts > 1 ? answer : '', signal)
      assert.equal(result.ok, answer === reply, answer)
      assert.equal(s.attempts, first && result.ok ? 1 : 2)
      if (result.ok && first) assert.equal(result.text, '我们调用\\texttt{run\\_step}和\\texttt{run\\_step\\_fast}。')
    }
  }
})

const prose = [
  'We collected all raw signals from the measurement devices and stored them in the public repository for future research.',
  'The new numerical procedure reduces memory consumption by eliminating redundant checkpoints during the final optimization step.',
  'Our baseline model reached 2, 3, 5, 7, 11 and 13 points in repeated trials with independently initialized random parameters for each stage.',
  'A final experiment was conducted to confirm all of the findings described in this study in accordance with our original evaluation protocol.',
]
const translations = [
  '我们收集了测量设备的原始信号，并将其存入公共仓库供后续研究使用。',
  '新的数值计算过程去除了最后优化步骤中的冗余检查点，因而减少了内存使用。',
  '基线模型多次试验得分分别为⟦0⟧、⟦1⟧、⟦2⟧、⟦3⟧、⟦4⟧和⟦5⟧，各阶段随机参数均独立初始化。',
  '按原始评估协议，我们开展了最终实验，以确认这项研究的所有发现。',
]

test('首轮短句漏译、代码围栏及说明只重试受影响的句子，不重复请求合格内容', async () => {
  for (const reply of ['We failed.', '好的。', '\x60\x60\x60我们失败了。\x60\x60\x60', '**我们失败了。**',
    '{"translation":"我们失败了。","note":"说明"}']) {
    const s = row(['We failed.', ...prose.slice(1)].join(' '))
    const result = await translateOne(s, {}, async ([, prompt]) => {
      if (s.attempts === 1) return JSON.stringify([reply, ...translations.slice(1)])
      assert.deepEqual(JSON.parse(prompt.content.split('按顺序翻译以下数组：')[1]), ['We failed.'])
      return '我们失败了。'
    }, signal)
    assert.equal(result.ok, true, result.reason)
    assert.equal(s.attempts, 2, reply)
    assert.ok(result.raw?.startsWith('我们失败了。' + translations[1]))
  }
})

test('不猜测重复长译文属于哪句，只重试有冲突的两句，原文确实重复时一次通过', async () => {
  for (const same of [false, true]) {
    const s = row([same ? prose[1] : prose[0], ...prose.slice(1)].join(' '))
    const result = await translateOne(s, {}, async ([, prompt]) => {
      if (s.attempts === 1) return JSON.stringify([translations[1], ...translations.slice(1)])
      assert.deepEqual(JSON.parse(prompt.content.split('按顺序翻译以下数组：')[1]), prose.slice(0, 2))
      return JSON.stringify(translations.slice(0, 2))
    }, signal)
    assert.equal(result.ok, true, result.reason)
    assert.equal(s.attempts, same ? 1 : 2)
    assert.ok(result.raw?.startsWith(translations[same ? 1 : 0] + translations[1]))
  }
  const duplicate = translations[0] + translations[0]
  assert.equal((await translateOne(row(prose[0]), {}, async () => duplicate, signal)).ok, false)
})
