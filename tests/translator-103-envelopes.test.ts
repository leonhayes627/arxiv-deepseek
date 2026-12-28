import assert from 'node:assert/strict'
import test from 'node:test'
import { translateOne } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

const signal = new AbortController().signal
function segment(payload: string): Segment {
  const tokens = [...payload.matchAll(/⟦\d+⟧/g)].map(() => ({ kind: 'math' as const, raw: '$x$', display: '' }))
  return { id: 0, file: 'local.tex', line: 1, kind: 'para', payload, tokens,
    status: 'pending', attempts: 0, start: 0, end: payload.length }
}

test('单一完整的 translation 字段可直接还原，内容仍需通过数值、标记与反义校验', async () => {
  const source = 'We collect 17 samples at ⟦0⟧.'
  const valid = '我们在⟦0⟧处收集了17个样本。'
  for (const wrapper of [
    (s: string) => "{'translation': '" + s + "'}",
    (s: string) => '{“translation”：“' + s + '”}',
    (s: string) => '{‘translation’:‘' + s + '’}',
    (s: string) => 'JSON: ' + JSON.stringify({ translation: s }),
    (s: string) => '\x60\x60\x60 json\n' + JSON.stringify([s]) + '\n\x60\x60\x60',
  ]) {
    const row = segment(source)
    const result = await translateOne(row, {}, async () => wrapper(valid), signal)
    assert.equal(result.raw, valid)
    assert.equal(row.attempts, 1)
    for (const wrong of [valid.replace('17', '71'), valid.replace('⟦0⟧', '')]) {
      const invalid = segment(source)
      assert.equal((await translateOne(invalid, {}, async () => wrapper(wrong), signal)).ok, false)
      assert.equal(invalid.attempts, 2)
    }
    const inverted = segment('The model failed.')
    const fixed = await translateOne(inverted, {}, async () => inverted.attempts === 1 ? wrapper('模型成功。') : '模型失败。', signal)
    assert.equal(fixed.raw, '模型失败。')
    assert.equal(inverted.attempts, 2)
  }
})

test('拒绝多个候选、截断对象、附带角色或思考过程的回包，不能通过加引号回避反义校验', async () => {
  for (const reply of [
    '{“translation”:“模型失败。”,“note”:“附言”}', "{'translation':'模型失败。','translation':'模型成功。'}",
    "{'translation': '模型失败。'", '[“模型失败。”,“模型成功。”]', "['模型失败。','模型成功。']",
    'JSON: {"translation":"模型失败。","note":"说明"}', 'Here is the translated text: {"translation":"模型失败。"}',
    '<think>我需要先确认要求。</think>模型失败。', '<think>我需要先阅读原文。', '<|Assistant|>模型失败。',
    '<｜Assistant｜>模型失败。', 'assistant: 模型失败。', 'Translation: 模型失败。', '<translation>模型失败。</translation>',
    '模型失败。</think>', '模型失败。<analysis>我需要确认内容。</analysis>', '模型<|assistant|>失败。',
    '模型失败。<｜im_end｜>', '模型失败。[DONE]', '模型失败。<|endoftext|>',
    '"模型成功。"', '“模型成功。”', '「模型成功。」',
  ]) {
    const row = segment('The model failed.')
    const rejected = await translateOne(row, {}, async () => reply, signal)
    assert.equal(rejected.ok, false, reply)
    assert.equal(row.attempts, 2)
    assert.equal(rejected.raw, undefined)
  }
})

test('论文原有角色、标签和数据格式照原样保留', async () => {
  for (const [source, reply] of [
    ['Assistant: I opened the door.', 'Assistant: 我打开了门。'],
    ['User: Please close the door.', '用户：请关门。'],
    ['<|Assistant|> It works.', '<|Assistant|> 它有效。'],
    ['<think>Check the input.</think><answer>Yes.</answer>', '<think>检查输入。</think><answer>是。</answer>'],
    ['A response marked with <think> shows an explanation.', '<think> 标记的回应给出了解释。'],
    ['The <|assistant|> token identifies the model.', '用于标明模型身份的标记为 <|assistant|>。'],
    ['The [DONE] event terminates the stream.', '结束流的事件为 [DONE]'],
    ['The symbol [\uFFFD] indicates a substitution.', '符号[\uFFFD]表示替代。'],
    ['We retain the word x\u200by.', '保留单词x\u200by。'],
    ['We show the example [\u0000] inline.', '我们在行内展示示例[\u0000]。'],
    ['An example emoji is 🪐.', '表情符号示例为🪐。'],
    ['JSON: {"translation":"Yes"}', 'JSON: {"translation":"是"}'],
    ['{"translation":"Yes"}', '{"translation":"是"}'],
    ["{'translation':'Yes'}", "{'translation':'是'}"],
    ['[“blue”,“red”]', '[“蓝色”,“红色”]'],
    ['Translation: camera settings.', 'Translation: 相机设置。'],
  ]) {
    const row = segment(source)
    const accepted = await translateOne(row, {}, async () => reply, signal)
    assert.equal(accepted.raw, reply, accepted.reason)
    assert.equal(row.attempts, 1)
  }
})

test('标记内的水平空格可规整，去掉意外零宽字符后仍严格核对数字和原公式', async () => {
  for (const space of ['\u200b', '\ufeff', '\u2009', '\u3000', '\u00a0']) {
    const row = segment('We waited for 17 ms at ⟦0⟧.')
    row.tokens[0].raw = '$⟦a⟧$'
    const reply = '我们在⟦' + space + '０' + space + '⟧处等待1\u200b7毫秒。'
    const result = await translateOne(row, {}, async () => reply, signal)
    assert.equal(result.raw, '我们在⟦0⟧处等待17毫秒。')
    assert.equal(result.text, '我们在$⟦a⟧$处等待17毫秒。')
    assert.equal(row.attempts, 1)
  }
  for (const [en, value] of [
    ['The two settings are 1 and 7.', '两个设置为1\u200b7。'],
    ['The two settings are 1 and 7.', '两个设置为1\ufeff7。'],
    ['The model failed.', '模型失\ufffd。'],
    ['The model failed.', '模型\u0000败。'],
    ['The model failed.', '模型\ud800失败。'],
  ]) {
    const row = segment(en)
    const result = await translateOne(row, {}, async () => value, signal)
    assert.equal(result.ok, false)
    assert.equal(row.attempts, 2)
    assert.equal(result.raw, undefined)
  }
})

const sentences = [
  'The calibration run involved 6 instruments and 12 technicians who independently measured the optical signal before processing any observations.',
  'The results describe how the neural network identifies objects in severely degraded underwater photographs.',
  'During the comparison we recorded 20 samples over 30 intervals and asked 40 workers to reproduce each measurement using 50 devices.',
]
const translations = [
  '校准过程使用了⟦0⟧台仪器，⟦1⟧名技术人员在处理观测数据前独立测量光学信号。',
  '结果说明了神经网络如何在严重退化的水下照片中识别物体。',
  '我们在⟦3⟧个时间段内记录了⟦2⟧份样本，并请⟦4⟧名工作人员使用⟦5⟧台设备复现每项测量。',
]

test('分句混入协议、乱码或残缺占位符时保留其他已通过项，只重试冲突句', async () => {
  const [first, correct, last] = translations
  const inner = '\x60\x60\x60json\n' + JSON.stringify([correct]) + '\n\x60\x60\x60'
  for (const damaged of ['Assistant: ' + correct, inner, correct + '<|im_end|>', correct + '[DONE]',
    ...['[DONE]', '⟦', '⟧', '⟦?⟧', '\u0000', '\udfff', '\ufffd'].map(s => correct.replace('结果', '结' + s))]) {
    const row = segment(sentences.join(' '))
    const result = await translateOne(row, {}, async ([, user]) => {
      if (row.attempts === 1) return JSON.stringify([first, damaged, last])
      assert.deepEqual(JSON.parse(user.content.split('按顺序翻译以下数组：')[1]), [sentences[1]])
      return correct
    }, signal)
    assert.equal(row.attempts, 2)
    assert.ok(result.raw?.includes(correct), result.reason)
    assert.ok(!result.raw?.includes(damaged))
  }
})

test('分句支持单个 JSON 标签或成对围栏，附加内容、嵌套代码和残缺围栏不可忽略', async () => {
  const array = JSON.stringify(translations)
  const object = JSON.stringify({ translations })
  const fence = '\x60\x60\x60'
  for (const reply of ['JSON: ' + array, 'JSON：' + object, fence + ' json\n' + array + '\n' + fence,
    '  ' + fence + '   JSON\r\n' + object + '\r\n' + fence + '  ']) {
    const row = segment(sentences.join(' '))
    const accepted = await translateOne(row, {}, async () => reply, signal)
    assert.ok(accepted.raw?.includes(translations[1]), accepted.reason)
    assert.equal(row.attempts, 1)
  }
  for (const reply of [
    'Here are the translations: ' + array, 'JSON: ' + array + ' 附加说明', 'JSON: ' + JSON.stringify({ translations, note: '说明' }),
    'JSON：{"translations":[],"translations":' + array + '}', 'JSON: JSON: ' + array,
    fence + 'json\n' + array, array + '\n' + fence, fence + ' json\n' + fence + 'json\n' + array + '\n' + fence + '\n' + fence,
  ]) {
    const row = segment(sentences.join(' '))
    const rejected = await translateOne(row, {}, async () => reply, signal)
    assert.equal(rejected.ok, false)
    assert.equal(row.attempts, 2)
  }
})
