import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareSegments } from '../src/lib/latex/segments'
import { translateOne } from '../src/lib/translate'
import { jsonExampleProblem } from '../src/lib/translation-json'
import { needsTranslation } from '../src/lib/translation-selection'

function scan(text: string) {
  const source = '\\documentclass{article}\n\\begin{document}\n' + text + '\n\\end{document}'
  const rows = prepareSegments(new Map([['main.tex', source]]), [], { id: 'test' }, 'main.tex').get('main.tex')!
  assert.equal(rows.length, 1)
  assert.ok(needsTranslation(rows[0]))
  return rows[0]
}

test('保留完整数组和带 LaTeX 转义的 JSON 示例，丢项、丢键或丢括号时重试，第二轮不再拆掉原有封装', async () => {
  const array = '["Please open the door","Close the window"]'
  for (const [source, bad, good] of [
    [array, '请开门。', '["请打开门","关窗"]'],
    ['JSON: ' + array, 'JSON: ["请打开门"]', 'JSON: ["请打开门","关窗"]'],
    ['\\texttt{' + array + '}', '⟦0⟧["请开门"]⟦1⟧', '⟦0⟧["请开门","关窗"]⟦1⟧'],
    [String.raw`Input: \{"instruction": "Please open the door now"\}`,
      '输入：⟦0⟧"命令":"请开门"⟦1⟧', '输入：⟦0⟧"instruction":"请开门"⟦1⟧'],
    [String.raw`An example is \texttt{\{"translation":"Please open the door now"\}}.`,
      '示例为⟦0⟧⟦1⟧请开门⟦2⟧⟦3⟧。', '示例为⟦0⟧⟦1⟧"translation":"请开门"⟦2⟧⟦3⟧。'],
  ]) {
    const row = scan(source)
    const result = await translateOne(row, {}, async () => row.attempts === 1 ? bad : good, new AbortController().signal)
    assert.equal(row.attempts, 2)
    assert.equal(result.raw, good, result.reason)
    if (source.includes('\\{')) assert.match(result.text!, /\\\{"\w+":"请开门"\\\}/)
  }
})

test('键顺序和文字可改写，嵌套结构、重复字段、数值和非文本值类型不可改动', () => {
  const source = 'Output: {"text":"Hello: \\"reader\\"","events":[{"state":true,"id":7}],"cost":2,"next":null}'
  const valid = '输出：{"next":null,"events":[{"id":7,"state":true}],"cost":2,"text":"你好，读者！"}'
  assert.equal(jsonExampleProblem(source, valid, []), null)
  for (const invalid of [
    valid.replace('"state"', '"flag"'), valid.replace('"id":7', '"id":"7"'),
    valid.replace('true', 'false'), valid.replace('null', '"null"'), valid.replace('你好，读者！', ''),
    valid.replace('"id":7', '"id":2').replace('"cost":2', '"cost":7'),
    valid.replace('"id":7', '"id":6,"id":7'), valid.replace('[{"id":7,"state":true}]', '[]'),
    valid.slice(0, -1), valid + '。附言',
  ]) assert.match(jsonExampleProblem(source, invalid, [])!, /JSON/)
})

test('超出浮点精度的整数、长小数与极大指数不能换键，也不能退化为 null', async () => {
  for (const [a, b] of [
    ['9007199254740992', '9007199254740993'], ['1.00000000000000001', '1.00000000000000002'],
    ['1e401', '1e402'], ['1e409', 'null'], ['-0', '0'],
  ]) {
    const source = '{"a":' + a + ',"b":' + b + ',"text":"Hello"}'
    const right = '{"text":"你好","b":' + b + ',"a":' + a + '}'
    const wrong = '{"text":"你好","b":' + a + ',"a":' + b + '}'
    assert.equal(jsonExampleProblem(source, right, []), null)
    assert.match(jsonExampleProblem(source, wrong, [])!, /JSON/)
  }
  const row = scan(String.raw`Input: \{"a":9007199254740992,"b":9007199254740993,"text":"Please open the door now"\}`)
  const right = '输入：⟦0⟧"a":9007199254740992,"b":9007199254740993,"text":"请开门"⟦1⟧'
  const wrong = '输入：⟦0⟧"a":9007199254740993,"b":9007199254740992,"text":"请开门"⟦1⟧'
  const result = await translateOne(row, {}, async () => row.attempts === 1 ? wrong : right, new AbortController().signal)
  assert.equal(result.raw, right, result.reason)
  assert.equal(row.attempts, 2)
})

test('内联引号、普通自然语言列表和非 JSON 片段无需套用模板，深层或超大输入有界', () => {
  for (const text of [
    'The possible answers are ["yes","no"].', 'We define the term "input" in this paper.',
    'The code contains {"missing": true} as an example.', 'Input: "Yes, please."',
    '["The last word is incomplete"', '[“English words”, “Chinese words”]',
    '['.repeat(13) + '"word"' + ']'.repeat(13), JSON.stringify(Array(600).fill('word')),
    '{"input":"' + 'x'.repeat(17_000) + '"}',
  ]) assert.equal(jsonExampleProblem(text, '普通中文说明。', []), null)
  assert.match(jsonExampleProblem('["One","Two"]', '['.repeat(17_000), [])!, /JSON/)
})
