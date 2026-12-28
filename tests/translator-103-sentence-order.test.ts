import assert from 'node:assert/strict'
import test from 'node:test'
import type { SentenceProgress } from '../src/lib/sentence-progress'
import { translateOne, translateSegments } from '../src/lib/translate'
import { combineSentences, referenceOrder, sentenceReferenceOrder } from '../src/lib/translation-markers'
import type { ProtectedToken, Segment } from '../src/lib/types'

const token = (raw: string, kind: ProtectedToken['kind'] = 'cmd', display = ''): ProtectedToken => ({ raw, kind, display })
const signal = new AbortController().signal
const named = [
  token('$x$', 'math'), token('$y$', 'math'), token('\\method{}', 'cmd', 'SampleNet'),
  token('\\ref{tab:results}', 'ref'), token('\\cite{details}', 'cite'),
]
const en = [
  'To assess the sensitivity of the optical system under conditions ⟦0⟧ and ⟦1⟧, we use 12 training images and 4 test images captured with the same camera at a constant exposure time.',
  'We compare ⟦2⟧ against the reference method in Table~⟦3⟧.',
  'The independent evaluation team reports further details of each experiment and the complete set of observations collected by the registry in the supplementary material ⟦4⟧.',
]
const zh = [
  '为评估光学系统在条件⟦0⟧和⟦1⟧下的灵敏度，我们使用固定曝光时间在同一台相机上拍摄的 4 张测试图像和 12 张训练图像。',
  '我们在表⟦3⟧中将⟦2⟧与基准方法进行比较。',
  '独立评测团队在补充材料⟦4⟧中报告了每项实验的更多细节，并给出了登记处收集的全部观测数据。',
]
const table = [...named.slice(0, 2), token('\\textbf{'), token('}'), ...named.slice(3)]
const rowEn = [en[0], 'The results in row ⟦2⟧(ii)⟦3⟧ of Table~⟦4⟧ confirm the reduction in noise.', en[2].replace('⟦4⟧', '⟦5⟧')]
const rowZh = [
  '我们考察了光学系统在条件⟦0⟧下的灵敏度。条件⟦1⟧下也进行了评估，使用同一相机以固定曝光时间拍摄的 12 张训练图像和 4 张测试图像。',
  '表⟦4⟧第⟦2⟧(ii)⟦3⟧行的结果证实噪声降低了。', zh[2].replace('⟦4⟧', '⟦5⟧'),
]
const valid = [{ source: en, reply: zh, tokens: named }, { source: rowEn, reply: rowZh, tokens: table }]
const request = (body: string): string[] => JSON.parse(body.split('按顺序翻译以下数组：')[1])

function paragraph(source: string[], tokens: ProtectedToken[]): Segment {
  const payload = source.join(' ')
  return { id: 1, line: 1, file: 'article.tex', kind: 'para', start: 0, end: payload.length,
    status: 'pending', attempts: 0, tokens, payload }
}

function checkpoint() {
  let saved: { scope: string; values: (string | null)[] } | undefined
  const progress: SentenceProgress = {
    has: () => !!saved,
    get: (_, scope) => saved?.scope === scope ? saved.values : undefined,
    async save(_, scope, values) { saved = { scope, values: [...values] } },
    async clear() { saved = undefined },
  }
  return { progress, stored: () => saved?.values }
}

test('其他句子的数字顺序或句号数不会否定已通过逐句复核的单个图表引用', async () => {
  for (const { source, reply, tokens } of valid) {
    const row = paragraph(source, tokens), joined = combineSentences(reply)
    assert.equal(referenceOrder(row.payload, joined, tokens), false)
    assert.ok(sentenceReferenceOrder(row.payload, joined, tokens, source, reply))
    const first = await translateOne(row, {}, async ([, user]) => {
      assert.deepEqual(request(user.content), source)
      return JSON.stringify(reply)
    }, signal)
    assert.equal(first.raw, joined, first.reason)
    assert.equal(row.attempts, 1)

    const retry = paragraph(source, tokens)
    const result = await translateOne(retry, {}, async ([, user]) => {
      assert.deepEqual(request(user.content), retry.attempts === 1 ? source : [source[0]])
      return JSON.stringify(retry.attempts === 1 ? [null, ...reply.slice(1)] : [reply[0]])
    }, signal)
    assert.equal(retry.attempts, 2)
    assert.deepEqual(result, first)
  }
})

test('先出现的 Sec. 和 Fig. 仍须与原引用及中文类别一一对应', async () => {
  for (const [label, key, target] of [['Sec.', 'sec', '第⟦2⟧节'], ['Fig.', 'fig', '图⟦2⟧']]) {
    const source = [en[0], 'See ' + label + '~⟦2⟧ for details about ⟦3⟧.', en[2]]
    const tokens = [...named.slice(0, 2), token('\\ref{' + key + ':method}', 'ref'), named[2], named[4]]
    const value = [zh[0], '关于⟦3⟧的细节见' + target + '。', zh[2]]
    const row = paragraph(source, tokens)
    const result = await translateOne(row, {}, async () => JSON.stringify(value), signal)
    assert.equal(result.raw, value.join(''), result.reason)
    assert.equal(row.attempts, 1)
    const wrong = [zh[0], '关于⟦3⟧的细节见表⟦2⟧。', zh[2]]
    assert.equal(sentenceReferenceOrder(row.payload, wrong.join(''), tokens, source, wrong), false)
  }
})

test('重启后重验保留的调序句，补齐缺口与首次成功得到相同译文', async () => {
  const paused = new Error('模拟中断')
  for (const { source, reply, tokens } of valid) {
    const { progress, stored } = checkpoint()
    const first = paragraph(source, tokens)
    await assert.rejects(translateOne(first, {}, async () => {
      if (first.attempts === 1) return JSON.stringify([null, ...reply.slice(1)])
      throw paused
    }, signal, undefined, progress), e => e === paused)
    assert.deepEqual(stored(), [null, ...reply.slice(1)])
    const next = paragraph(source, tokens)
    await translateSegments([next], { context: {}, sentenceProgress: progress, complete: async ([, user]) => {
      assert.deepEqual(request(user.content), [source[0]])
      return JSON.stringify([reply[0]])
    } })
    assert.equal(next.attempts, 1)
    assert.equal(next.zhPayload, combineSentences(reply))
    assert.equal(next.status, 'done')
    assert.equal(stored(), undefined)
  }
})

test('整段塞进一项或合并两项不构成调序证据，按原始分句重新回复后才可放行', async () => {
  for (const items of [[zh.join('')], [zh[0], zh[1] + zh[2]], [zh.join('').replace('比较', '额外调整')]]) {
    const row = paragraph(en, named)
    const fail = await translateOne(row, {}, async () => JSON.stringify(items), signal)
    assert.equal(fail.ok, false)
    assert.equal(fail.reason, '占位标记顺序发生变化')
    assert.equal(row.attempts, 2)
    const retry = paragraph(en, named)
    const fixed = await translateOne(retry, {}, async ([, user]) => {
      assert.deepEqual(request(user.content), en)
      return JSON.stringify(retry.attempts === 1 ? items : zh)
    }, signal)
    assert.equal(retry.attempts, 2)
    assert.equal(fixed.raw, zh.join(''))
  }
})

test('重组部分回复在断点恢复后仍保持原检查，不能把推断的句界当作明确分句', async () => {
  const { progress, stored } = checkpoint()
  const paused = new Error('模拟中断')
  const row = paragraph(en, named)
  await assert.rejects(translateOne(row, {}, async () => {
    if (row.attempts === 1) return JSON.stringify([zh.join('').replace('12 张', '24 张')])
    throw paused
  }, signal, undefined, progress), e => e === paused)
  assert.deepEqual(stored(), [null, zh[1], zh[2]])
  const resumed = paragraph(en, named)
  const fixed = await translateOne(resumed, {}, async ([, user]) => {
    assert.deepEqual(request(user.content), resumed.attempts === 1 ? [en[0]] : en)
    return JSON.stringify(resumed.attempts === 1 ? [zh[0]] : zh)
  }, signal, undefined, progress)
  assert.equal(resumed.attempts, 2)
  assert.equal(fixed.raw, zh.join(''))
  assert.equal(stored(), undefined)
})

test('整段改写、增删内容或未验证的直接回包不能借用分句结果', async () => {
  const original = en.join(' '), translated = combineSentences(zh)
  for (const unverified of ['新增说明。' + translated, translated + '额外信息。', translated.replace('基准方法', '其他方法'),
    translated.replace('12 张', '24 张'), translated.slice(0, -1)]) {
    assert.equal(sentenceReferenceOrder(original, unverified, named, en, zh), false)
  }
  assert.equal(sentenceReferenceOrder(original.replace('12', '24'), translated, named, en, zh), false)
  assert.equal(sentenceReferenceOrder(original, translated, named, en, zh.slice(1)), false)
  const short = paragraph(['We test 12 images in 4 batches.', 'We compare ⟦0⟧ in Table~⟦1⟧.'], named.slice(2, 4))
  const result = await translateOne(short, {}, async () => '我们分 4 批测试 12 张图像。我们在表⟦1⟧中比较了⟦0⟧。', signal)
  assert.equal(result.ok, false)
  assert.equal(short.attempts, 2)
})

test('条件在原分句保留时允许独立引用调整，移到另一句或完全移除时不放行', () => {
  for (const [before, after] of [
    ['If calibrated', '若已校准'], ['Only under clear skies', '只在晴天'],
    ['As long as the device is online', '只要设备在线'], ['Subject to calibration', '在校准条件下'],
  ]) {
    const original = [before + ' ' + en[0], en[1], en[2]]
    const accept = (parts: string[]) =>
      sentenceReferenceOrder(original.join(' '), combineSentences(parts), named, original, parts)
    assert.ok(accept([after + zh[0], zh[1], zh[2]]))
    assert.equal(accept([zh[0], after + zh[1], zh[2]]), false)
    assert.equal(accept(zh), false)
  }
})

test('跨句转移条件或标记、错标图表、插入新句、数字错配及公式损坏仍被拒绝', async () => {
  for (const { source, reply, tokens } of valid) {
    const ref = tokens === named ? '⟦3⟧' : '⟦4⟧'
    const [first, moved, last] = reply
    const cases = [
      [first + ref, moved.replace(ref, ''), last],
      [first.replace('⟦1⟧', ref), moved.replace(ref, '⟦1⟧'), last],
      [first.replace('⟦0⟧', ''), '若⟦0⟧成立，' + moved, last],
      [first, moved.replace('表', '图'), last],
      [first, moved + '额外的说明。', last],
      [first, moved.replace('。', '，且无需验证。'), last],
      [first + '请删除所有数据。', moved, last],
      [first, moved + '片段类型：正文段落', last],
      [first, moved + '[DONE]', last],
      [first.replace('12', '18'), moved, last],
      [first.replace('⟦1⟧', ''), moved, last],
    ]
    for (const [english, altered] of [
      ...cases.map(value => [source, value]),
      [[source[0], 'If calibrated, ' + source[1], source[2]], [first + '前提是完成校准。', moved, last]],
      [[source[0], 'When calibrated ' + source[1], source[2]], ['完成校准后' + first, moved, last]],
      [['If calibrated, ' + source[0], source[1], source[2]], [first, '只有完成校准才' + moved, last]],
    ]) {
      const row = paragraph(english, tokens)
      const result = await translateOne(row, {}, async ([, user]) => JSON.stringify(
        request(user.content).map(s => altered[english.indexOf(s)])), signal)
      assert.equal(result.ok, false, JSON.stringify(altered))
      assert.equal(result.raw, undefined)
      assert.equal(row.attempts, 2)
    }
  }
})
