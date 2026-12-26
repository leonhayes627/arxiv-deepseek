import assert from 'node:assert/strict'
import test from 'node:test'
import { joinCompounds, typesetCompounds } from '../src/lib/pdf-compounds'
import { scanLatex } from '../src/lib/latex/scan'
import { toReadable, restorePayload } from '../src/lib/latex/restore'
import { renderFormula } from '../src/lib/latex/render-math'

function join(tokens: string[], shift: number, gap = .2, height = 6) {
  const words = [...tokens]
  joinCompounds(words, i => {
    const y = i % 2 ? shift : 0
    return { x: i * 12 + gap, y, right: i * 12 + 12, bottom: y + (i % 2 ? height : 10) }
  })
  return words.filter(Boolean).join(' ')
}
const raw = String.raw

test('化学式的下标、分数和电荷依据文字坐标组合并作为一个整体保护', () => {
  const chain = join(['Ln', '2/3', 'Cu', '3', 'Ti', '4', 'O', '12'], 4)
  assert.equal(chain, 'Ln₂⁄₃Cu₃Ti₄O₁₂')
  assert.equal(join(['ACu', '3', 'Ti', '4', 'O', '12'], 4), 'ACu₃Ti₄O₁₂')
  const ion = join(['Cu', '2+'], -1)
  assert.equal(ion, 'Cu²⁺')
  const typeset = typesetCompounds('Properties of ' + chain + ' and ' + ion + '.', s => s)
  assert.equal(typeset, raw`Properties of \(\mathrm{Ln}_{2/3}\mathrm{Cu}_{3}\mathrm{Ti}_{4}\mathrm{O}_{12}\) and \(\mathrm{Cu}^{2+}\).`)
  const row = scanLatex(typeset).segments[0]
  assert.equal(row.payload, 'Properties of ⟦0⟧ and ⟦1⟧.')
  assert.equal(row.tokens.filter(t => t.kind === 'math').length, 2)
  for (const t of row.tokens) assert.doesNotThrow(() => renderFormula(t.raw.slice(2, -2)))
  const out = restorePayload('⟦0⟧和⟦1⟧的性质。', row.tokens)
  assert.ok(out.ok && out.latex?.includes(raw`\mathrm{Cu}_{3}`))
})

test('正常基线、普通词、非相邻数字、未知标记和大幅错位不能合并为化学式', () => {
  const samples = ['Cu', '3', 'Ti', '4']
  assert.equal(join(samples, 0), 'Cu 3 Ti 4')
  assert.equal(join(samples, 4, 5), 'Cu 3 Ti 4')
  assert.equal(join(samples, 4, 0, 10), 'Cu 3 Ti 4')
  assert.equal(join(samples, 10), 'Cu 3 Ti 4')
  assert.equal(join(['At', '10', 'hours'], 4), 'At 10 hours')
  assert.equal(join(['Xx', '4', 'Zz', '2'], 4), 'Xx 4 Zz 2')
  assert.equal(join(['In', '2', 'Table', '5'], 4), 'In 2 Table 5')
  const escape = (text: string) => text.replaceAll('\\', 'BACKSLASH')
  const safe = typesetCompounds('Xx₂O and CaO₃\\input{sample}', escape)
  assert.equal(safe, raw`Xx₂O and \(\mathrm{Ca}\mathrm{O}_{3}\)BACKSLASHinput{sample}`)
})

test('PDF 正文引用的命令名只按原字面显示，不作为排版命令执行', () => {
  const text = raw`Use the \textbackslash{}vertex command to add a new node.`
  const seg = scanLatex(text).segments[0]
  assert.equal(seg.payload, 'Use the ⟦0⟧ command to add a new node.')
  assert.equal(toReadable(seg.payload, seg.tokens, 'en'), raw`Use the \vertex command to add a new node.`)
  const result = restorePayload('用⟦0⟧命令添加一个新结点。', seg.tokens)
  assert.ok(result.ok && result.latex?.includes(raw`\textbackslash{}vertex`))
})
