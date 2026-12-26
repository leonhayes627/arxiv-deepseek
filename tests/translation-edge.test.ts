import assert from 'node:assert/strict'
import { test } from 'node:test'
import timers from 'node:timers/promises'
import { deepSeekCompletion, testDeepSeek, TranslationError } from '../src/lib/deepseek'
import { termMatcher } from '../src/lib/glossary'
import { translateOne, translateSegments } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

const key = 'offline-edge-fixture'
const model = 'deepseek-flash'
const signal = new AbortController().signal
const text = 'The VLA dramatically improves performance during contact-rich manipulation.'
const glossary = 'VLA = 视觉语言动作模型\nOpenRUA = OpenRUA'
const answer = '视觉语言动作模型显著提升了接触密集型操作的表现。'
const choices = [{ message: { content: answer }, finish_reason: 'stop' }]

function segment(payload = text): Segment {
  return { id: 0, kind: 'para', file: 'main.tex', line: 1, start: 0, end: payload.length,
    payload, origLatex: payload, tokens: [], attempts: 0, status: 'pending' }
}

test('已提交的翻译遇到网关异常或同时收到用量和错误时不自动重发，不写入可疑结果', async t => {
  const error = { code: 'server_error', message: key }
  const replies = [
    new Response(null, { status: 502 }), new Response(null, { status: 504 }),
    Response.json({ error: { code: '504' } }),
    Response.json({ error, choices, usage: { prompt_tokens: 8, completion_tokens: 4 } }),
    Response.json({ error, choices }),
    Response.json({ error, usage: { total_tokens: '12' } }),
    Response.json({ error: { code: 'rate_limit_exceeded' }, usage: { completion_tokens: 3 } }),
  ]
  let calls = 0, usage = 0
  t.mock.method(globalThis, 'fetch', async () => replies[calls++])
  const complete = deepSeekCompletion(key, model, () => usage++)
  for (let i = 0; i < replies.length; i++) {
    const row = segment()
    await assert.rejects(translateSegments([row], { context: {}, complete }), e =>
      e instanceof TranslationError && e.code === 'REQUEST_UNCERTAIN' && !e.retryable &&
      !e.message.includes(key) && /核对用量/.test(e.message))
    assert.equal(calls, i + 1)
    assert.equal(row.status, 'pending')
    assert.equal(row.zhPayload, undefined)
  }
  assert.equal(usage, 0)
})

test('无生成结果和用量的明确限流及服务繁忙仍能重试，模型查询不提示翻译计费', async t => {
  const replies = [
    Response.json({ error: { type: 'rate_limit_error' }, choices: [], usage: { total_tokens: 0 } }),
    Response.json({ error: { code: 'service_unavailable' } }),
    Response.json({ choices }),
    new Response(null, { status: 504 }),
  ]
  let calls = 0
  t.mock.method(timers, 'setTimeout', async () => {})
  t.mock.method(globalThis, 'fetch', async () => replies[calls++])
  assert.equal(await deepSeekCompletion(key, model)([{ role: 'user', content: text }], signal), answer)
  await assert.rejects(testDeepSeek(key, model, signal), e =>
    e instanceof TranslationError && e.code === 'DEEPSEEK_504' && !e.message.includes('计费'))
  assert.equal(calls, 4)
})

test('同段中独立出现的短术语需要保留，长词内部的多次命中不单列', () => {
  const long = 'root mean squared error', short = 'mean squared error'
  const both = 'root mean squared error = 均方根误差；mean squared error = 均方误差'
  for (const match of [termMatcher(), termMatcher(both.replace('；', '\n'))]) {
    assert.equal(match(long + ' and ' + long + 's.'), both.split('；')[0])
    assert.equal(match(short + 's or ' + long), both)
    assert.equal(match(long + ' vs. ' + short + ' or ' + short), both)
    assert.equal(match('unrelated text'), '')
  }
  const match = termMatcher('point cloud = 点集\ncloud = 云')
  assert.equal(match('point-clouds and clouds'), 'point cloud = 点集；cloud = 云')
  assert.equal(match('point clouds'), 'point cloud = 点集')
  assert.equal(termMatcher('learning = 学习')('reinforcement learning'), 'learning = 学习；reinforcement learning = 强化学习')
})

test('术语、指令或译文前缀的回显均不当作完成，仍限两次并只发送已命中条目', async () => {
  for (const reply of ['VLA = 视觉语言动作模型', '术语表：VLA＝视觉语言动作模型。', '完整译文如下：' + text,
    '本段术语（按对应译名处理，保留完整型号和编号）：VLA = 视觉语言动作模型。', '片段类型：正文段落']) {
    const row = segment()
    await translateSegments([row], { context: { glossary }, complete: async messages => {
      assert.match(messages[1].content, /VLA = 视觉语言动作模型/)
      assert.doesNotMatch(messages[1].content, /OpenRUA/)
      if (row.attempts === 2) assert.match(messages[1].content, /上次问题：.*不要回显/)
      return reply
    } })
    assert.equal(row.status, 'fallback', reply)
    assert.equal(row.zhPayload, undefined)
    assert.equal(row.attempts, 2)
  }
})

test('统计均值、普通冒号及多词条回显不误判为缩写定义', async () => {
  for (const [source, reply] of [
    ['The VLA calculates the mean of the predicted feature distances.', 'VLA = 视觉语言动作模型.'],
    ['The result is clear: the VLA tracks the camera well.', '“VLA = 视觉语言动作模型”'],
    ['This means the VLA performs well under occlusion.', 'VLA = 视觉语言动作模型'],
    ['The VLA and OpenRUA were trained together.', 'VLA = 视觉语言动作模型；OpenRUA = OpenRUA'],
  ]) {
    const result = await translateOne(segment(source), { glossary }, async () => reply, signal)
    assert.equal(result.ok, false, source)
  }
})

test('短标记说明不得冒充正文，原文本身为定义时保留等号', async () => {
  for (const source of ['The method works ⟦0⟧.', '⟦0⟧ = Previous method']) {
    const row = segment(source)
    row.tokens = [{ kind: 'cmd', raw: '\\name{}', display: '旧方法' }]
    row.origLatex = source.replace('⟦0⟧', row.tokens[0].raw)
    const result = await translateOne(row, {}, async messages => {
      assert.match(messages[1].content, /⟦0⟧ = 旧方法/)
      return '⟦0⟧ = 旧方法'
    }, signal)
    assert.equal(result.ok, source.startsWith('⟦0⟧'))
  }
})

test('允许真实术语定义和包含术语的正文，回显后可用原有一次重试修正', async () => {
  for (const payload of ['VLA = vision-language-action model', 'VLA stands for vision-language-action model.',
    'VLA is short for vision-language-action model.']) {
    const row = segment(payload)
    assert.equal((await translateOne(row, { glossary }, async () => 'VLA = 视觉语言动作模型', signal)).ok, true)
    assert.equal(row.attempts, 1)
  }
  const rules = segment('Strictly follow the rules below:')
  assert.equal((await translateOne(rules, {}, async () => '严格遵守以下规则：', signal)).ok, true)
  assert.equal(rules.attempts, 1)
  const row = segment()
  const result = await translateOne(row, { glossary }, async () =>
    row.attempts === 1 ? 'VLA = 视觉语言动作模型' : answer, signal)
  assert.equal(result.raw, answer)
  assert.equal(row.attempts, 2)
})

test('长段分句重试中单句回显术语不能被其余正常句子掩盖', async () => {
  const tail = 'We evaluate the system under the same conditions in a wide range of indoor environments and record failures.'
  const row = segment([text, tail, tail, tail].join(' '))
  const result = await translateOne(row, { glossary }, async () =>
    row.attempts === 1 ? '' : JSON.stringify(['VLA = 视觉语言动作模型',
      ...Array(3).fill('我们在各种室内环境中以相同条件评估系统，并记录失败案例。')]), signal)
  assert.equal(result.ok, false)
  assert.match(result.reason!, /第 1 句.*术语/)
  assert.equal(row.attempts, 2)
})
