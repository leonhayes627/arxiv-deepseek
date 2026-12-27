import test from 'node:test'
import assert from 'node:assert/strict'
import { translateOne, translateSegments } from '../src/lib/translate'
import { codeLabel, strayCodeText } from '../src/lib/latex/identifiers'
import { assembleWithMap } from '../src/lib/latex/assemble'
import { prepareSegments } from '../src/lib/latex/segments'
import { localizePanelLabels, localizeTableHeaders, translateTableLabel } from '../src/lib/latex/table-label'
import { visibleSource } from '../src/lib/latex/lex'
import type { Segment } from '../src/lib/types'

function part(text: string, raw: string[] = [], kind: Segment['kind'] = 'para'): Segment {
  const tokens: Segment['tokens'] = raw.map(raw => ({ raw, display: '', kind: 'cmd' }))
  const origLatex = text.replace(/⟦(\d+)⟧/g, (_, i) => raw[i])
  return { id: 0, line: 1, start: 0, end: origLatex.length, file: 'paper.tex',
    payload: text, origLatex, tokens, kind, status: 'pending', attempts: 0 }
}
const signal = new AbortController().signal
const source = [
  'We collected 240 measurements in 12 separate trials, using the same instruments for the comparison with the previous study.',
  'The second group included 35 samples and 45 controls, and we kept the observation time constant in every recording.',
  'We performed 17 independent runs with 80 participants in the final evaluation, excluding incomplete records from the comparison.',
]
const target = [
  '我们在⟦1⟧次不同的试验中采集了⟦0⟧个测量值，采用相同仪器与先前研究比较。',
  '第二组包含⟦2⟧个样本和⟦3⟧个对照，每次记录所用的观察时间相同。',
  '在最终评估中，我们对⟦5⟧名参与者进行了⟦4⟧次独立试验，比较时排除了不完整记录。',
]
const input = (text: string): string[] => JSON.parse(text.split('按顺序翻译以下数组：')[1])

test('分句回复兼容单一字段及单句直译，额外字段、标号漂移或代码块不得混入译文', async () => {
  for (const [response, ok] of [
    [target[1], true], [JSON.stringify(target[1]), true],
    [JSON.stringify({ translation: target[1] }), true],
    [JSON.stringify({ translations: [target[1]], note: '额外文字' }), false],
    [JSON.stringify({ translation: target[1].replace('⟦2⟧', '⟦0⟧') }), false],
    ['["' + target[1], false], ['\x60\x60\x60ts\n' + target[1] + '\n\x60\x60\x60', false],
  ] as const) {
    const row = part(source.join(' '))
    const result = await translateOne(row, {}, async ([, user]) => {
      if (row.attempts === 1) return JSON.stringify({ translations: [target[0], null, target[2]] })
      assert.equal(input(user.content).length, 1)
      return response
    }, signal)
    assert.equal(result.ok, ok, response)
    assert.equal(row.attempts, 2)
  }
})

test('未收到原文或拒绝处理的提示不能冒充中文译文，论文中引用的拒答示例仍可翻译', async () => {
  const row = part('We evaluated all agents.')
  const result = await translateOne(row, {}, async () => row.attempts === 1
    ? '请提供需要翻译的原文。' : '抱歉，我无法为您翻译这段内容。', signal)
  assert.equal(result.ok, false)
  const quote = part('Sorry, I cannot assist with this request.')
  assert.equal((await translateOne(quote, {}, async () => '抱歉，我无法处理这一请求。', signal)).ok, true)
})

test('数据密集段第一次即分句，漏译、错数、污染仅重试受影响的一句，整段复核后写入', async () => {
  for (const incorrect of ['', null, '实验记录。', '校对说明', target[1].replace('⟦2⟧', '⟦0⟧'),
    target[1].replace('⟦3⟧', '⟦2⟧'), target[1] + '\n附加说明', target[1] + '21']) {
    const row = part(source.join(' '))
    const sent: string[][] = []
    await translateSegments([row], { context: {}, complete: async ([system, user]) => {
      const chunks = input(user.content)
      sent.push(chunks)
      if (sent.length === 1) {
        assert.equal(chunks.length, 3)
        assert.match(chunks[1], /included ⟦2⟧ samples and ⟦3⟧ controls/)
        return JSON.stringify([target[0], incorrect, target[2]])
      }
      assert.equal(row.zhPayload, undefined)
      assert.equal(row.status, 'pending')
      assert.deepEqual(chunks, [sent[0][1]])
      assert.match(system.content, /含 1 项/)
      assert.doesNotMatch(user.content, /⟦0⟧ = |⟦4⟧ = |collected|participants/)
      return JSON.stringify([target[1]])
    } })
    assert.equal(sent.length, 2)
    assert.equal(row.status, 'done', row.error)
    assert.equal(row.zhPayload, target.join('').replace(/⟦(\d+)⟧/g, (_, i) => ['240','12','35','45','17','80'][i]))
  }
})

test('一次合格只发一次，错误长度禁止猜位置，第二次缺项整段保留原文', async () => {
  const row = part(source.join(' '))
  const result = await translateOne(row, {}, async () => JSON.stringify(target), signal)
  assert.equal(result.ok, true, result.reason)
  assert.equal(row.attempts, 1)
  for (const invalid of [JSON.stringify(target.slice(1)), '', '{}', '[', '"翻译"']) {
    const item = part(source.join(' '))
    await translateSegments([item], { context: {}, complete: async ([, user]) => {
      assert.equal(input(user.content).length, 3)
      return item.attempts === 1 ? invalid : JSON.stringify([target[0], target[1], null])
    } })
    assert.equal(item.status, 'fallback')
    assert.equal(item.attempts, 2)
    assert.equal(item.zhPayload, undefined)
    assert.equal(item.zhLatex, item.origLatex)
    assert.match(item.error!, /第 3 句/)
  }
})

test('长段翻译中保留整句英文、或只抄型号，不会被其他中文句子掩盖', async () => {
  for (const text of ['Failed to run Atlas-9.', 'We could not finish this step because the initial measurements were inaccurate.']) {
    const row = part(text + ' ' + source.join(' '))
    const result = await translateOne(row, {}, async ([, user]) => {
      const chunks = input(user.content)
      const code = chunks[0].includes('Atlas') || text.includes('Atlas') ? '⟦0⟧' : chunks[0]
      const rest = target.map(s => s.replace(/⟦(\d+)⟧/g, (_, i) => '⟦' + (+i + Number(text.includes('Atlas'))) + '⟧'))
      if (row.attempts === 1) return JSON.stringify([code, ...rest])
      assert.equal(chunks.length, 1)
      return JSON.stringify([text.includes('Atlas') ? '无法运行⟦0⟧。' : '由于初始测量不准确，我们未能完成这一步。'])
    }, signal)
    assert.equal(result.ok, true, result.reason)
    assert.equal(row.attempts, 2)
  }
})

test('新稿主动翻译简短操作说明，保留软件名、代码名和机器型号', async () => {
  const rows = ['Make breakfast', 'Fold a shirt', 'Pour water', 'Train model', 'Push Button',
    'Vision Transformer', 'Llama-3', 'draw_square'].map(s => part(s, [], 'cell'))
  const sent: string[] = []
  await translateSegments(rows, { context: {}, complete: async ([, user]) => {
    sent.push(user.content.split('待译片段：\n')[1])
    return '执行任务'
  } })
  assert.deepEqual(sent.sort(), ['Make breakfast', 'Fold a shirt', 'Pour water', 'Train model'].sort())
  assert.ok(rows.every(row => row.status === 'done'))
})

test('独立代码名自动保留，旧误译只清理孤立助词，校对和多余内容都不被删除', () => {
  const row = part('⟦0⟧pick⟦1⟧tool⟦2⟧', ['\\texttt{', '\\_', '}'], 'cell')
  row.zhPayload = '把' + row.payload
  assert.equal(codeLabel(row.origLatex!), true)
  assert.equal(strayCodeText(row), true)
  assert.equal(strayCodeText({ ...row, reviewed: true }), false)
  assert.equal(strayCodeText({ ...row, zhPayload: row.payload + '（拿起工具）' }), false)
  assert.equal(strayCodeText({ ...row, zhPayload: '调用 ' + row.payload }), false)
  assert.equal(strayCodeText({ ...row, zhPayload: '把' + row.payload + row.payload }), false)
  const before = '\\begin{tabular}{lc}\n'
  const original = row.origLatex!
  const zhLatex = original + '（拿起工具）'
  const cell = { ...row, status: 'done' as const, reviewed: true, start: before.length,
    end: before.length + original.length, zhLatex }
  const render = (s: Segment) => assembleWithMap(before + original + ' & 5 \\\\ \\end{tabular}', [s]).text
  assert.ok(render(cell).includes('\\shortstack[l]{\\strut ' + original + '\\\\[-.25ex]（拿起工具）}'))
  assert.ok(!render({ ...cell, reviewed: false }).includes('shortstack'))
  assert.ok(!render({ ...cell, kind: 'para' }).includes('shortstack'))
  assert.ok(!render({ ...cell, zhLatex: zhLatex + '，然后放下' }).includes('shortstack'))
})

test('表头术语限制在对应表中，分组标题和受扰组件保留 LaTeX 结构', () => {
  const table = '\\begin{tabular}{lrr}\n\\toprule\n & \\multicolumn{2}{c}{Leaderboard} \\\\\n' +
    'Method & No skills & Skills \\\\\n\\midrule\nBase & 1 & 2 \\\\\nStatic & 2 & 3 \\\\\n' +
    '\\quad Observation & 3 & 4 \\\\\nDynamic & 4 & 5 \\\\\n\\bottomrule\\end{tabular}'
  const local = localizeTableHeaders(table, visibleSource(table))
  assert.equal(local, table.replace('Leaderboard', '排行榜').replace('Method', '方法'))
  const rows = prepareSegments(new Map([['t.tex', table]]), [], { id: 'test' }, 't.tex').get('t.tex')!
  const byText = new Map(rows.map(r => [r.payload, r.zhPayload]))
  assert.equal(byText.get('Observation'), '观测')
  assert.equal(byText.get('Base'), '无扰动')
  assert.equal(byText.get('Skills'), '技能')
  assert.equal(byText.get('No skills'), '无技能')
  assert.equal(translateTableLabel('Base', 'Base & model \\\\'), undefined)
  assert.equal(translateTableLabel('Dynamic', table + 'Dynamic', table.length), undefined)
  const code = '\\begin{figure}\\includegraphics{Input}\\label{Output} % {\\bfseries Input}\n\\end{figure}'
  assert.equal(localizePanelLabels(code), code)
})
