import assert from 'node:assert/strict'
import test from 'node:test'
import { correctedRows, editInfo, matchDraft } from '../src/lib/corrections'
import { assembleWithMap } from '../src/lib/latex/assemble'
import { codeLabel } from '../src/lib/latex/identifiers'
import { literalLabel, prepareSegments } from '../src/lib/latex/segments'
import { translateOne, translateSegments } from '../src/lib/translate'
import { changedCodeCall, conservativeReview } from '../src/lib/translation-review'
import type { Segment } from '../src/lib/types'

const signal = new AbortController().signal
function scan(source: string, old: Segment[] = []) {
  return prepareSegments(new Map([['paper.tex', source]]), old, { id: 'test' }, 'paper.tex').get('paper.tex')!
}
const code = '\\texttt{locate\\_box(cam, at=(x, y))}'
const table = '\\begin{tabular}{ll}\n' + code + ' & Returns a bounding box. \\\\\n\\end{tabular}'
function legacy() {
  const [row] = scan(table)
  return { ...row, zhPayload: '⟦0⟧定位⟦1⟧框(cam, at=(x, y))⟦2⟧', zhLatex: '\\texttt{定位\\_框(cam, at=(x, y))}' }
}

test('表格中的完整调用无需请求，普通说明与混合正文仍被扫描', async () => {
  for (const raw of [code, '\\texttt{poll(sensor, \\dots)}', '\\texttt{run(..., dry\\_run=True)}',
    '\\texttt{load(mode=\\textquotesingle fast\\textquotesingle)}', '\\texttt{read(cam)}, \\texttt{count()}']) {
    assert.equal(codeLabel(raw, true), true, raw)
    const [row] = scan(table.replace(code, raw))
    row.status = 'pending'
    await translateSegments([row], { context: {}, complete: async () => assert.fail('纯代码不应调用模型') })
    assert.equal(row.attempts, 0)
    assert.equal(row.status, 'done')
  }
  assert.equal(literalLabel('para', '\\texttt{camera(x)}'), false)
  for (const raw of [code + ' returns a result.', '\\texttt{select(the nearest candidate)}',
    '\\texttt{read (the file)}', '\\texttt{choose(blue or red)}', '\\texttt{invalid(x, (y, z)}',
    '\\texttt{call(\\ref{fig:x})}', '\\texttt{cost(\\$50)}']) assert.equal(codeLabel(raw, true), false, raw)
  const [row] = scan('The procedure calls ' + code + ' before detection.')
  assert.equal(row.status, 'pending')
  const result = await translateOne(row, {}, async ([, prompt]) => {
    assert.match(prompt.content, /The procedure calls ⟦0⟧ before detection\./)
    return row.attempts === 1 ? '该流程在检测前调用locate_box(cam, at=(y, x))。' : '该流程在检测前调用⟦0⟧。'
  }, signal)
  assert.equal(row.attempts, 2)
  assert.equal(result.text, '该流程在检测前调用' + code + '。')
})

test('模型同时写出代码与标记时只合并紧邻的唯一原名，不截短代码与路径', async () => {
  for (const name of ['read_sensor', 'locate_box(cam, at=(x, y))']) {
    const command = '\\texttt{' + name.replaceAll('_', '\\_') + '}'
    for (const reply of [name, name + '⟦0⟧', '⟦0⟧ ' + name, '⟦0⟧']) {
      const [row] = scan('Our tool calls ' + command + ' before detection.')
      const answer = await translateOne(row, {}, async () => '工具在检测前调用' + reply + '。', signal)
      assert.equal(answer.text, '工具在检测前调用' + command + '。', reply)
      assert.equal(row.attempts, 1)
    }
  }
  for (const answer of ['工具调用lib/read_sensor。', '工具调用read_sensor_v2。', '工具调用read_sensor和read_sensor。']) {
    const [row] = scan('Our tool calls \\texttt{read\\_sensor} before detection.')
    assert.equal((await translateOne(row, {}, async () => answer, signal)).ok, false)
    assert.equal(row.attempts, 2)
  }
})

test('历史调用仅显示提示，用户确认后可原样恢复并通过再次扫描和排版', () => {
  const row = legacy()
  const before = structuredClone(row)
  assert.equal(changedCodeCall(row), true)
  assert.match(conservativeReview(row)!, /函数名/)
  assert.equal(scan(table, [row])[0].zhPayload, row.zhPayload)
  const info = editInfo(row)
  assert.equal(info.restoreCode, true)
  const draft = { id: row.id, text: info.original, sourceTag: info.sourceTag }
  const [remapped] = matchDraft([{ ...row, id: 9 }], [draft])
  assert.equal(remapped.id, 9)
  const [fixed] = correctedRows([row], [draft])
  assert.equal(fixed.zhLatex, code)
  assert.equal(fixed.reviewed, true)
  assert.equal(conservativeReview(fixed), undefined)
  assert.equal(editInfo(fixed).restoreCode, undefined)
  assert.throws(() => correctedRows([fixed], [draft]), /草稿/)
  const [rebuilt] = scan(table, [fixed])
  assert.equal(rebuilt.reviewed, true)
  assert.equal(rebuilt.zhPayload, row.payload)
  assert.equal(assembleWithMap(table, [rebuilt]).text, table)
  assert.deepEqual(row, before)
})

test('不提供覆盖已校对内容、附加中文解释或混合正文的入口，不信任客户端声明', () => {
  const row = legacy()
  const [para] = scan('We call ' + code + ' before detection.')
  const mixed = { ...para, status: 'done' as const, zhPayload: '在检测前调用' + row.zhPayload + '。' }
  assert.match(conservativeReview(mixed)!, /核对/)
  for (const item of [{ ...row, reviewed: true }, { ...row, zhPayload: row.payload + '，用于定位。' },
    { ...row, zhPayload: row.payload.replace(', ', ',') }, { ...row, origLatex: code.replace('box', 'frame') }, mixed]) {
    assert.equal(editInfo(item).restoreCode, undefined)
    assert.throws(() => correctedRows([item], [{ id: item.id, text: item.payload, restoreCode: true }]))
  }
  assert.equal(conservativeReview({ ...row, reviewed: true }), undefined)
  for (const text of [row.payload.replace('box', 'frame'), row.payload.replace('x, y', 'y, x'),
    row.payload.replace('⟦1⟧', ''), row.payload + ' ', code, 'locate_box(cam, at=(x, y))']) {
    assert.throws(() => correctedRows([row], [{ id: row.id, text, restoreCode: true }]))
  }
})
