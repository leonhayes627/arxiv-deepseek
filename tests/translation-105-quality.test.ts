import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareSegments } from '../src/lib/latex/segments'
import { hasEnglishNote } from '../src/lib/latex/pdf-audit'
import { translateOne } from '../src/lib/translate'
import { restoreCounts } from '../src/lib/translation-literals'
import { dataProblem } from '../src/lib/translation-values'
import { conservativeReview, excessProse } from '../src/lib/translation-review'
import type { Segment } from '../src/lib/types'

const tex = String.raw
function scan(src: string) {
  return prepareSegments(new Map([['main.tex', src]]), [], { id: 'test' }, 'main.tex').get('main.tex')!
}

test('图表的小字号说明、摘要末尾的声明均单独可译，保护数字、公式和标签', () => {
  const source = tex`\documentclass{article}
\begin{document}
\begin{abstract}
Here is the main abstract of the study.

\smallskip\noindent{\small We used a set of public tools to verify these results.}
\end{abstract}
\begin{figure}
\begin{center}
\includegraphics{diagram.pdf}
\end{center}
\footnotesize{Note: In each trial, $x$ is measured with a fixed length of 34 mm. See Table~\ref{tab:example}.}
\end{figure}
\scriptsize{\textit{Notes:} All panels use the same estimates.}
\footnotesize{\includegraphics{Keep this path in English.pdf}}
\footnotesize{123-XYZ}
\noindent{\input{Keep this file as is}}
\begin{verbatim}
\footnotesize{Note: The text inside the example must not be translated.}
\end{verbatim}
\end{document}`
  const rows = scan(source)
  assert.equal(rows.filter(r => r.kind === 'abstract').length, 1)
  assert.ok(rows.some(r => r.kind === 'footnote' && r.payload.startsWith('We used')))
  const note = rows.find(r => r.payload.startsWith('Note:'))!
  assert.equal(note.kind, 'caption')
  assert.deepEqual(note.tokens.map(t => t.raw), ['$x$', tex`\ref{tab:example}`])
  assert.ok(rows.some(r => r.kind === 'caption' && r.payload.includes('All panels')))
  assert.ok(rows.every(r => source.slice(r.start, r.end) === r.origLatex && !/(?:Keep this|123-XYZ|inside the example)/.test(r.payload)))
})

test('短图题缺少完整外层格式可恢复，公式、范围与引用仍须逐个核对', async () => {
  const source = tex`\begin{figure}\caption{Top 15 outcomes by mean adjusted $R^2$}\end{figure}`
  const check = (reply: string) => translateOne(scan(source)[0], {}, async () => reply, new AbortController().signal)
  const result = await check('按平均调整后⟦1⟧排序的前 15 个结果')
  assert.equal(result.text, tex`\caption{按平均调整后$R^2$排序的前 15 个结果}`)
  for (const bad of ['前 15 个结果', '前 16 个结果⟦1⟧', '⟦1⟧前 15 个结果⟦1⟧', '⟦1⟧前 15 个⟦0⟧结果']) {
    assert.equal((await check(bad)).ok, false, bad)
  }
})

test('事件日、复合时间区间及坐标计数可用中文自然表达，同时拒绝颠倒与量纲错误', () => {
  const tokens: Segment['tokens'] = ['$-1$', '$+2$'].map(raw => ({ kind: 'math', raw, display: raw }))
  const pairs = [
    ['by Day⟦1⟧', '截至第⟦1⟧天', '截至第⟦1⟧周'],
    ['on days ⟦0⟧ through ⟦1⟧', '第⟦0⟧天至第⟦1⟧天', '第⟦0⟧天至第⟦1⟧秒'],
    ['on Day 3', '第3天', '第3个月'],
    ['A 12-to-1-month estimate.', '过去 12 至 1 个月的估计。', '过去 1 至 12 个月的估计。'],
    ['A 3-to-5-day window.', '3 至 5 天的窗口。', '3 至 5 小时的窗口。'],
    ['The 245-coordinate model.', '245 维模型。', '245 米模型。'],
    ['The estimate was -1.', '估计值为 -1。', '估计值为 1。'],
  ]
  for (const [en, good, bad] of pairs) {
    assert.equal(dataProblem(en, good, tokens), undefined, en)
    assert.ok(dataProblem(en, bad, tokens), bad)
  }
  assert.ok(dataProblem('The prior was ⟦0⟧.', '先验为⟦0⟧天。', tokens))
  assert.ok(dataProblem('The value is -3.', '数值为 3。', tokens))
})

test('文章计数仅在篇数与十进制数量级精确匹配时恢复，排除符号、速率或单位变化', async () => {
  const en = 'The final set contains 4.2 million articles.'
  assert.equal(restoreCounts(en, '最终收录了 420 万篇文章。'), '最终收录了 4.2M篇文章。')
  for (const bad of ['最终收录了4200万篇文章。', '共有420万张图片。', '共420万篇文章/天。', '共负420万篇文章。']) {
    assert.equal(restoreCounts(en, bad), bad)
  }
  const reply = await translateOne(scan(en)[0], {}, async () => '最终收录了420万篇新闻报道。', new AbortController().signal)
  assert.ok(reply.ok, reply.reason)
  assert.ok(reply.raw?.includes('4.2M'))
})

test('短片段夹带无关长段落必须重试，超长题名不传给模型，旧缓存只提示核查', async () => {
  const r = scan(tex`\begin{tabular}{l}The growth rate of firms \\ \end{tabular}`)[0]
  const blob = '我们感谢在多所大学举办的学术讨论会的参会人员提出了建议。'.repeat(9) + '企业增长率'
  assert.ok(excessProse(r.payload, blob))
  assert.ok(excessProse(r.payload, '好的，我将严格按照您的要求翻译。'))
  assert.equal(excessProse('I will translate as requested.', '我会按要求进行翻译。'), undefined)
  assert.ok(!excessProse(r.payload, '这些企业在整个考察期内的增长率。'))
  assert.ok(!excessProse('This is a much longer passage about conferences and related work. '.repeat(8), blob))
  const old: Segment = { ...r, status: 'done', zhPayload: blob }
  assert.match(conservativeReview(old)!, /远长于/)
  assert.equal(conservativeReview({ ...old, reviewed: true }), undefined)
  const title = 'An unusually long title '.repeat(40)
  const answer = await translateOne(r, { title }, async messages => {
    assert.ok(!messages.some(m => m.content.includes(title)))
    return r.attempts === 1 ? blob : '企业增长率'
  }, new AbortController().signal)
  assert.ok(answer.ok, answer.reason)
  assert.equal(r.attempts, 2)
  assert.equal(answer.raw, '企业增长率')
})

test('按 PDF 的文字块核查可疑英文声明和图注，避免把参考文献或相邻短标签拼到一起', () => {
  const block = (s: string) => '<block xMin="50">' + s.split(' ').map(t => '<word>' + t + '</word>').join('') + '</block>'
  const prose = 'This table reports the number of observations in the study and the estimates for each of the models.'
  assert.ok(hasEnglishNote(block('Note: ' + prose)))
  assert.ok(hasEnglishNote(block('Table 3. ' + prose)))
  assert.ok(hasEnglishNote(block('We used an independent set of examples to check the submitted results and the text of this paper.')))
  assert.ok(!hasEnglishNote(block('注：模型输出为中文。' + prose)))
  assert.ok(!hasEnglishNote(block('Note: results') + block(prose)))
  assert.ok(!hasEnglishNote(block('Smith, J. 2020. ' + prose)))
  assert.ok(!hasEnglishNote(block('Note: https://example.org/ ' + prose)))
})
