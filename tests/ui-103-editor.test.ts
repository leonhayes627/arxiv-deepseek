import assert from 'node:assert/strict'
import test from 'node:test'
import { confirmedReview, guardDraftHistory, validEditInfo } from '../src/components/paper-session'
import type { PaperState } from '../src/lib/types'

const id = 'math/0309136v2', stamp = '2026-01-02T03:04:05.000Z'
const saved: PaperState = { id, meta: { id: 'math/0309136', version: '2' }, createdAt: stamp,
  updatedAt: '2026-01-02T03:04:05.001Z', stage: 'queued', compileOnly: true,
  warnings: [], segmentTotal: 50, segmentDone: 50, compileRounds: 0 }

test('只有同一论文的新保存版本可以关闭草稿，丢失响应、错论文和旧版本都须保留', () => {
  assert.ok(confirmedReview(saved, id, stamp))
  assert.equal(confirmedReview(undefined, id, stamp), false)
  assert.equal(confirmedReview({ ...saved, updatedAt: stamp }, id, stamp), false)
  assert.equal(confirmedReview({ ...saved, updatedAt: '2026-01-02T11:04:05+08:00' }, id, stamp), false)
  assert.equal(confirmedReview({ ...saved, id: '2501.01234' }, id, stamp), false)
  assert.equal(confirmedReview({ ...saved, preview: true }, id, stamp), false)
  assert.equal(confirmedReview({ ...saved, updatedAt: 'invalid' }, id, stamp), false)
})

test('未完整读取校对段落时不能用缺失的内容覆盖原有草稿', () => {
  const info = { original: 'A ⟦0⟧ result.', translation: '结果为 ⟦0⟧。', sourceTag: '1'.repeat(64),
    tokens: [{ kind: '公式', value: 'x=1' }] }
  assert.ok(validEditInfo(info))
  assert.ok(validEditInfo({ ...info, tokens: [] }))
  for (const bad of [undefined, {}, { ...info, tokens: undefined }, { ...info, sourceTag: 'not-a-tag' },
    { ...info, original: undefined }, { ...info, translation: undefined }]) {
    assert.equal(validEditInfo(bad), false)
  }
  assert.equal(validEditInfo({ ...info, tokens: [null as never] }), false)
})

test('浏览器前进或后退时保护草稿，取消离开不改历史，正常锚点和清理后不拦截', () => {
  const navigation = new EventTarget()
  let checks = 0, allow = false
  const release = guardDraftHistory(navigation, () => { checks++; return allow })
  const move = (options = {}) => navigation.dispatchEvent(Object.assign(new Event('navigate', { cancelable: true }),
    { navigationType: 'traverse', destination: { sameDocument: true } }, options))
  assert.equal(move(), false)
  assert.equal(move({ hashChange: true }), true)
  assert.equal(move({ navigationType: 'push' }), true)
  assert.equal(move({ destination: { sameDocument: false } }), true)
  assert.equal(checks, 1)
  allow = true
  assert.equal(move(), true)
  release()
  allow = false
  assert.equal(move(), true)
  assert.equal(checks, 2)
  assert.doesNotThrow(guardDraftHistory(undefined, () => false))
})
