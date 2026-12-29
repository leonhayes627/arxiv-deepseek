import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareSegments } from '../src/lib/latex/segments'
import { joinIndexedRadicals, stitchRadicalLines, typesetRadicals } from '../src/lib/pdf-radicals'
import { indexMark } from '../src/lib/pdf-source-scripts'

const box = (x: number, y: number, w: number, h: number) => ({ x, y, right: x + w, bottom: y + h })
const row = (content: string[], ...fields: ReturnType<typeof box>[]) => ({ content, fields })
function physical(r: ReturnType<typeof row>) {
  return { ...r, x: Math.min(...r.fields.map(f => f.x)), y: Math.min(...r.fields.map(f => f.y)),
    right: Math.max(...r.fields.map(f => f.right)), bottom: Math.max(...r.fields.map(f => f.bottom)) }
}
const root = () => [
  row(['√', 'data'], box(90, 11, 9, 10), box(105, 8, 18, 10)),
  row(['by', 'n', 'total', ','], box(77, 20, 10, 10), box(99, 20, 6, 10),
    box(105, 24, 18, 7), box(124, 20, 3, 10)),
]
const ratio = () => [
  row(['by', '√', '2', 'v', '.'], box(40, 40, 12, 10), box(56, 40.5, 7, 7),
    box(62, 38, 4, 7), box(63, 46.7, 4.5, 7), box(73, 40, 3, 10)),
  row(['j'], box(67.5, 49.5, 4, 5)),
]
const render = (r: ReturnType<typeof row>) => typesetRadicals(r.content.filter(Boolean).join(' '), x => x)

test('根号被排进前一行时，按根式、下标与正文基线还原为一个不可拆分的公式', () => {
  const lines = root()
  joinIndexedRadicals(lines, b => b)
  assert.equal(render(lines[0]), 'data')
  assert.equal(render(lines[1]), 'by \\(\\sqrt{n_{total}}\\) ,')
  const text = 'We normalize the amplitudes ' + render(lines[1]) + ' then test every remaining setting.'
  const src = '\\documentclass{article}\n\\begin{document}\n' + text + '\n\\end{document}'
  const rows = prepareSegments(new Map([['main.tex', src]]), [], { id: 'local' }, 'main.tex').get('main.tex')!
  assert.deepEqual(rows.flatMap(r => r.tokens).map(t => t.raw), ['\\(\\sqrt{n_{total}}\\)'])
  assert.ok(rows.some(r => r.payload.includes('by ⟦0⟧')))
})

test('保留居中分子与根式分母，独立行和相邻块的下标都只消费一次', () => {
  for (const detached of [false, true]) {
    const lines = ratio(), tail = lines[1]
    if (detached) lines.pop()
    assert.equal(joinIndexedRadicals(lines, b => b, detached ? tail : undefined), detached)
    assert.equal(render(lines[0]), 'by \\(\\frac{2}{\\sqrt{v_{j}}}\\) .')
    assert.equal(render(tail), '')
  }
})

test('根式允许在行首或行尾，分母独占后续文本块时仍回填到分子位置', () => {
  const [sign, base] = root()
  sign.fields[0] = box(90, 12.6, 9, 10)
  const first = row(['n', 'total', 'and', 'more', 'data'], base.fields[1], base.fields[2],
    box(127, 20, 16, 10), box(148, 20, 22, 10), box(174, 20, 18, 10))
  joinIndexedRadicals([sign, first], b => b)
  assert.equal(render(first), '\\(\\sqrt{n_{total}}\\) and more data')

  const [a, sub] = ratio()
  const last = row(['by', '√', '2', 'v', 'j'], ...a.fields.slice(0, 4), sub.fields[0])
  joinIndexedRadicals([last], b => b)
  assert.equal(render(last), 'by \\(\\frac{2}{\\sqrt{v_{j}}}\\)')
  const tail = row(['v', 'j'], a.fields[3], sub.fields[0])
  const numerator = row(['by', '√', '2', '.'], ...a.fields.slice(0, 3), a.fields[4])
  assert.equal(joinIndexedRadicals([numerator], b => b, tail), true)
  assert.equal(render(numerator), 'by \\(\\frac{2}{\\sqrt{v_{j}}}\\) .')
  assert.equal(render(tail), '')
})

test('独立根号块仅在左右句段与变量唯一对齐时重新连接', () => {
  const [sign, base] = root()
  const left = physical(row(['We', 'divide', 'by'], box(32, 20, 10, 10), box(45, 20, 28, 10), base.fields[0]))
  const center = physical(row(['√'], sign.fields[0]))
  const right = physical(row(['n', 'total', ','], ...base.fields.slice(1)))
  const lines = [left, center, right]
  const ambiguous = structuredClone([...lines, structuredClone(right)])
  const before = structuredClone(ambiguous)
  stitchRadicalLines(ambiguous, b => b)
  assert.deepEqual(ambiguous, before)
  stitchRadicalLines(lines, b => b)
  assert.deepEqual(lines.map(render), ['We divide by \\(\\sqrt{n_{total}}\\) ,', '', ''])
  assert.equal(left.right, right.right)
})

test('分子后置或与标点各占一块时，用字框核验顺序与分数线两侧', () => {
  const [a, b] = ratio()
  const [by, sign, top, variable, dot] = a.fields
  const reversed = row(['by', '√', 'v', '2', 'j', '.'], by, sign, variable, top, b.fields[0], dot)
  joinIndexedRadicals([reversed], f => f)
  assert.equal(render(reversed), 'by \\(\\frac{2}{\\sqrt{v_{j}}}\\) .')
  for (const whole of [true, false]) {
    const left = row(['We', 'scale', 'by', '√', whole ? '2' : 'v'],
      box(4, 40, 10, 10), box(16, 40, 20, 10), by, sign, whole ? top : variable)
    const right = row(['.', 'Next'], dot, box(80, 40, 18, 10))
    const lines = (whole ? [left, row(['v', 'j'], variable, b.fields[0]), right] :
      [row(['2'], top), right, left, b]).map(physical)
    stitchRadicalLines(lines, f => f)
    assert.deepEqual(lines.map(render).filter(Boolean), ['We scale by \\(\\frac{2}{\\sqrt{v_{j}}}\\) . Next'])
  }
})

test('跨栏、重复字形、普通数字和复杂分式不能据此合并，后续内容必须保留', () => {
  for (const issue of ['column', 'duplicate', 'multiple', 'level', 'above', 'gap', 'bad', 'size', 'extra']) {
    const lines = ratio(), [first, last] = lines
    if (issue === 'column') last.fields[0] = box(359, 49.5, 4, 5)
    if (issue === 'duplicate') lines.push(structuredClone(last))
    if (issue === 'multiple') lines.push(row(['x'], box(63, 46.7, 4.5, 7)))
    if (issue === 'level') first.fields[2] = box(62, 40, 4, 10)
    if (issue === 'above') last.fields[0] = box(67.5, 42, 4, 5)
    if (issue === 'gap') first.fields[0] = box(10, 40, 12, 10)
    if (issue === 'bad') last.content[0] = 'x}'
    if (issue === 'size') first.fields[1] = box(56, 40.5, 7, 0)
    if (issue === 'extra') lines.push(row(['+'], box(65, 42, 3, 7)))
    const before = structuredClone(lines)
    const tail = lines.pop()
    assert.equal(joinIndexedRadicals(lines, b => b, tail), false, issue)
    assert.deepEqual([...lines, tail], before, issue)
  }
  const invalid = indexMark + '√1:q:x}' + indexMark
  assert.equal(typesetRadicals(invalid, s => '[' + s + ']'), '[' + invalid + ']')
})
