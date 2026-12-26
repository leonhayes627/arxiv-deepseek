import assert from 'node:assert/strict'
import { test } from 'node:test'
import { layoutDiagnostics } from '../src/lib/latex/float-layout'
import { injectChinese } from '../src/lib/latex/preamble'
import { scanLatex } from '../src/lib/latex/scan'
import { prepareSegments } from '../src/lib/latex/segments'
import { applyTranslations } from '../src/lib/latex/assemble'
import type { Segment } from '../src/lib/types'

test('排版保护在模板之后加载，兼容已有 ctex，不修改示例代码和图形选项', () => {
  const body = String.raw`\begin{document}
\begin{verbatim}
\begin{wrapfigure}{r}{0.5\linewidth}
\end{verbatim}
\begin{wrapfigure}[12]{l}[2mm]{.42\linewidth}
\includegraphics*[trim=1 2 3 4,clip,width=\linewidth]{photo.pdf}
\caption{A photo.}\label{fig:photo}
\end{wrapfigure}
\end{document}`
  for (const packages of ['', '\\usepackage{ctex}']) {
    const tex = injectChinese('\\documentclass{article}\n' + packages + '\n\\usepackage{wrapfig,graphicx}\n' + body).tex
    assert.ok(tex.endsWith(body))
    assert.ok(tex.indexOf('arxiv-zh: float layout') > tex.indexOf('wrapfig,graphicx'))
    assert.equal(injectChinese(tex).tex.match(/arxiv-zh: float layout/g)?.length, 1)
  }
})

test('环绕图表的定位、行数、宽度和路径不会发给模型，小标题与图注单独翻译', () => {
  const doc = String.raw`\parabf{Visual control.}
We observe the robot.
\begin{wrapfigure}[12]{r}[2mm]{.5\linewidth}
\includegraphics[width=.99\linewidth]{technical/photo.pdf}
\caption{A short caption.}\label{fig:one}
\end{wrapfigure}
\begin{wraptable}{L}{.48\textwidth}
\caption{Results by group.}
\end{wraptable}
\begin{wrapfloat}{algorithm}[12]{l}{.5\linewidth}
\caption{Run the algorithm.}
\end{wrapfloat}
We discuss the results.`
  const rows = scanLatex(doc).segments
  assert.equal(rows[0].kind, 'heading')
  assert.equal(rows[0].payload, 'Visual control.')
  assert.equal(rows.filter(s => s.kind === 'caption').length, 3)
  assert.doesNotMatch(rows.map(s => doc.slice(s.start, s.end)).join(' '), /linewidth|textwidth|12|photo\.pdf|algorithm\}/)
})

test('旧缓存按标题拆开后保留两侧译文并重排公式标记，源文件变化时拒绝复用', () => {
  const original = 'First result $x$.\n\\paragraph{Method.}\nSecond result $y$.'
  const old: Segment = {
    id: 0, file: 'a.tex', line: 1, start: 0, end: original.length, origLatex: original,
    payload: 'First result ⟦0⟧. ⟦1⟧ Second result ⟦2⟧.', status: 'done', attempts: 1, kind: 'para',
    tokens: ['$x$', '\\paragraph{Method.}', '$y$'].map(raw => ({ raw, kind: 'cmd', display: raw })),
    zhPayload: '第一项结果为⟦0⟧。⟦1⟧第二项结果为⟦2⟧。',
  }
  const read = (source: string, row = old) =>
    prepareSegments(new Map([['a.tex', source]]), [row], { id: '1234.56789' }, 'a.tex').get('a.tex')!
  const rows = read(original)
  assert.deepEqual(rows.map(s => s.status), ['done', 'pending', 'done'])
  assert.equal(rows[2].zhPayload, '第二项结果为⟦0⟧。')
  assert.equal(applyTranslations(original, rows), '第一项结果为$x$。\n\\paragraph{Method.}\n第二项结果为$y$。')
  assert.ok(read(original.replace('$y$', '$z$')).every(r => r.status === 'pending'))
  assert.ok(read(original, { ...old, zhPayload: '丢失标题标记' }).every(r => r.status === 'pending'))
})

test('增加注释或插入新段落后复用唯一且完全一致的译文，保持新段落位置', () => {
  const read = (source: string, rows: Segment[] = [], file = 'paper.tex') =>
    prepareSegments(new Map([[file, source]]), rows, { id: '1234.56789' }, file).get(file)!
  const source = 'First result $x$.\n\nThe second result.\n\nThe last result.'
  const cached = read(source)
  cached.forEach((r, i) => Object.assign(r, { status: 'done', attempts: 1,
    zhPayload: ['第一项结果为⟦0⟧。', '第二项结果。', '最后一项结果。'][i] }))
  const shifted = '% author note\n\n' + source
  const moved = read(shifted, cached)
  assert.deepEqual(moved.map(r => r.zhPayload), cached.map(r => r.zhPayload))
  assert.equal(applyTranslations(shifted, moved), '% author note\n\n第一项结果为$x$。\n\n第二项结果。\n\n最后一项结果。')
  const inserted = 'A new section comes first.\n\n' + source
  assert.deepEqual(read(inserted, cached).map(r => r.status), ['pending', 'done', 'done', 'done'])
  assert.deepEqual(read(shifted.replace('$x$', '$y$'), cached).map(r => r.status), ['pending', 'done', 'done'])
  assert.ok(read(shifted, cached, 'another.tex').every(r => r.status === 'pending'))
  const repeated = shifted + '\n\nThe last result.'
  assert.deepEqual(read(repeated, cached).slice(-2).map(r => r.status), ['pending', 'pending'])
  assert.equal(read(shifted, [...cached, { ...cached[1], start: 999 }])[1].status, 'pending')
  assert.equal(read(shifted, [{ ...cached[0], zhPayload: '未保留公式。' }])[0].status, 'pending')
  assert.equal(read(shifted, [{ ...cached[0], kind: 'caption' }])[0].status, 'pending')
})

test('区分已调整的图表、实际残留的高度问题与环绕冲突', () => {
  const log = [
    'arxiv-zh-fit: wrap line 12', 'arxiv-zh-fit: wrap line 41',
    'arxiv-zh-fit: image line 42', 'arxiv-zh-fit: table line 51', 'arxiv-zh-fit: float line 52',
    'Overfull \\vbox (0.4pt too high) detected at line 88',
  ].join('\r\n')
  const ok = layoutDiagnostics(log)
  assert.equal(ok.notes.length, 4)
  assert.match(ok.notes[0], /2 处环绕/)
  assert.deepEqual(ok.warnings, [])
  const report = layoutDiagnostics(log + '\nLaTeX Warning: Float too large for page by 120pt\n' +
    'Overfull \\vbox (16.45pt too high)\nPackage wrapfig Warning: Collision between wrapping environments')
  assert.match(report.warnings[0], /2 处/)
  assert.match(report.warnings[1], /冲突/)
})


test('分页与后续绘图不改变正文翻译缓存，旧版末尾的分页标记只保留一次', () => {
  const source = 'A result with $x$.\\clearpage'
  const old: Segment = {
    id: 0, file: 'paper.tex', start: 0, end: source.length, line: 1, kind: 'para', origLatex: source,
    tokens: ['$x$', '\\clearpage'].map(raw => ({ raw, kind: 'cmd', display: raw })),
    payload: 'A result with ⟦0⟧.⟦1⟧', zhPayload: '包含⟦0⟧的结果。⟦1⟧', status: 'done', attempts: 1,
  }
  const extended = source + '\n\\noindent\\makebox[0pt][r]{\\rule{180mm}{5mm}}\\par'
  const rows = prepareSegments(new Map([['paper.tex', extended]]), [old], { id: '1234.56789' }, 'paper.tex').get('paper.tex')!
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'done')
  assert.equal(rows[0].zhPayload, '包含⟦0⟧的结果。')
  assert.equal(applyTranslations(extended, rows), '包含$x$的结果。' + extended.slice(extended.indexOf('\\clearpage')))
})
