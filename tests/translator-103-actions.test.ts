import test from 'node:test'
import assert from 'node:assert/strict'
import { prepareSegments } from '../src/lib/latex/segments'
import { taskLabels } from '../src/lib/translation-actions'
import { translateSegments } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

function scan(body: string, cache: Segment[] = []) {
  const source = '\\documentclass{article}\n\\begin{document}\n' + body + '\n\\end{document}'
  return prepareSegments(new Map([['main.tex', source]]), cache, { id: 'test' }, 'main.tex').get('main.tex')!
}

function legacy(body: string): Segment[] {
  return scan(body).map(r => ({ ...r, status: 'done', attempts: 0,
    zhText: r.enText, zhLatex: r.origLatex, zhPayload: undefined }))
}

const grid = String.raw`\begin{tabular}{llp{.3\linewidth}}
  \toprule
  Robot & Task & Observation \\
  \midrule
  Arm & Pour milk & OK \\
  Arm & Make lunch & OK \\
  Arm & Fold a towel & OK \\
  Arm & Draw & OK \\
  Arm & Open & OK \\
  \bottomrule
\end{tabular}`

test('有明确 Task 列和同列任务时，新旧扫描均在本地补齐，不提交请求', async () => {
  const cache = legacy(grid)
  for (const rows of [scan(grid), scan(grid, cache)]) {
    let calls = 0
    await translateSegments(rows, { context: {}, complete: async () => { calls++; throw Error('意外的请求') } })
    assert.equal(calls, 0)
    for (const [en, zh] of [['Pour milk', '倒牛奶'], ['Make lunch', '做午餐'], ['Fold a towel', '折叠毛巾'], ['Draw', '绘画']]) {
      const row = rows.find(r => r.payload === en)!
      assert.deepEqual([row.status, row.attempts, row.zhText], ['done', 0, zh])
    }
    const open = rows.find(r => r.payload === 'Open')!
    assert.equal(open.zhText, 'Open')
    assert.equal(open.zhPayload, undefined)
  }
  assert.ok(cache.every(r => r.zhPayload === undefined))
})

test('已有译文与人工确认保留原样，反复扫描也不会改动', () => {
  const cache = legacy(grid)
  Object.assign(cache.find(r => r.payload === 'Pour milk')!, {
    zhPayload: '倾倒牛奶', zhText: '倾倒牛奶', zhLatex: '倾倒牛奶', attempts: 1,
  })
  Object.assign(cache.find(r => r.payload === 'Fold a towel')!, {
    zhPayload: '把毛巾折好', zhText: '把毛巾折好', zhLatex: '把毛巾折好', reviewed: true,
  })
  cache.find(r => r.payload === 'Make lunch')!.reviewed = true
  const rows = scan(grid, scan(grid, cache))
  assert.equal(rows.find(r => r.payload === 'Pour milk')!.zhPayload, '倾倒牛奶')
  const towel = rows.find(r => r.payload === 'Fold a towel')!
  assert.deepEqual([towel.zhPayload, towel.reviewed], ['把毛巾折好', true])
  const lunch = rows.find(r => r.payload === 'Make lunch')!
  assert.deepEqual([lunch.zhPayload, lunch.reviewed], [undefined, true])
})

test('缺少表头证据的旧版短动作只提示，不自动改写，代码和名称照旧', () => {
  const body = String.raw`\begin{tabular}{ll}
    Scene & Label \\
    Arm & Pour water \\
    Arm & OpenAI \\
    Arm & Press Start \\
    Arm & \texttt{pour\_water} \\
  \end{tabular}`
  const rows = scan(body, legacy(body))
  const stale = rows.find(r => r.payload === 'Pour water')!
  assert.equal(stale.status, 'pending')
  assert.match(stale.error ?? '', /旧版.*原文/)
  assert.equal(stale.attempts, 0)
  assert.equal(stale.zhPayload, undefined)
  assert.equal(rows.filter(r => r.error || r.status === 'pending').length, 1)
  assert.ok(rows.some(r => r.origLatex?.includes('texttt') && r.zhLatex === r.origLatex))
})

test('错位、跨列、嵌套、重名、命令、相邻表格或单项证据不足时不填入任务译名', () => {
  const unrelated = grid.replace('Robot & Task', 'Task & Model')
  const malformed = [
    unrelated, grid.replace('Robot & Task', 'Task & Task'), grid.replace('llp', 'lp'),
    grid.replace('Arm & Open & OK', 'Arm & Open'), grid.replace('Arm & Draw', 'Arm & & Draw'),
    grid.replace('Arm & Open', '\\multicolumn{2}{l}{Arm}'),
    grid.replace('Arm & Open', '\\multirow{2}{*}{Arm} & Open'),
    grid.replace('Arm & Open', 'Arm & \\texttt{open}'),
    grid.replace('Arm & Draw', 'Arm & ' + grid),
    grid.replace(/Make lunch|Fold a towel/g, 'Pour milk'),
    grid.replace('Arm & Pour milk', 'Arm & Pour\\&milk'),
    '\\begin{verbatim}\n' + grid + '\n\\end{verbatim}',
  ]
  for (const candidate of malformed) assert.equal(taskLabels(candidate).size, 0)
  const adjacent = unrelated + '\n' + grid + '\n' + unrelated
  const labels = taskLabels(adjacent)
  assert.equal(labels.size, 4)
  assert.ok([...labels.keys()].every(pos => pos > unrelated.length && pos < unrelated.length + grid.length))
  assert.equal(labels.get(adjacent.indexOf('Pour milk', unrelated.length)), '倒牛奶')
})
