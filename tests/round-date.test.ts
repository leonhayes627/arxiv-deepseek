import assert from 'node:assert/strict'
import test from 'node:test'
import { valueProblem, dataProblem } from '../src/lib/translation-values'

test('英文同月日程转为中文时绑定起止日期、月份和年份', () => {
  for (const source of ['22 to 25 November 2026', '22nd through 25th November 2026', 'Nov. 22–25, 2026', 'November 22--25 2026']) {
    for (const answer of ['2026年11月22日至25日', '2026 年 11 月 22 到 11 月 25 日', '2026 年十一月22—25日']) {
      assert.equal(valueProblem(source, answer, []), undefined, source + ' → ' + answer)
    }
    for (const wrong of ['2026年11月25至22日', '2026年12月22至25日', '2026年11月22日至24日', '2025年11月22日至25日']) {
      assert.ok(valueProblem(source, wrong, []), wrong)
    }
  }
  assert.ok(valueProblem('24 May and 18 June', '5月18日与6月24日', []))
})

test('采样参数的连字符不会给后面的数值加负号，实际正负号继续受保护', () => {
  const tokens = ['$k$', '\\(p\\)'].map(raw => ({ raw, kind: 'math' as const, display: raw }))
  const source = 'Sample with top-⟦0⟧ 20 and top-⟦1⟧ 0.95.'
  const target = '采用 top-⟦0⟧ 为 20、top-⟦1⟧ 为 0.95 的采样策略。'
  assert.equal(dataProblem(source, target, tokens), undefined)
  assert.ok(valueProblem(source, target.replace('20', '-20'), tokens))
  assert.ok(valueProblem(source, target.replace('0.95', '0.59'), tokens))
  assert.ok(valueProblem('⟦0⟧ -20', '⟦0⟧ 20', tokens))
})

test('括号内条件时限可重述原单位，不能改成秒或移到其他数字上', () => {
  const source = 'Limit of 30 minutes (45 in the first 20 trials).'
  assert.equal(dataProblem(source, '限时 30 分钟（前 20 次试验为 45 分钟）。', []), undefined)
  for (const wrong of ['30 分钟（前 20 次为 45 秒）', '30 分钟（前 20 分钟为 45 次）', '30 秒（前 20 次为 45 分钟）']) {
    assert.ok(valueProblem(source, wrong, []))
  }
  assert.ok(valueProblem('30 minutes (45 trials)', '30 分钟（45 分钟）', []))
})
