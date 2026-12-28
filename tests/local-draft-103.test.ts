import test from 'node:test'
import assert from 'node:assert/strict'
import { prepareSegments } from '../src/lib/latex/segments'
import { checkedDraft, correctedRows, editInfo, matchDraft } from '../src/lib/corrections'
import { importedDraft } from '../src/lib/correction-draft'
import type { Segment } from '../src/lib/types'

const id = '2402.10983'
const paper = String.raw`\begin{tabular}{ll}
Method & Accuracy \\
Result & Model \\
\end{tabular}`
const scan = (old: Segment[]) => prepareSegments(new Map([['main.tex', paper]]), old, { id }, 'main.tex').get('main.tex')!
const local = scan([]).filter(r => r.zhPayload).slice(0, 2)
function previous(row: Segment) {
  return { ...row, zhPayload: undefined, zhText: row.enText, zhLatex: row.origLatex, localLabel: undefined }
}
function edits() {
  return local.map((row, i) => ({ id: 30 + i, text: i ? '评估准确率' : row.zhPayload!,
    sourceTag: editInfo(previous(row)).sourceTag }))
}

test('导入旧草稿时跳过相同的本地短标签，措辞不同的仍须预览和确认', () => {
  assert.equal(local.length, 2)
  const old = edits(), backup = structuredClone(local)
  assert.ok(local.every(row => row.localLabel && row.attempts === 0))
  assert.throws(() => matchDraft(local, old), /草稿/)
  assert.throws(() => correctedRows(local, old.map((e, i) => ({ ...e, id: local[i].id }))), /草稿/)
  const proof = checkedDraft(local, old)
  assert.equal(proof[0].alreadyPresent, true)
  assert.equal(proof[1].currentSourceTag, editInfo(local[1]).sourceTag)
  const preview = importedDraft(old, proof, new Set(local.map(r => r.id)))
  assert.equal(preview.same, 1)
  assert.equal(preview.rebased, 1)
  assert.deepEqual(preview.items, [{ ...old[1], id: local[1].id, sourceTag: editInfo(local[1]).sourceTag }])
  assert.deepEqual(local, backup)
  const [change] = correctedRows(local, preview.items)
  assert.equal(change.reviewed, true)
  assert.equal(change.zhPayload, old[1].text)
  assert.equal(change.localLabel, undefined)
  assert.throws(() => checkedDraft([change], [old[1]]), /草稿/)
  const next = scan([local[0], change])
  assert.equal(next[0].localLabel, true)
  assert.equal(next[1].localLabel, undefined)
  assert.equal(next[1].zhPayload, old[1].text)
  assert.equal(next[1].reviewed, true)
})

test('旧标签兼容仅适用于无付费和无校对的本地填充，保护历史签名与逐项匹配', () => {
  const [row] = local, [old] = edits()
  for (const change of [{ reviewed: true }, { localLabel: undefined }, { attempts: 1 }, { status: 'fallback' as const },
    { origLatex: 'another label' }, { file: 'another.tex' }, { end: row.end + 2 }]) {
    assert.throws(() => checkedDraft([{ ...row, ...change }], [old]), /草稿/)
  }
  const paid = scan([{ ...row, localLabel: undefined, attempts: 3 }])[0]
  assert.equal(paid.attempts, 3)
  assert.equal(paid.localLabel, undefined)
  assert.throws(() => checkedDraft([paid], [old]), /草稿/)
  const current = { ...old, text: '人工校对', sourceTag: editInfo(row).sourceTag }
  assert.throws(() => checkedDraft(local, [old, current]), /重复|匹配/)
  assert.throws(() => checkedDraft([row], [{ ...old, text: 'invalid unchanged English' }]), /中文/)
  assert.throws(() => checkedDraft([row, { ...row, id: 300 }], [old]), /草稿/)
})

test('导入结果按当前段号检查，空集、损坏响应或错配标签不得污染草稿', () => {
  const rows = edits(), available = new Set([1, 2])
  const ok = [{ id: 1 }, { id: 2 }]
  const accepted = importedDraft(rows, ok, available)
  assert.equal(accepted.items.length, 2)
  assert.equal(accepted.rebased, 0)
  for (const bad of [undefined, [], [{ id: 1 }], [null, { id: 1 }], [{ id: 1 }, { id: 1 }],
    [{ id: 1 }, { id: 3 }], [{ id: 1 }, { id: 2, currentSourceTag: 'stale' }],
    [{ id: 1 }, { id: 2, alreadyPresent: true }]]) {
    assert.throws(() => importedDraft(rows, bad, available), /草稿/)
  }
})
