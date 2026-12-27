import test from 'node:test'
import assert from 'node:assert/strict'
import { TranslationError } from '../src/lib/deepseek'
import { prepareSegments } from '../src/lib/latex/segments'
import { codeLabel } from '../src/lib/latex/identifiers'
import { fillLayoutSample } from '../src/lib/latex/sample'
import { translateOne, translateSegments } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

const tex = String.raw
const signal = new AbortController().signal
function scan(text: string, cached: Segment[] = []) {
  return prepareSegments(new Map([['p.tex', text]]), cached, { id: 'local' }, 'p.tex').get('p.tex')!
}

test('代码任务名和路径原样保留，普通等宽文本与说明仍可翻译', async () => {
  for (const item of [
    tex`\texttt{pick\_blue\_item} `, tex`\texttt{left\_M1}`, tex`\texttt{app/log\_v1.py}`,
    tex`\texttt{token\_a}, \texttt{token\_b}`, tex`\texttt{train\_step} / \texttt{eval\_step}`,
  ]) assert.ok(codeLabel(item), item)
  for (const item of [
    tex`\texttt{put the sample here}`, tex`\texttt{unit\_a} is available`, tex`Use \texttt{save\_all}`,
    tex`\texttt{turn\_on} and the remaining steps`, tex`\texttt{bad\_name`, tex`\texttt{outer\ref{x}}`,
  ]) assert.equal(codeLabel(item), false, item)
  const source = tex`\begin{tabular}{ll}
  \texttt{pick\_blue\_item} & \texttt{move\_slider} \\
  \texttt{pick\_blue\_item} & \texttt{move\_slider} \\
  \end{tabular}`
  const cells = scan(source)
  assert.equal(cells.length, 4)
  assert.ok(cells.every(row => row.status === 'done' && row.zhLatex === row.origLatex && !row.zhPayload))
  const old: Segment[] = cells.map(row => ({ ...row, status: 'fallback', attempts: 2, error: '返回内容不是中文' }))
  const reused = scan(source, old)
  assert.ok(reused.every(row => row.status === 'done' && row.zhLatex === row.origLatex && !row.error))
  for (const row of old) row.status = 'pending'
  await translateSegments(old, { context: {}, complete: async () => assert.fail('不应发送代码名') })
  assert.ok(old.every(row => row.status === 'done' && !row.error && row.zhLatex === row.origLatex))
})

test('首轮把带下划线的代码名作为整体，不改变模型数据、缓存标记、引用与公式', async () => {
  const source = tex`The run uses \texttt{save\_all} and \texttt{plot\_test\_v2} in Section~\ref{sec:test} for 24 trials with $x$.`
  const row = scan(source)[0]
  const snapshot = structuredClone(row)
  const response = await translateOne(row, {}, async ([, prompt]) => {
    assert.match(prompt.content, /⟦0⟧ = save_all/)
    assert.match(prompt.content, /⟦1⟧ = plot_test_v2/)
    assert.match(prompt.content, /uses ⟦0⟧ and ⟦1⟧ in Section~⟦2⟧ for 24 trials with ⟦3⟧\.$/)
    return '使用⟦0⟧和⟦1⟧，按第⟦2⟧节的方法在⟦3⟧下进行了24次试验。'
  }, signal)
  assert.equal(response.ok, true, response.reason)
  assert.equal(row.attempts, 1)
  assert.deepEqual(row, { ...snapshot, attempts: 1 })
  assert.ok(response.text?.includes(tex`\texttt{save\_all}和\texttt{plot\_test\_v2}`))
  assert.deepEqual(response.raw?.match(/⟦\d+⟧/g), row.payload.match(/⟦\d+⟧/g))
  fillLayoutSample([row], 'long')
  assert.ok(row.zhLatex?.includes(tex`\texttt{plot\_test\_v2}`))
})

test('分句重试保留复合标识符，跨句移除或交换标记不得通过', async () => {
  const input = tex`The evaluation procedure calls \texttt{load\_file} then \texttt{read\_next} to retrieve the required input, including all intermediate observations for the current evaluation step. The output of \texttt{compute\_score} is recorded in the local log for each of the 60 independent experiments, irrespective of the exit condition.`
  for (const bad of [false, true]) {
    const row = scan(input)[0]
    const result = await translateOne(row, {}, async ([, prompt]) => {
      if (row.attempts === 1) return '缺少代码标记。'
      const chunks = JSON.parse(prompt.content.split('按顺序翻译以下数组：')[1])
      assert.equal(chunks.length, 2)
      assert.match(chunks[0], /calls ⟦0⟧ then ⟦1⟧/)
      assert.match(chunks[1], /of ⟦2⟧.*the ⟦3⟧ independent/)
      return JSON.stringify([
        '评估流程依次调用⟦0⟧和⟦1⟧获取所需输入，其中包括当前评估步骤的所有中间观测。',
        '无论退出条件如何，均在本地日志中记录⟦3⟧次独立实验中每次' + (bad ? '⟦0⟧' : '⟦2⟧') + '的输出。',
      ])
    }, signal)
    assert.equal(result.ok, !bad, result.reason)
    assert.equal(row.attempts, 2)
    if (!bad) assert.ok(result.text?.includes(tex`\texttt{compute\_score}`))
  }
})

test('内容过滤只影响该段且不重发，其余段落继续，鉴权故障仍中止整篇', async () => {
  const rows = scan('We report the first observation.\n\nWe report the remaining details.')
  let calls = 0
  await translateSegments(rows, { context: {}, concurrency: 1, complete: async () => {
    if (++calls === 1) throw new TranslationError('CONTENT_FILTER', 'server body must not leak')
    return '我们还给出了其余详细信息。'
  } })
  assert.equal(calls, 2)
  assert.deepEqual(rows.map(r => r.status), ['fallback', 'done'])
  assert.match(rows[0].error!, /内容过滤/)
  assert.doesNotMatch(rows[0].error!, /server body/)
  const row = scan('We report the remaining details.')[0]
  await assert.rejects(translateOne(row, {}, async () => {
    throw new TranslationError('AUTH', 'auth failed')
  }, signal), /auth failed/)
  assert.equal(row.attempts, 1)
})
