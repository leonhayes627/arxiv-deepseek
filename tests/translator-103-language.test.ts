import assert from 'node:assert/strict'
import test from 'node:test'
import { translateOne, type PaperContext } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

const signal = new AbortController().signal
async function run(payload: string, replies: string[], ctx: PaperContext = {}, kind: Segment['kind'] = 'para') {
  const tokens = [...payload.matchAll(/⟦(\d+)⟧/g)].map((_, i) => ({
    kind: 'math' as const, raw: '$x_' + i + '$', display: '',
  }))
  const row: Segment = { id: 0, file: 'local.tex', line: 1, kind, payload, tokens,
    start: 0, end: payload.length, attempts: 0, status: 'pending' }
  let calls = 0
  const result = await translateOne(row, ctx, async () => {
    assert.ok(calls < 2)
    return replies[calls++] ?? replies[0]
  }, signal)
  return { result, calls }
}

test('混段首尾的整句英文即使只改了标点也会触发已有的第二轮', async () => {
  for (const [en, mixed, corrected] of [
    ['We report average trends. The model failed.', '我们报告平均趋势。The model failed。', '我们报告平均趋势。模型失败。'],
    ['The model failed. They used another actuator.', 'The model failed.他们换了执行器。', '模型失败。他们换了执行器。'],
    ['A noise source remains. These changes lead to poor data.', '仍有噪声源。These changes lead to poor data.', '仍有噪声源。这些变化导致数据不佳。'],
    ['We report a summary. See appendix for examples.', '我们给出摘要。See appendix for examples！', '我们给出摘要。示例见附录。'],
  ]) {
    const { result, calls } = await run(en, [mixed, corrected])
    assert.equal(result.raw, corrected, result.reason)
    assert.equal(calls, 2)
  }
  const rejected = await run('We report average trends. The model failed.', ['我们报告平均趋势。The model failed.'])
  assert.equal(rejected.calls, 2)
  assert.equal(rejected.result.ok, false)
  assert.equal(rejected.result.raw, undefined)
})

test('保留文章引语、标题、代码简写、切词和数学例句', async () => {
  for (const [en, zh] of [
    ['We report average trends. The model failed.', '我们报告平均趋势。原句为“The model failed.”'],
    ['The model failed. We disagree.', '「The model failed.」我们不同意。'],
    ['We cite the title. Attention is all you need.', '我们引用论文标题。Attention is all you need。'],
    ['We compare methods. State of the Art.', '我们比较方法。State of the Art。'],
    ['We present an example. Let x be a vector.', '我们展示一个示例。Let x be a vector。'],
    ['We use ⟦0⟧. Let ⟦1⟧ be the result.', '我们使用⟦0⟧。令⟦1⟧为结果。'],
    ['We test the token. The model failed.', '我们测试了词元。a.The model failed.b'],
    ['We test the command. Run --max-steps.', '我们测试了命令。Run --max-steps。'],
    ['输入英文原句。 The model failed.', '输入英文原句。The model failed.'],
    ['Bot: Please try. They are having fun!', '机器人说：请试试。They are having fun!'],
  ]) {
    const { calls, result } = await run(en, [zh])
    assert.equal(calls, 1, en)
    assert.equal(result.raw, zh, result.reason)
  }
  const caption = await run('The first layer. Vision for All.', ['首层。Vision for All。'], {}, 'caption')
  assert.ok(caption.result.ok && caption.calls === 1)
})

test('英文原话沿用引号和改成中文引号均可，模型自行给未译正文加引号不能免检', async () => {
  const example = 'We can retrieve this box from that shelf in two steps.'
  const prompt = 'The guide prints the following English prompt. '
  for (const [left, right] of [['"', '"'], ['“', '”'], ['‘', '’']]) {
    const quoted = left + example + right
    const expected = '该手册列出如下英文提示。' + quoted
    const accepted = await run(prompt + quoted, [expected])
    assert.equal(accepted.result.raw, expected)
    assert.equal(accepted.calls, 1)
    const rejected = await run(prompt + example, [expected])
    assert.equal(rejected.result.ok, false)
    assert.equal(rejected.calls, 2)
  }
})

test('日语整段回包不能仅凭汉字通过，双语材料、研究对象和引文不受影响', async () => {
  for (const [en, jp, zh] of [
    ['The model failed.', 'モデルは失敗しました。', '模型失败了。'],
    ['We found no difference.', '違いが見られませんでした。', '我们未发现差异。'],
    ['The algorithm converged.', 'アルゴリズムは収束しました。', '算法收敛了。'],
  ]) {
    const { calls, result } = await run(en, [jp, zh])
    assert.equal(calls, 2)
    assert.equal(result.raw, zh, result.reason)
  }
  for (const [en, zh] of [
    ['We display Japanese text.', '我们展示日语「こんにちは」。'],
    ['The algorithm failed.', '算法失败。モデルは失敗しました。'],
    ['The sentence is quoted.', '原句是“モデルは失敗しました。”'],
    ['We transcribe the prompt.', 'モデルは失敗しました。'],
  ]) {
    const { calls, result } = await run(en, [zh])
    assert.equal(calls, 1)
    assert.equal(result.raw, zh)
  }
  const language = await run('The result is shown.', ['モデルは失敗しました。'], { title: 'Japanese utterance classification' })
  assert.ok(language.result.ok && language.calls === 1)
})
