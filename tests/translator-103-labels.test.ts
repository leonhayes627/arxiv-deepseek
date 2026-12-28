import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareSegments } from '../src/lib/latex/segments'
import { translateSegments } from '../src/lib/translate'
import { localShortLabel } from '../src/lib/translation-labels'
import { needsTranslation, symbolicHeading } from '../src/lib/translation-selection'
import { dataProblem } from '../src/lib/translation-values'
import type { Segment } from '../src/lib/types'

function scan(body: string, cache: Segment[] = []) {
  const source = String.raw`\documentclass{article}
\newcommand{\corpus}{NovaSet}
\newcommand{\data}{VestaData}
\begin{document}
` + body + '\n\\end{document}'
  return prepareSegments(new Map([['main.tex', source]]), cache, { id: 'test' }, 'main.tex').get('main.tex')!
}

function legacy(body: string): Segment[] {
  return scan(body).map(r => ({ ...r, status: 'done', attempts: 0, zhPayload: undefined,
    zhText: r.enText, zhLatex: r.origLatex }))
}

const short = String.raw`\section{Datasheet for \corpus{}}
\subsection{Comparison with \citet{another}}
\section{Proof of Proposition~\ref{prop:strong}}
\section{Correlation between $X$ and $Y$}
\begin{figure}
\subfloat[Possible neighbor~$7$]{A}
\subfloat[Two-Stage-Semi-Supervised]{B}
\caption{Short-Horizon}
\end{figure}
\begin{itemize}
\item Collection of \corpus{} and \data{} in Appendix~\ref{app:data},
\end{itemize}
For any $m$, $$n=m+3.$$

For each $n$, define $k=n^2$.

For all $p$,

Find $u$ such that $u^2=1$.

Overwrite $\theta$ by $\phi$.`

test('短图注、定理引用和数学限定词可离线补齐，公式、命令、标点和边界保持完整', async () => {
  const old = legacy(short)
  for (const rows of [scan(short), scan(short, old), scan(short, scan(short, old))]) {
    let calls = 0
    await translateSegments(rows, { context: {}, complete: async () => { calls++; throw Error('Unexpected request') } })
    assert.equal(calls, 0)
    assert.deepEqual(rows.map(r => r.zhLatex), [
      '\\corpus{} 数据说明', '与 \\citet{another} 的比较', '命题 \\ref{prop:strong} 的证明', '$X$ 与 $Y$ 之间的相关性',
      '可能的邻居 $7$', '两阶段半监督', '\\caption{短时域}', '\\corpus{} 和 \\data{} 的收集，见附录 \\ref{app:data},',
      '对于任意 $m$, $$n=m+3.$$', '对于每个 $n$, 定义 $k=n^2$.', '对于所有 $p$,',
      '求 $u$ 使得 $u^2=1$.', '将 $\\theta$ 替换为 $\\phi$.',
    ])
    for (const r of rows) {
      assert.equal(r.status, 'done')
      assert.equal(r.attempts, 0)
      assert.deepEqual(r.zhPayload!.match(/⟦\d+⟧/g), r.payload.match(/⟦\d+⟧/g))
      assert.ok(!dataProblem(r.payload, r.zhPayload!, r.tokens))
    }
  }
  assert.ok(old.every(r => !r.zhPayload))
})

test('旧稿有译文或人工确认时不以本地词条覆盖', () => {
  const old = legacy(short)
  Object.assign(old[0], { zhPayload: '⟦0⟧ 的数据手册', attempts: 1 })
  old[1].reviewed = true
  Object.assign(old[2], { zhPayload: '命题 ⟦0⟧ 的证明过程', attempts: 2, reviewed: true })
  const rows = scan(short, scan(short, old))
  assert.deepEqual(rows.slice(0, 3).map(r => [r.zhPayload, r.reviewed, r.attempts]), [
    ['⟦0⟧ 的数据手册', undefined, 1], [undefined, true, 0], ['命题 ⟦0⟧ 的证明过程', true, 2],
  ])
})

const substantial = String.raw`\section{Connectivity of random $k$-neighbor graphs~\cite{other}}
\section{Completeness of XYZ$^*$}
\section{Applicability of \corpus{}}
\section{Searching for \ce{NO2}}`

test('明确的符号标题参加新翻译，旧稿先提示核对，不能自动发送原先显示完成的标题', async () => {
  const old = legacy(substantial)
  const updated = scan(substantial, old)
  assert.equal(updated.length, 4)
  assert.ok(updated.every(r => r.status === 'pending' && r.error?.includes('旧版') && !r.attempts))
  assert.ok(old.every(r => r.status === 'done' && !r.error))
  assert.ok(scan(substantial, old.map(r => ({ ...r, reviewed: true }))).every(r => r.status === 'done' && r.reviewed))
  const fresh = scan(substantial)
  assert.ok(fresh.every(r => !r.error && symbolicHeading(r) && needsTranslation(r)))
  const replies = ['随机 ⟦0⟧ 近邻图的连通性⟦1⟧', 'XYZ⟦0⟧ 的完备性', '⟦0⟧ 的适用性', '寻找 ⟦0⟧']
  await translateSegments(fresh, { context: {}, concurrency: 1, complete: async () => replies.shift()! })
  assert.deepEqual(fresh.map(r => r.zhLatex), [
    '随机 $k$ 近邻图的连通性\\cite{other}', 'XYZ$^*$ 的完备性', '\\corpus{} 的适用性', '寻找 \\ce{NO2}',
  ])
  assert.ok(fresh.every(r => r.attempts === 1))
})

test('保留罕见模型、方法、引用清单、代码和相似拼写，不给整句解释套用短语', async () => {
  const names = String.raw`\section{QuarkW6-Pro}
\section{EchoNet}
\section{World of \cite{z}}
\section{Benchmark \cite{z}, Spectrum \cite{r}}
\section{Proof \cite{z}}
\section{Aurora $\star$}
\section{XYZ2021-Mini}
\section{ProofGen \data{}}
\caption{Quux-Horizon}
\caption{Long-Horizon-X}
\caption{Pseudo-Label}
\caption{Mega-Sourced}
\caption{V3-Base}
\caption{ReAlignNet}
\caption{sXYZ}
\subfloat[MixFuse]{A}
\caption{\texttt{Long-Horizon}}`
  for (const rows of [scan(names), scan(names, legacy(names))]) {
    assert.equal(rows.length, 17)
    assert.ok(rows.every(r => !symbolicHeading(r) && !localShortLabel(r)))
    await translateSegments(rows, { context: {}, complete: async () => { throw Error('Unexpected request') } })
    assert.ok(rows.every(r => !r.zhPayload && !r.attempts && !r.error && r.status === 'done'))
  }
  const explanations = scan('For all $x$, except $y$.\n\nCompute an SVD $Q$.\n\nFor any $x$, define $y$ and explain the result.')
  assert.equal(explanations.length, 3)
  assert.ok(explanations.every(r => !localShortLabel(r)))
  const captions = scan('\\caption{MixFuse results}\n\\caption{ReAlignNet with $X$}')
  assert.equal(captions.length, 2)
  assert.ok(captions.every(r => r.status === 'pending' && needsTranslation(r)))
})
