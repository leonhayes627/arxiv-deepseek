import test from 'node:test'
import assert from 'node:assert/strict'
import { prepareSegments } from '../src/lib/latex/segments'
import { restoreCounts } from '../src/lib/translation-literals'
import { translateOne } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

function segment(payload: string): Segment {
  return { id: 0, file: 'p.tex', line: 1, start: 0, end: payload.length, tokens: [],
    origLatex: payload, payload, kind: 'para', status: 'pending', attempts: 0 }
}

test('首次翻译能精确还原数量级和空间维数，验收仍使用原始数字和单位', async () => {
  for (const [source, reply, expected] of [
    ['We collect 27M videos.', '收集了 2700 万个视频。', '收集了 27M个视频。'],
    ['The system uses 5.5B parameters.', '该系统使用55亿参数。', '该系统使用5.5B参数。'],
    ['The model has 6 billion parameters.', '模型有60亿个参数。', '模型有6B个参数。'],
    ['We collect 307k images.', '我们收集了30.7万张图片。', '我们收集了307k张图片。'],
    ['We use 43.3M pages and 185 million images.', '共4330万个网页和1.85亿张图像。', '共43.3M个网页和185M张图像。'],
    ['The 3D map preserves 2D coordinates.', '三维地图保留二维坐标。', '3D地图保留2D坐标。'],
  ]) {
    const row = segment(source)
    const result = await translateOne(row, {}, async () => reply, new AbortController().signal)
    assert.equal(result.ok, true, source + ' ' + result.reason)
    assert.equal(result.raw, expected)
    assert.equal(row.attempts, 1)
  }
})

test('不从换算猜测误差、区间、型号、错维数、带符号的值、异序量级或高位舍入', () => {
  for (const [source, reply] of [
    ['Vision-5.5B parameters', '模型55亿参数'],
    ['Use 27M videos.', '使用27万个视频。'],
    ['Use 27M videos.', '使用2701万个视频。'],
    ['Use 27M videos.', '使用负2700万个视频。'],
    ['Use -27M videos.', '使用2700万个视频。'],
    ['Use 27M videos.', '使用1,2700万个视频。'],
    ['Use 3D images.', '图像的第三维大小。'],
    ['Use Model-3D.', '使用三维模型。'],
    ['Use 3D images.', '使用二维图像。'],
    ['Use 20M images and 35M videos.', '使用3500万张图像和2000万个视频。'],
    ['Use 9007199254740993M images.', '使用900719925474099200万张图像。'],
    ['Use 20M images.', '使用2000万个样本和10万张图像。'],
  ]) assert.equal(restoreCounts(source, reply), reply)
})

test('单个标题专名需同时存在题名和作者介绍，普通标题仍然交给翻译器', () => {
  const file = '\\begin{document}\n\\section{Cobalt}\nWe test a small system for evaluation.\n\\end{document}'
  for (const [title, abstract, status] of [
    ['Cobalt: A system for testing', 'We introduce Cobalt, an evaluation framework.', 'done'],
    ['Cobalt: A system for testing', 'We introduce Cobaltite.', 'pending'],
    ['A paper on Cobalt', 'We introduce Cobalt, an evaluation framework.', 'pending'],
  ]) {
    const rows = prepareSegments(new Map([['p.tex', file]]), [], { id: 'test', title, abstract }, 'p.tex').get('p.tex')!
    assert.equal(rows.find(row => row.kind === 'heading')?.status, status)
  }
})

test('章节文件排在主文件前也能从题名和模型宏认出专名', () => {
  const main = '\\newcommand{\\method}{Cobalt}\n\\title{\\centering Cobalt: A system for testing}\n' +
    '\\begin{document}\\input{chapter}\\end{document}'
  const section = '\\section{Cobalt}\nA description of the system.\n\n\\section{Training}\n'
  const files = new Map([['chapter.tex', section], ['main.tex', main]])
  const rows = prepareSegments(files, [], { id: 'test' }, 'main.tex').get('chapter.tex')!
  assert.equal(rows.find(r => r.origLatex === 'Cobalt')?.status, 'done')
  assert.equal(rows.find(r => r.origLatex === 'Training')?.status, 'pending')
})
