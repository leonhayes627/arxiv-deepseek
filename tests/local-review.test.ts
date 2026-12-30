
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { correctedRows, editInfo, matchDraft } from '../src/lib/corrections'
import { prepareSegments } from '../src/lib/latex/segments'
import { restorePayload } from '../src/lib/latex/restore'
import { repairTranslations } from '../src/lib/latex/repair'
import { needsReview, paperStatus } from '../src/lib/labels'
import type { PaperState, Segment } from '../src/lib/types'

const source = String.raw`\documentclass{article}
\title{A paper title}
\begin{document}
\maketitle
\section{Introduction}
The model compares 16 samples of $x$ and $y$.

A short example finishes here.
\end{document}`

function seed(text = source) {
  const rows = prepareSegments(new Map([['main.tex', text]]), [], { id: '2501.12345' }, 'main.tex').get('main.tex')!
  for (const row of rows) {
    const zh = row.kind === 'title' ? '旧标题' : row.kind === 'heading' ? '引言' : '已有译文。'
    if (row.tokens.length) Object.assign(row, { status: 'fallback', zhText: row.enText, zhLatex: row.origLatex, error: '漏译' })
    else Object.assign(row, { status: 'done', zhPayload: zh, zhLatex: zh, zhText: zh })
  }
  return rows
}

test('排查中途发现驱动字体或磁盘错误，停止分段回退，原有译文和状态保持不变', async () => {
  for (const kind of ['font-map', 'disk-full'] as const) {
    const rows = seed()
    const original = structuredClone(rows)
    let calls = 0
    const result = await repairTranslations(rows, async () => {
      const ok = ++calls === 1
      return { ok, rounds: 1, log: '', errors: ok ? [] : [{ kind, message: '环境不可用' }] }
    })
    assert.equal(calls, 2)
    assert.equal(result.errors[0]?.kind, kind)
    assert.deepEqual(rows, original)
  }
})

test('离线校对检查原有数值、公式与标记，拒绝非法或重复的段落且不修改旧对象', () => {
  const rows = seed()
  const old = structuredClone(rows)
  const row = rows.find(r => r.status === 'fallback')!
  assert.equal(editInfo(row).tokens.length, 2)
  const id = row.id
  const text = '模型比较了⟦0⟧和⟦1⟧的 16 个样本。'
  const [checked] = correctedRows(rows, [{ id, text }])
  assert.equal(checked.zhLatex, '模型比较了$x$和$y$的 16 个样本。')
  assert.equal(checked.status, 'done')
  assert.equal(checked.reviewed, true)
  assert.equal(checked.error, undefined)
  for (const value of ['中文 16。', '中文⟦0⟧和⟦0⟧ 16。', '中文⟦1⟧和⟦0⟧ 16。', '中文⟦0⟧和⟦1⟧ 17。',
    text + '\\input{anything}', text + '\n下一段', row.payload, '', 32]) {
    assert.throws(() => correctedRows(rows, [{ id, text: value }]), (error: any) => error.invalidId === id)
  }
  assert.throws(() => correctedRows(rows, [{ id: -1, text }]))
  assert.throws(() => correctedRows(rows, [{ id, text }, { id, text }]))
  assert.deepEqual(rows, old)
  const next = prepareSegments(new Map([['main.tex', source]]), [...rows.filter(r => r.id !== id), checked],
    { id: '2501.12345' }, 'main.tex').get('main.tex')!
  assert.equal(next.find(r => r.id === id)?.zhLatex, checked.zhLatex)
  assert.equal(next.find(r => r.id === id)?.reviewed, true)
})

test('回填不删除公式间的正负号、比较符、括号数值与标识符，标记不接受前导零', () => {
  const row = seed().find(s => s.status === 'fallback')!
  const content = '要求⟦0⟧ > ⟦1⟧，共比较 16 个样本。'
  const fixed = correctedRows([row], [{ id: row.id, text: content }])[0]
  assert.equal(fixed.zhLatex, '要求$x$ > $y$，共比较 16 个样本。')
  assert.equal(restorePayload('要求⟦0⟧ - 3 至 ⟦1⟧ + 4。', row.tokens).latex, '要求$x$ - 3 至 $y$ + 4。')
  assert.equal(restorePayload('参考[数据](73)以及 __init__。', []).latex, '参考[数据](73)以及 \\_\\_init\\_\\_。')
  const file = prepareSegments(new Map([['a.tex', 'The code is in \\texttt{foo.py}.']]), [], { id: 'test' }, 'a.tex').get('a.tex')![0]
  file.status = 'fallback'
  for (const text of ['参阅⟦00⟧other.py⟦1⟧。', '参阅⟦0⟧other.py⟦1⟧。']) {
    assert.throws(() => correctedRows([file], [{ id: file.id, text }]), /编号标记|标识符/)
  }
})

test('离线校对服务拒绝旧窗口、跨域和预览，先验证再提交，成批操作支持恢复和零接口请求', { timeout: 30_000 }, async t => {
  const parent = await fs.realpath(os.tmpdir())
  const root = await fs.mkdtemp(path.join(parent, 'arxiv-corrections-'))
  process.env.ARXIV_CACHE_ROOT = root
  process.env.ARXIV_PDFTEX_ROOT = path.join(root, 'without-tex')
  delete process.env.DEEPSEEK_API_KEY
  t.after(async () => {
    if (path.dirname(root) === parent && path.basename(root).startsWith('arxiv-corrections-')) {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const mock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline only') })
  const id = '2501.12345', stamp = '2025-02-01T00:00:00.000Z'
  const ctx = { params: Promise.resolve({ id }) }
  const p = await import('../src/lib/paths')
  const api = await import('../src/app/api/papers/[id]/segments/route')
  const { activeJobCount, getState, getSegments, paperAction } = await import('../src/lib/pipeline')
  assert.equal(p.CACHE_ROOT, root)
  const rows: Segment[] = JSON.parse(JSON.stringify(seed()))
  const state: PaperState = {
    id, meta: { id, title: 'A paper title', titleZh: '旧标题' }, stage: 'done', pdfPath: 'paper.pdf', fallbackCount: 1,
    segmentTotal: rows.length, segmentDone: rows.length, warnings: [], compileRounds: 0, createdAt: stamp, updatedAt: stamp,
    usage: { requests: 5, promptTokens: 100, completionTokens: 25 },
  }
  const oldPdf = '%PDF-original-sample'
  const file = path.join(p.srcDir(id), 'main.tex')
  await fs.mkdir(p.srcDir(id), { recursive: true })
  await fs.writeFile(file, source)
  await fs.writeFile(p.statePath(id), JSON.stringify(state))
  await fs.writeFile(p.segmentsPath(id), JSON.stringify(rows))
  await fs.writeFile(p.pdfPath(id), oldPdf)
  const url = 'http://localhost/api/papers/' + id + '/segments'
  const selected = rows.find(r => r.status === 'fallback')!
  const edit = { id: selected.id, text: '模型比较了⟦0⟧和⟦1⟧的 16 个样本。' }
  const body = { action: 'apply', updatedAt: stamp, edits: [{ id: rows[0].id, text: '校对后的标题' }, edit] }
  const post = (payload: object, origin = 'http://localhost') =>
    api.POST(new Request(url, { method: 'POST', headers: { origin, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }), ctx)
  const read = await api.GET(new Request(url + '?edit=' + selected.id + '&updatedAt=' + stamp), ctx)
  assert.equal((await read.json()).translation, selected.payload)
  // A TXT within the advertised 4 MiB import limit used to be rejected by
  // the route as soon as the UTF-8 JSON representation reached 256 KiB.
  const { writeDraft, readDraft } = await import('../src/lib/correction-draft')
  const largeText = '中文校对。'.repeat(18_000)
  const largeDraft = writeDraft(id, stamp, [{
    position: 1, id: rows[0].id, sourceTag: editInfo(rows[0]).sourceTag, original: rows[0].payload, text: largeText,
  }])
  const largeEdits = readDraft(id, largeDraft)
  assert.ok(Buffer.byteLength(JSON.stringify(largeEdits)) > 256 * 1024)
  for (const action of ['draft', 'check']) {
    const response = await post({ action, updatedAt: stamp, edits: largeEdits })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).checked[0].zh, largeText)
  }
  assert.deepEqual(await getSegments(id), rows)
  const list = (revision: string) => api.GET(new Request(url + '?updatedAt=' + encodeURIComponent(revision)), ctx)
  const initial = await (await list(stamp)).json()
  assert.equal(initial.updatedAt, stamp)
  assert.ok(initial.segments.some((row: Segment) => row.id === selected.id))
  async function expectConflict(response: Response, revision: string) {
    assert.equal(response.status, 409)
    const conflict = await response.json()
    assert.equal(conflict.code, 'STALE_REVIEW')
    assert.equal(conflict.state.updatedAt, revision)
    assert.ok(!('segments' in conflict))
  }
  await expectConflict(await list('old'), stamp)
  await expectConflict(await api.GET(new Request(url + '?edit=0&updatedAt=old'), ctx), stamp)
  // A second tab replaces the revision after the initial check but before
  // rendering completes. The old list must never be labelled as current.
  const newer = '2025-02-01T00:00:01.000Z'
  const readFile = fs.readFile
  const duringRead = t.mock.method(fs, 'readFile', async (...args: Parameters<typeof readFile>) => {
    if (args[0] === p.segmentsPath(id)) {
      await fs.writeFile(p.statePath(id), JSON.stringify({ ...state, updatedAt: newer }))
    }
    return readFile(...args)
  })
  try {
    await expectConflict(await list(stamp), newer)
  } finally {
    duringRead.mock.restore()
    await fs.writeFile(p.statePath(id), JSON.stringify(state))
  }
  assert.equal((await post(body, 'https://other.example')).status, 403)
  await expectConflict(await post({ ...body, updatedAt: 'old' }), stamp)
  assert.equal((await post({ ...body, edits: [{ ...edit, text: '缺少公式。' }] })).status, 400)
  assert.equal((await post({ ...body, action: 'check' })).status, 200)
  await fs.writeFile(file, '% shifted\n' + source)
  assert.equal((await post(body)).status, 409)
  assert.deepEqual(await getState(id), state)
  assert.deepEqual(await getSegments(id), rows)
  await fs.writeFile(file, source)
  assert.equal((await post(body)).status, 200)
  for (let i = 0; i < 500 && activeJobCount(); i++) await delay(15)
  assert.equal(activeJobCount(), 0)
  const saved = (await getState(id))!
  assert.equal(saved.stage, 'degraded')
  assert.equal(saved.meta.titleZh, '校对后的标题')
  assert.equal(saved.previousAvailable, true)
  assert.equal(saved.fallbackCount, 0)
  assert.deepEqual(saved.usage, state.usage)
  assert.equal((await getSegments(id)).filter(s => s.reviewed).length, 2)
  await expectConflict(await list(stamp), saved.updatedAt)
  await expectConflict(await post(body), saved.updatedAt)
  await paperAction(id, 'restore', saved.updatedAt)
  const restored = (await getState(id))!
  await expectConflict(await list(saved.updatedAt), restored.updatedAt)
  await expectConflict(await post({ ...body, updatedAt: saved.updatedAt }), restored.updatedAt)
  assert.equal((await (await list(restored.updatedAt)).json()).updatedAt, restored.updatedAt)
  assert.equal(activeJobCount(), 0)
  assert.deepEqual(await getSegments(id), rows)
  assert.equal((await getState(id))?.meta.titleZh, '旧标题')
  assert.equal(await fs.readFile(p.pdfPath(id), 'utf8'), oldPdf)
  const preview = 'preview-' + id
  await fs.mkdir(p.paperDir(preview), { recursive: true })
  await fs.writeFile(p.statePath(preview), JSON.stringify({ ...state, id: preview, preview: true }))
  const rejected = await api.GET(new Request(url + '?edit=0&updatedAt=' + stamp), { params: Promise.resolve({ id: preview }) })
  assert.equal(rejected.status, 409)
  assert.equal(mock.mock.callCount(), 0)
})

test('依赖临时恢复后重试完整译文，不把未验证的末段误判成排版失败', async () => {
  const rows: Segment[] = seed().filter(r => r.status === 'done')
  const result = await repairTranslations(rows, async () => ({ ok: true, errors: [], log: '', rounds: 1 }))
  assert.ok(result.ok && rows.every(r => r.status === 'done'))
  const last = rows.at(-1)!
  const repaired = await repairTranslations(rows, async () => ({ ok: last.zhLatex === last.origLatex, errors: [], log: '', rounds: 1 }))
  assert.ok(repaired.ok)
  assert.deepEqual(rows.filter(r => r.status === 'fallback'), [last])
  const state = { stage: 'done', pdfFallbackCount: 1 } as PaperState
  assert.equal(needsReview(state), true)
  assert.match(paperStatus(state), /PDF 中保留原文 1 段/)
  assert.doesNotMatch(paperStatus(state), /补译/)
})

test('校对草稿只匹配本论文和相同的段落、标记与旧译文，文件内的原文不参与写入', async () => {
  const { writeDraft, readDraft } = await import('../src/lib/correction-draft')
  const rows = seed()
  const original = structuredClone(rows)
  const row = rows.find(r => r.status === 'fallback')!
  const second = rows.find(r => r.kind === 'title')!
  const paper = 'hep-th/9901001v2'
  const inputs = [row, second].map((r, i) => ({
    position: i + 1, id: r.id, original: r.enText || r.payload, sourceTag: editInfo(r).sourceTag,
    text: i ? '校对后的研究标题' : '模型比较了⟦0⟧和⟦1⟧的 16 个样本。',
  }))
  const raw = writeDraft(paper, '2026-03-13T22:00:00Z', inputs)
  const expected = inputs.map(({ id, text, sourceTag }) => ({ id, text, sourceTag }))
  const edits = readDraft(paper, raw)
  assert.deepEqual(edits, expected)
  assert.deepEqual(readDraft(paper, raw.slice(1).replaceAll('\r\n', '\n')), expected)
  assert.deepEqual(readDraft(paper, raw.replace(inputs[0].original, 'An edited English preview')), expected)
  assert.deepEqual(correctedRows(rows, edits).map(r => r.zhPayload), inputs.map(i => i.text))
  for (const badId of ['hep-th/9901001', 'hep-th/9901001v1', 'pdf-' + paper]) {
    assert.throws(() => readDraft(badId, raw), /不匹配/)
  }
  assert.throws(() => readDraft(paper, writeDraft(paper, 'today', [inputs[0], inputs[0]])), /重复/)
  assert.throws(() => readDraft(paper, raw.replace('草稿格式 2', '草稿格式 3')), /格式/)
  assert.throws(() => readDraft(paper, raw.replace(inputs[0].sourceTag, '')), /格式/)
  assert.throws(() => readDraft(paper, raw + 'extra row'), /格式/)
  assert.throws(() => readDraft(paper, raw + ' '.repeat(4 * 1024 * 1024)), /过大/)
  assert.throws(() => readDraft(paper, raw + '字'.repeat(1_400_000)), /过大/)
  const shifted = rows.map(r => ({ ...r, id: r.id + 1 }))
  assert.deepEqual(matchDraft(shifted, edits).map(e => e.id), inputs.map(e => e.id + 1))
  assert.throws(() => matchDraft([...rows, { ...row, id: 1000 }], edits), /不一致/)
  assert.throws(() => matchDraft(rows, [{ id: row.id, text: edits[0].text }]), /不一致/)
  assert.throws(() => correctedRows(rows, matchDraft(rows, [edits[0], edits[0]])), /重复/)
  const changed = structuredClone(rows)
  changed.find(r => r.id === row.id)!.tokens[0].raw = '$z$'
  assert.throws(() => matchDraft(changed, edits), /不一致/)
  assert.throws(() => correctedRows(changed, edits), /标记或已有译文/)
  assert.throws(() => correctedRows([{ ...row, zhPayload: '这段已被修改。' }], [edits[0]]), /标记或已有译文/)
  assert.throws(() => correctedRows(rows, readDraft(paper, raw.replace('16 个', '17 个'))))
  const multiline = inputs[0].text + '\n\n第 2 段 · 编号 9\n校验 a\n译文　换行。'
  const full = writeDraft(paper, 'today', [{ ...inputs[0], text: multiline }])
  assert.equal(readDraft(paper, full)[0].text, multiline)
  assert.throws(() => correctedRows(rows, readDraft(paper, full)), /单段/)
  assert.deepEqual(rows, original)
})
