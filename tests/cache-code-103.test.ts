import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { prepareSegments } from '../src/lib/latex/segments'
import { repairCachedCalls } from '../src/lib/latex/cache-match'
import { restorePayload, toReadable } from '../src/lib/latex/restore'
import { conservativeReview } from '../src/lib/translation-review'
import type { Segment } from '../src/lib/types'

const tex = String.raw
const id = '2605.90263'
const call = tex`\texttt{to\_world(cam, (x, y))}`
const source = tex`\documentclass{article}
\begin{document}
${call} converts a pixel to a world point.

\begin{tabular}{ll}
\texttt{gripper(arm, opening)} & \texttt{image(cam)}, \texttt{camera(cam)} \\
\end{tabular}
\end{document}`
const stored = [
  '⟦0⟧到⟦1⟧世界的(cam, (x, y))⟦2⟧将像素转换为世界点。',
  '⟦0⟧夹爪(臂, 开度)⟦1⟧',
  '⟦0⟧图像(cam)⟦1⟧，⟦2⟧相机(cam)⟦3⟧',
]
function scan(old: Segment[] = []) {
  return prepareSegments(new Map([['main.tex', source]]), old, { id }, 'main.tex').get('main.tex')!
}
function legacy() {
  const rows = scan()
  assert.equal(rows.length, 3)
  return rows.map((s, i) => {
    const restored = restorePayload(stored[i], s.tokens, s.origLatex)
    assert.ok(restored.ok)
    return { ...s, status: 'done' as const, zhPayload: stored[i], attempts: 1, zhLatex: restored.latex,
      zhText: toReadable(stored[i], s.tokens, 'zh') }
  })
}

test('免费重编不吞掉旧稿代码范围内的结果、数值、否定和人工校对', () => {
  const input = tex`\documentclass{article}
\begin{document}
The parameter \texttt{task} is not updated by the model.
\end{document}`
  const sources = new Map([['main.tex', input]])
  const scanOne = (saved: Segment[] = []) => prepareSegments(sources, saved, { id }, 'main.tex').get('main.tex')![0]
  const pristine = scanOne()
  const withToken = (translated: string, reviewed?: boolean) =>
    scanOne([{ ...pristine, attempts: 1, status: 'done', reviewed, zhPayload: translated }])
  for (const value of ['task 不会被该模型更新', '不会被更新的 task', 'task 以后增加了 11 次', '不更新', 'task_v2', '任务，变量不变']) {
    const translated = '参数⟦0⟧' + value + '⟦1⟧。'
    const result = withToken(translated)
    assert.equal(result.zhPayload, translated)
    assert.match(conservativeReview(result) ?? '', /标识符/)
    assert.equal(withToken(translated, true).zhPayload, translated)
  }
  const short = '模型没有更新参数⟦0⟧任务⟦1⟧。'
  const checked = withToken(short, true)
  assert.equal(checked.zhPayload, short)
  assert.equal(checked.reviewed, true)
  assert.equal(conservativeReview(checked), undefined)
  assert.equal(withToken(short).zhPayload, short.replace('任务', 'task'))
})

test('旧稿函数名只在明确的免费修复中按原参数恢复，不改源稿或周围译文', () => {
  const old = legacy(), current = scan(old)
  assert.deepEqual(current.map(r => r.zhPayload), stored)
  assert.equal(repairCachedCalls(old, current), 3)
  assert.equal(current[0].zhLatex, call + '将像素转换为世界点。')
  for (const row of current.slice(1)) {
    assert.equal(row.zhLatex, row.origLatex)
    assert.equal(row.zhPayload, row.payload)
    assert.equal(row.attempts, 1)
  }
  assert.deepEqual(old.map(r => r.zhPayload), stored)
  assert.equal(repairCachedCalls(current, scan(current)), 0)
})

test('函数参数错位、缺标记、额外解释、已有校对和源文件移位一律保留人工核对', () => {
  const old = legacy()
  for (const [i, bad] of [
    [0, stored[0].replace('x, y', 'y, x')], [0, stored[0].replace('cam', '镜头')],
    [0, stored[0].replace('⟦1⟧', '')], [0, stored[0].replace('世界的', 'aDifferentName')],
    [0, stored[0].replace('世界的', '世界的，附带文字')], [1, stored[1] + '表示夹爪'],
    [1, stored[1].replace('开度', '0.9')], [1, stored[1].replace('臂, 开度', '手臂')],
    [2, stored[2].replace('⟦2⟧', '⟦0⟧')], [2, stored[2].replace('图像', 'aNewImage')],
  ] as const) {
    const row = { ...old[i], zhPayload: bad }
    const copy = structuredClone(row)
    assert.equal(repairCachedCalls([row], [copy]), 0, bad)
    assert.deepEqual(copy, row)
  }
  const row = old[0]
  for (const prior of [{ ...row, reviewed: true }, { ...row, start: row.start + 1 },
    { ...row, zhPayload: row.zhPayload + '确认' }, { ...row, origLatex: row.origLatex + ' ' }]) {
    assert.equal(repairCachedCalls([prior], [structuredClone(row)]), 0)
  }
})

test('免费检查只预报，免费重编离线修复并保留恢复原缓存的入口', async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-cached-call-'))
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'no-tex')
  delete process.env.DEEPSEEK_API_KEY
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const calls = t.mock.method(globalThis, 'fetch', async () => { throw new Error('network forbidden') })
  const p = await import('../src/lib/paths')
  const { getSegments, retryPlan, recompileCachedPaper, paperAction } = await import('../src/lib/pipeline')
  assert.equal(p.CACHE_ROOT, dir)
  await fs.mkdir(p.srcDir(id), { recursive: true })
  await fs.writeFile(path.join(p.srcDir(id), 'main.tex'), source)
  const rows = legacy()
  const stamp = '2026-05-20T00:00:00.000Z'
  const state = { id, meta: { id }, createdAt: stamp, updatedAt: stamp, stage: 'degraded',
    segmentTotal: rows.length, segmentDone: rows.length, compileRounds: 0, warnings: [] }
  await fs.writeFile(p.segmentsPath(id), JSON.stringify(rows))
  await fs.writeFile(p.statePath(id), JSON.stringify(state))
  const plan = await retryPlan(id, stamp)
  assert.equal(plan.preserved, 3)
  assert.equal(plan.refresh, true)
  assert.deepEqual((await getSegments(id)).map(row => row.zhPayload), stored)
  const updated = (await recompileCachedPaper(id))!
  assert.equal(updated.stage, 'degraded')
  assert.equal(updated.previousAvailable, true)
  assert.equal((await getSegments(id))[0].zhLatex, call + '将像素转换为世界点。')
  assert.equal((await retryPlan(id, updated.updatedAt)).refresh, false)
  await paperAction(id, 'restore', updated.updatedAt)
  assert.deepEqual((await getSegments(id)).map(row => row.zhPayload), stored)
  assert.equal(calls.mock.callCount(), 0)
})
