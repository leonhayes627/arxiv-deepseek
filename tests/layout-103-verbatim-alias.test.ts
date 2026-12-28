import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assembleWithMap } from '../src/lib/latex/assemble'
import { matchLocalScan } from '../src/lib/latex/cache-match'
import { collectMacroSpecs, scanLatex } from '../src/lib/latex/scan'
import { prepareSegments } from '../src/lib/latex/segments'
import type { Segment } from '../src/lib/types'

const tex = String.raw
const main = tex`\documentclass[nojss]{jss}
\begin{document}
\input{results}
\end{document}`
const intro = 'The observations are recorded separately.'
const outro = 'The conclusions remain unchanged.'
const transcript = tex`\begin{CodeChunk}
\begin{CodeInput}
R> rows <- data.frame(index = 1:4)
R> print(rows[rows$index %in% mask, ])
\end{CodeInput}
\begin{CodeOutput}
The plot is now available for export.
\end{CodeOutput}
\end{CodeChunk}`
const files = new Map([['main.tex', main], ['results.tex', [intro, transcript, outro].join('\n\n')]])
const rows = (cached: Segment[] = []) => prepareSegments(files, cached, { id: 'example' }, 'main.tex').get('results.tex')!

test('JSS 跨文件保留输入输出和换行，代码块前后的普通正文按原位置写回', () => {
  const result = rows()
  assert.deepEqual(result.map(r => r.payload), [intro, outro])
  const text = files.get('results.tex')!
  const saved = result.map((row, i) => ({ ...row, zhPayload: i ? '结论不变。' : '观测值分别记录。', reviewed: true, status: 'done' as const }))
  const loaded = rows(saved)
  assert.ok(loaded.every((r, i) => r.start === result[i].start && r.reviewed && r.zhPayload === saved[i].zhPayload))
  assert.equal(assembleWithMap(text, loaded).text, text.replace(intro, '观测值分别记录。').replace(outro, '结论不变。'))
  const message = 'The plot is now available for export.'
  const old = { ...saved[0], start: text.indexOf(message), end: text.indexOf(message) + message.length,
    origLatex: message, payload: message, enText: message, zhPayload: '保留用户校对内容。' }
  const legacy = [saved[0], old, saved[1]]
  assert.ok(!matchLocalScan(legacy, rows(legacy), files, true))
})

test('CodeChunk 中的图、表和说明照常扫描，显式 JSS 代码环境单独保护', () => {
  const source = tex`\begin{CodeChunk}
\begin{Code}
This English sentence is literal output.
\end{Code}
\begin{figure}
\includegraphics{my-example.pdf}
\caption{The chart shows rising prices.}
\end{figure}
\begin{table}
\caption{The table reports average costs.}
\begin{tabular}{l}The input values are normalized.\\\end{tabular}
\end{table}
\begin{Scode}
print("A new line must be preserved.")
\end{Scode}
\end{CodeChunk}`
  const result = scanLatex(source, false, undefined, collectMacroSpecs([main])).segments
  assert.deepEqual(result.map(r => r.kind), ['caption', 'caption', 'cell'])
  assert.ok(result[0].payload.includes('rising prices'))
  assert.ok(result[1].payload.includes('average costs'))
  assert.equal(result[2].payload, 'The input values are normalized.')
})

test('只收录完整的 FancyVerb 声明，名称、注释、同名命令和普通环境不能推断成代码', () => {
  const code = tex`\begin{RunLog2}[fontsize=\small]
print("literal \end{RunLog2} example")
This line is part of a transcript.
  \end{RunLog2} % end of output
The explanation follows the transcript.`
  const declaration = tex`\DefineVerbatimEnvironment{RunLog2}{Verbatim}{formatcom={\small\ttfamily}}`
  const run = (...defs: string[]) => scanLatex(code, false, undefined, collectMacroSpecs(defs)).segments.map(r => r.payload).join(' ')
  for (const body of [declaration, declaration.replace('Verbatim}', 'BVerbatim}'),
    declaration.replace('Define', 'Recustom').replace('Verbatim}', 'LVerbatim}')]) {
    assert.equal(run(body), 'The explanation follows the transcript.')
  }
  for (const body of ['', '%' + declaration, declaration.replace('Verbatim}', 'quotation}'),
    declaration.slice(0, -1), declaration + '\n' + tex`\renewenvironment{RunLog2}{}{}`]) {
    assert.ok(run(body).includes('part of a transcript'), body)
  }
  const plainOutput = transcript.slice(transcript.indexOf(tex`\begin{CodeOutput}`))
  assert.ok(scanLatex(plainOutput).segments.some(r => r.payload.includes('available for export')))
})

test('缺少结束命令、跨越正文结构和重新定义时保留可读内容', () => {
  const open = tex`\begin{CodeInput}
These words must stay visible.`
  const close = tex`\end{CodeInput}`
  for (const body of [open, [open, tex`\section{Observations}`, outro, close].join('\n'),
    [open, tex`\begin{figure}\caption{A graph of the daily means.}\end{figure}`, close].join('\n')]) {
    const result = scanLatex(body, false, undefined, collectMacroSpecs([main])).segments
    assert.ok(result.some(r => r.payload.includes('must stay visible')))
    if (body.includes('figure')) assert.ok(result.some(r => r.kind === 'caption' && r.payload.includes('daily means')))
  }
  const conflict = collectMacroSpecs([main, tex`\RenewDocumentEnvironment{CodeInput}{}{}{}`])
  assert.ok(scanLatex(open + '\n' + close, false, undefined, conflict).segments.some(r => r.payload.includes('must stay visible')))
})
