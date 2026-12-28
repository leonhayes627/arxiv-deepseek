import assert from 'node:assert/strict'
import test from 'node:test'
import { fillLayoutSample } from '../src/lib/latex/sample'
import { prepareSegments } from '../src/lib/latex/segments'
import type { Segment } from '../src/lib/types'

const file = 'main.tex'
const source = new Map([[file, String.raw`\documentclass{article}
\usepackage{soul}
\begin{document}
\begin{tabular}{lp{0.6\linewidth}}
\hline
Action & Description \\
Pick and place & \textbf{Note:} \hl{The correct object is on the left side of the shelf.}\\
sort pens and toys & 2.73\\
Train size & ModelName-V3 \\
\hline
\end{tabular}
\end{document}`]])
const scan = (old: Segment[] = []) => prepareSegments(source, old, { id: 'test' }, file).get(file)!

for (const mode of ['normal', 'long'] as const) {
  test('预览重载时短动作和高亮说明也参与中文排版，保留原始标识符（' + mode + '）', () => {
    const rows = scan()
    fillLayoutSample(rows, mode)
    const saved = structuredClone(rows)
    const loaded = scan(rows)
    assert.deepEqual(rows, saved)
    assert.equal(loaded.length, rows.length)
    assert.deepEqual(loaded.filter(s => s.status !== 'done' || s.error), [])
    for (const text of ['Pick and place', 'Train size', 'sort pens and toys']) {
      assert.match(loaded.find(s => s.payload === text)?.zhLatex ?? '', /\p{Script=Han}/u)
    }
    assert.match(loaded.find(s => s.payload.includes('correct object'))?.zhLatex ?? '',
      /\\hl\{[^{}]*\p{Script=Han}[^{}]*\}/u)
    assert.equal(loaded.find(s => s.payload === 'ModelName-V3')?.zhLatex?.trim(), 'ModelName-V3')
    const original = scan()
    assert.equal(original.find(s => s.payload === 'Pick and place')?.status, 'pending')
  })
}
