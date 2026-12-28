import assert from 'node:assert/strict'
import test from 'node:test'
import { activeSource, inactiveRanges } from '../src/lib/latex/inputs'
import { prepareSegments } from '../src/lib/latex/segments'
import { documentOrder } from '../src/lib/latex/document'
import { matchLocalScan } from '../src/lib/latex/cache-match'
import type { Segment } from '../src/lib/types'

const tex = String.raw
const manuscript = tex`\documentclass{article}
\begin{document}
The introduction is part of the paper.

\ifx 1 0
\subsection{Obsolete comparisons}
The old results were obtained with the original solver.
\input{discarded}
\begin{table}
\begin{tabular}{ll}
Dataset & Training Time \\
\end{tabular}
\caption{Results of our earlier timing experiment.}
\end{table}
\else
The results below use our updated solver.
\input{method}
\fi

The conclusion is also part of this paper.
\end{document}`

function scan(paper: string, old: Segment[] = []) {
  const files = new Map([
    ['main.tex', paper], ['discarded.tex', 'The discarded appendix is no longer part of the paper.'],
    ['method.tex', 'The method improves runtime considerably.'],
  ])
  const rows = [...prepareSegments(files, old, { id: '1506.02640' }, 'main.tex').values()].flat()
  return { files, all: documentOrder('main.tex', files, rows) }
}

test('独占一行的字面数字关闭条件不把废弃图表、正文、标题或整章送译', () => {
  for (const guard of [tex`\ifx 1 0`, tex`\ifx01`, tex`\if 10`, tex`\ifx 7 8 % outdated`]) {
    const source = manuscript.replace(tex`\ifx 1 0`, guard)
    const visible = activeSource(source)
    assert.equal(visible.length, source.length)
    assert.equal(visible.indexOf('conclusion'), source.indexOf('conclusion'))
    assert.doesNotMatch(visible, /Obsolete|old results|earlier timing|discarded|Training Time/)
    const rows = scan(source).all
    assert.deepEqual(rows.map(r => r.enText?.split(' ')[1]), ['introduction', 'results', 'method', 'conclusion'])
  }
})

test('数字分支不猜测宏展开、自定义字符、未闭合或未知的条件', () => {
  for (const input of [
    '\\ifx 1 1\nThis draft stays visible.\\fi', '\\ifx 10\nUnterminated draft.',
    '\\ifx 01\n\\ifcustom Test\\else Text\\fi\\fi', '\\ifx 0\\flag\nDraft\\fi',
    '\\newcommand{\\hide}{\n\\ifx10\nExample\\fi}', '\\def\\ifx{m}\n\\ifx10\nText\\fi',
    '\\catcode`\\0=13\n\\ifx10\nDraft\\fi', '\\string\\ifx10\nLiteral\\fi',
    '\\ifx 10 Inline case\\fi', '\\expandafter\n\\ifx10\nDraft\\fi',
  ]) assert.deepEqual(inactiveRanges(input), [], input)
})

test('反向布尔分支使用实际生效的文字，不把 unless 当作正文重写', () => {
  const source = tex`\unless\iftrue First hidden.\else Second visible.\fi
\unless % also inverted
\iffalse Third visible.\else Fourth hidden.\fi`
  const visible = activeSource(source)
  assert.match(visible, /Second visible/)
  assert.match(visible, /Third visible/)
  assert.doesNotMatch(visible, /First|Fourth|unless/)
})

test('旧扫描的无译文关闭分支只允许按原位置免费迁移，拒绝丢失校对或错配原稿', () => {
  const source = tex`\documentclass{article}
\begin{document}
A result printed in the paper.

\ifx 1 0
\section{The abandoned experiment}
\fi

Another result printed in the paper.
\end{document}`
  const old = scan(source.replace('1 0', '1 1')).all
  assert.equal(old.length, 3)
  const { files, all } = scan(source, old)
  assert.equal(all.length, 2)
  const compare = () => matchLocalScan(old, all, files, false, 'main.tex')
  assert.deepEqual(compare(), { added: 0, removed: 1 })
  assert.equal(matchLocalScan(old, all, files), undefined)
  old[1].reviewed = true
  old[1].zhPayload = '已经校对'
  assert.equal(compare(), undefined)
  old[1].reviewed = false
  old[1].zhPayload = undefined
  old[1].start++
  assert.equal(compare(), undefined)
})
