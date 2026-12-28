import assert from 'node:assert/strict'
import { test } from 'node:test'
import { algorithmRows, algorithmToken } from '../src/lib/latex/reader-algorithm'
import { splitMath } from '../src/lib/latex/math-delimiters'
import { renderFormula } from '../src/lib/latex/render-math'
import { prepareSegments } from '../src/lib/latex/segments'
import { toReadable } from '../src/lib/latex/restore'
import { objectLabels } from '../src/lib/latex/reader-objects'

const tex = String.raw
const plain = (s: string) => s

test('算法伪代码保留条件、函数参数与算法内部注释，数学标记可渲染', () => {
  const checks = [
    [tex`\FOR{$m=1$ to $M$}`, tex`for \(m=1\) to \(M\)`],
    [tex`\ForAll{faces $f \in \Omega _h$}`, tex`for all faces \(f \in \Omega _h\)`],
    [tex`\If{$C < size(q) / N_\text{min}$}`, tex`if \(C < size(q) / N_\text{min}\)`],
    [tex`\Call{startTask}{}`, 'startTask()'],
    [tex`\Call{draw}{$p$, $q$}`, tex`draw(\(p\), \(q\))`],
    [tex`\Comment{Compare both scores}`, '// Compare both scores'],
    [tex`\EndFor`, 'end for'],
  ]
  for (const [raw, expected] of checks) {
    const text = algorithmToken(raw, plain)?.trim()
    assert.equal(text, expected)
    for (const p of splitMath(text!)) if (p.type === 'math') assert.doesNotThrow(() => renderFormula(p.value))
  }
  for (const raw of [tex`\Comment{\input{x}}`, tex`\If{$\input{x}$}`, tex`\If{$x$}{extra}`,
    tex`\State{hidden}`, tex`\While{$x}`, tex`\Call{print}`, tex`\If{a`]) {
    assert.equal(algorithmToken(raw, plain), undefined, raw)
  }
})

test('算法内容只关联对应的完整环境，旧偏移、普通注释、禁用区及示例不会串入', () => {
  const doc = tex`\documentclass{article}
\begin{document}
The first step is described here. \Comment{private}

\begin{algorithmic}
  \Require A list of observations.
  \FOR{$m=1$ to $M$}
  \STATE Compare the selected values.
  \ENDFOR
\end{algorithmic}

Other details of the manuscript are omitted. \Comment{internal}

\end{document}`
  const scan = (text: string) => {
    const files = new Map([['main.tex', text]])
    const rows = prepareSegments(files, [], { id: '2509.10001' }, 'main.tex').get('main.tex')!
    return { files, rows, selected: algorithmRows(files, rows) }
  }
  const { files, rows, selected } = scan(doc)
  const original = structuredClone(rows)
  const algorithm = rows.find(r => r.origLatex?.includes('observations'))!
  assert.equal(selected.size, 1)
  assert.equal(selected.get(algorithm.id), 'require ')
  const tokens = algorithm.tokens.map(t => {
    const value = algorithmToken(t.raw, plain)
    return value ? { ...t, kind: 'math' as const, raw: value } : t
  })
  const result = toReadable(algorithm.payload, tokens, 'en')
  assert.ok(result.includes(tex`for \(m=1\) to \(M\)`))
  assert.doesNotMatch(result, /private|internal/)
  assert.deepEqual(rows, original)
  assert.equal(algorithmRows(files, rows.map(r => ({ ...r, start: r.start + 2 }))).size, 0)
  for (const open of ['% ', '\\iffalse ', '\\begin{verbatim}\n']) {
    const close = open.startsWith('%') ? '' : open.includes('false') ? '\\fi' : '\\end{verbatim}'
    const altered = doc.replace('\\begin{algorithmic}', open + '\\begin{algorithmic}').replace('\\end{algorithmic}', '\\end{algorithmic}\n' + close)
    assert.equal(scan(altered).selected.size, 0)
  }
})

test('只有明确加载的单位和可核对的引用才会还原，未知编号显示原键名', () => {
  const src = tex`\usepackage{siunitx}
\newcommand{\model}{AlphaNet}
\newcommand{\Eq}[1]{Eq.~(\ref{#1})}
\newcommand{\pair}[2]{Eqs.~\eqref{#1}~and~\eqref{#2}}
\newcommand\figsref[1]{Figs.~\ref{#1}}
\providecommand{\baseurl}{https://example.org/docs}
\providecommand{\lookup}[1]{\url{\baseurl/tables/code_#1.html}}`
  const get = objectLabels([src], new Map([['model', 'AlphaNet']]))
  const ref = (v: string) => v === 'eq:first' ? '2' : undefined
  assert.equal(get(tex`\model{s}`)?.en, 'AlphaNets')
  assert.equal(get(tex`\Eq{eq:first}`, ref)?.zh, '式 (2)')
  assert.equal(get(tex`\pair{eq:first}{eq:last}`, ref)?.en, 'Eqs. (2) and ([eq:last])')
  assert.equal(get(tex`\figsref{sample}`)?.en, 'Figs. [sample]')
  assert.equal(get(tex`\lookup{star_table}`)?.en, 'https://example.org/docs/tables/code_star_table.html')
  assert.equal(get(tex`\SI{2.00}{\micro\kelvin}`)?.en, '2.00\u202fμK')
  assert.equal(get(tex`\si{\micro\kelvin}`)?.en, 'μK')
  assert.equal(get(tex`\qty{-1.20}{\milli\second}`)?.en, '-1.20\u202fms')
  for (const raw of [tex`\SI{2}{\unknown}`, tex`\si{3}{\metre}`, tex`\unit{\input{x}}`,
    tex`\lookup{../private}`, tex`\model{123}`]) assert.equal(get(raw), undefined)
  assert.equal(objectLabels([], new Map())(tex`\SI{2}{\micro\kelvin}`), undefined)
  assert.equal(objectLabels([src, tex`\newcommand{\kelvin}{other}`], new Map())(tex`\si{\kelvin}`), undefined)
})
