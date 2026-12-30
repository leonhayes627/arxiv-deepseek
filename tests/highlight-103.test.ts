import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assembleWithMap } from '../src/lib/latex/assemble'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { injectChinese, withChineseHighlight } from '../src/lib/latex/preamble'
import { collectMacroSpecs, scanLatex } from '../src/lib/latex/scan'
import { restorePayload } from '../src/lib/latex/restore'
import { prepareSegments } from '../src/lib/latex/segments'

const tex = String.raw
const file = 'main.tex'
const sample = tex`\documentclass[10pt,twocolumn]{article}
\usepackage{xcolor,soul}
\definecolor{exampleyellow}{RGB}{254,198,105}
\sethlcolor{exampleyellow}
\begin{document}
\begin{tabular}{p{0.9\linewidth}}
\hline
\textbf{Explanation:} \hl{The instrument is sensitive to sunlight and should be placed in a dark room.}\\
\textbf{Result:} The next record.\\
\hline
\end{tabular}
\end{document}`
const Chinese = '该仪器对日光敏感，应放在暗室中。请确认高亮的说明可以在较窄的表格内自动换行。'
function translated() {
  const src = new Map([[file, sample]])
  const row = prepareSegments(src, [], { id: '2608.23105' }, file).get(file)![0]
  assert.match(row.payload, /sensitive to sunlight/)
  assert.deepEqual(row.tokens.map(t => t.raw), ['\\textbf{', '}', '\\hl{', '}'])
  const zhPayload = '⟦0⟧解释：⟦1⟧ ⟦2⟧' + Chinese + '⟦3⟧'
  const restored = restorePayload(zhPayload, row.tokens, row.origLatex)
  assert.ok(restored.ok)
  return { ...row, status: 'done' as const, zhPayload, zhLatex: restored.latex, reviewed: true }
}

test('高亮说明只替换中文编译副本，模板自定义、数字、代码和公式不应用该规则', () => {
  const row = translated()
  const before = structuredClone(row)
  assert.equal(collectMacroSpecs([sample]).get('hl')?.mode, 'highlight')
  const main = assembleWithMap(sample, [row], true).text
  assert.ok(main.includes('\\ArxivZhHighlight{该}\\allowbreak{}\\ArxivZhHighlight{仪}'))
  assert.ok(main.replaceAll('\\allowbreak{}', '').replace(/\\ArxivZhHighlight\{([^{}]*)\}/g, '$1').includes(Chinese))
  assert.ok(assembleWithMap(sample, [row]).text.includes('\\hl{' + Chinese + '}'))
  assert.deepEqual(before, row)
  for (const header of ['% \\usepackage{soul}', '', tex`\usepackage{soul}\renewcommand{\hl}[1]{\textbf{#1}}`,
    tex`\usepackage{soul}\def\hl#1{}`]) {
    assert.notEqual(collectMacroSpecs([header]).get('hl')?.mode, 'highlight')
  }
  const macros = collectMacroSpecs([sample])
  for (const raw of [tex`\hl{85.4}`, tex`\hl{$X+1$ and other symbols}`, tex`\hl{long_field_name}`,
    tex`\hl{Go to \ref{fig:a} for details.}`]) {
    const visible = scanLatex('We mark one cell: ' + raw + '.', false, undefined, macros).segments[0]
    assert.deepEqual(visible.tokens.map(t => t.raw), [raw])
  }
  const sources = new Map([[file, sample]])
  const old = scanLatex(sample, false, undefined, new Map()).segments[0]
  const older = { ...old, file, enText: 'Explanation:', id: 7, attempts: 0, status: 'done' as const,
    origLatex: sample.slice(old.start, old.end), zhText: 'Explanation:' }
  const saved = prepareSegments(sources, [older], { id: '2608.23105' }, file).get(file)![0]
  assert.deepEqual(saved.tokens.map(t => t.raw), old.tokens.map(t => t.raw))
  assert.equal(saved.payload, old.payload)
  const fresh = prepareSegments(sources, [row], { id: '2608.23105' }, file).get(file)![0]
  assert.equal(fresh.zhPayload, row.zhPayload)
  assert.equal(fresh.reviewed, true)
})

test('子文件中的高亮段落独立换行，同时保留转义字符和英文单词', () => {
  const row = translated()
  const child = row.origLatex
  assert.ok(child)
  const text = tex`\hl{中文 DeepSeek-V4.1 的增长为五十\%，比对照组更高。}`
  const output = assembleWithMap(child, [{ ...row, file: 'section.tex', start: 0, end: child.length, zhLatex: text }], true)
  assert.ok(output.text.includes(tex`\ArxivZhHighlight{中}\allowbreak{}\ArxivZhHighlight{文}`))
  assert.ok(output.text.includes(tex`\ArxivZhHighlight{DeepSeek-V4.1}`))
  assert.ok(output.text.includes(tex`\ArxivZhHighlight{\%，}`))
  assert.equal(output.text.replaceAll('\\allowbreak{}', '').replace(/\\ArxivZhHighlight\{([^{}]*)\}/g, '$1').trim(), text.slice(4, -1))
})

test('hjfy-pdflatex 实编带原色的多行中文高亮表格，不出现 SOUL Reconstruction failed', {
  skip: !resolveBin('hjfy-pdflatex') && '未安装 hjfy-pdflatex',
}, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'arxiv-highlight-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const coded = assembleWithMap(sample, [translated()], true).text
  const full = withChineseHighlight(injectChinese(coded).tex)
  assert.ok(full.includes('\\sethlcolor{exampleyellow}'))
  assert.ok(full.includes('\\SOUL@hlcolor'))
  await writeFile(path.join(dir, file), full)
  const run = await runLatex('hjfy-pdflatex', dir, file, { draft: true })
  if (run.code && /File .soul\.sty. not found/.test(run.stdout)) return t.skip('此环境没有可选的 soul 宏包')
  assert.equal(run.code, 0, run.stdout.slice(-850))
  assert.doesNotMatch(await readFile(path.join(dir, 'main.log'), 'utf8'), /Overfull \\hbox|Reconstruction failed|Undefined control sequence/)
})
