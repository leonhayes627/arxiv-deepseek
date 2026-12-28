import assert from 'node:assert/strict'
import test from 'node:test'
import { matchLocalScan, repairCachedCalls } from '../src/lib/latex/cache-match'
import { withoutNameEcho } from '../src/lib/latex/identifiers'
import { restorePayload, toReadable } from '../src/lib/latex/restore'
import { prepareSegments } from '../src/lib/latex/segments'
import { translateOne } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

const signal = new AbortController().signal
const declaration = '\\newcommand{\\sensor}{{DeltaProbe}\\xspace}'
const body = 'We calibrated the instrument. \\sensor instead estimates the noise by comparing nearby images.'
const echo = '我们校准了仪器。DeltaProbe⟦0⟧改为比较附近图像来估计噪声。'
const clean = echo.replace('DeltaProbe', '')

function scan(saved: Segment[] = [], head = declaration, text = body) {
  const sources = new Map([['main.tex', '\\documentclass{article}\n' + head + '\n\\begin{document}\n' + text +
    '\n\\end{document}']])
  const [row] = prepareSegments(sources, saved, { id: 'fixture' }, 'main.tex').get('main.tex')!
  return { row, sources }
}

function stored() {
  const row = structuredClone(scan().row)
  row.status = 'done'
  row.attempts = 1
  row.zhPayload = echo
  row.zhLatex = restorePayload(echo, row.tokens, row.origLatex).latex
  row.zhText = toReadable(echo, row.tokens, 'zh')
  return row
}

test('独立的名称宏谓语即使只返回原名和标记也会单句补译', async () => {
  const source = [
    'The previous study measured the sensitivity of the optical system in each room using two independent instruments~⟦0⟧.',
    'The calibration team then recorded the signal at noon~⟦1⟧ and again at dusk~⟦2⟧, keeping the same exposure time for every image.',
    'However, earlier methods remained sensitive to sudden changes in the ambient light~⟦3⟧.',
  ]
  const accepted = [
    '先前的研究用两台独立仪器测量各房间光学系统的灵敏度⟦0⟧。',
    '校准团队随后在正午⟦1⟧和黄昏⟦2⟧分别记录信号，所有图像使用相同的曝光时间。',
    '但早期方法对环境光的突变仍很敏感⟦3⟧。',
  ]
  const tokens: Segment['tokens'] = source.flatMap(s => (s.match(/⟦\d+⟧/g) ?? []).map(m =>
    ({ kind: 'cite' as const, display: '', raw: '\\cite{paper' + m.slice(1, -1) + '}' })))
  tokens.push({ kind: 'cmd', raw: '\\instrument', display: 'DeltaProbe' })
  for (const [tail, zh] of [
    ['⟦4⟧ instead estimates the noise by comparing nearby images.', '⟦4⟧改为比较附近图像来估计噪声。'],
    ['⟦4⟧ performs better than the earlier method under these conditions.', '在这些条件下⟦4⟧优于早期方法。'],
    ['⟦4⟧ turns this signal into a detailed map of light intensity.', '⟦4⟧将这一信号转换为详细的光强图。'],
    ['⟦4⟧ offers a simple way to compare both readings.', '⟦4⟧提供了一种比较两次读数的简便方法。'],
  ]) {
    const full = [...source, tail], payload = full.join(' ')
    const replies = [...accepted, zh]
    for (const missing of [undefined, '⟦4⟧。', 'DeltaProbe⟦4⟧。']) {
      const row: Segment = { id: 1, file: 'main.tex', start: 0, end: payload.length, line: 1, kind: 'para',
        tokens, payload, status: 'pending', attempts: 0 }
      const result = await translateOne(row, {}, async ([, user]) => {
        const request = JSON.parse(user.content.split('按顺序翻译以下数组：')[1])
        assert.deepEqual(request, row.attempts === 1 ? full : [tail])
        return JSON.stringify(row.attempts === 1 ? missing ? [...accepted, missing] : replies : [zh])
      }, signal)
      assert.equal(result.raw, replies.join(''), result.reason)
      assert.equal(row.attempts, missing ? 2 : 1)
    }
  }
})

test('仅当本次主文件直接声明唯一名称时，译文保留宏并去除相邻重复名称', async () => {
  for (const head of [declaration, '\\newcommand{\\sensor}{DeltaProbe}']) {
    const { row } = scan([], head)
    const result = await translateOne(row, {}, async () => echo, signal)
    assert.equal(result.raw, clean)
    assert.equal(result.text, '我们校准了仪器。\\sensor 改为比较附近图像来估计噪声。')
    assert.equal(toReadable(result.raw!, row.tokens, 'zh'), echo.replace('⟦0⟧', ''))
    assert.equal(row.attempts, 1)
  }
})

test('旧稿只在显式本地修复时去重，再次扫描及对账保持一致', () => {
  const old = stored()
  const { row, sources } = scan([old])
  assert.equal(row.zhPayload, echo)
  assert.equal(repairCachedCalls([old], [row]), 1)
  assert.equal(old.zhPayload, echo)
  assert.equal(row.zhPayload, clean)
  assert.equal(row.attempts, old.attempts)
  assert.equal(row.zhText, echo.replace('⟦0⟧', ''))
  assert.equal(matchLocalScan([old], [row], sources), undefined)
  assert.deepEqual(matchLocalScan([old], [row], sources, true), { added: 0, removed: 0 })
  assert.equal(matchLocalScan([old], [{ ...row, zhPayload: clean + '额外内容' }], sources, true), undefined)
  const next = scan([row]).row
  assert.equal(next.zhPayload, clean)
  assert.equal(repairCachedCalls([row], [next]), 0)
})

test('宏冲突、别名、重复原文、边界不明、旧稿改动及人工校对均不动', () => {
  const old = stored()
  const { row } = scan([old])
  for (const head of [
    declaration + '\n\\renewcommand{\\sensor}{DeltaProbe}',
    declaration + '\n\\renewcommand%\n{\\sensor}{OtherName}',
    declaration + '\n\\expandafter\\def\\csname sensor\\endcsname{OtherName}',
    declaration + '\n\\let\\sensor\\other',
    '\\newcommand{\\alias}{DeltaProbe}\n\\newcommand{\\sensor}{\\alias}',
    '\\iffalse\n' + declaration + '\n\\fi',
    '\\newcommand{\\other}{\n' + declaration + '\n}',
  ]) assert.equal(withoutNameEcho(scan([], head).row, echo), undefined)
  for (const text of [body + ' The name is DeltaProbe.', body + ' We also compare \\sensor.']) {
    assert.equal(withoutNameEcho(scan([], declaration, text).row, echo), undefined)
  }
  for (const value of [echo.replace('。Delta', '且Delta'), echo.replace('Probe⟦', 'Probe 版本⟦'),
    echo.replace('Probe⟦', 'Probe2⟦'), echo.replace('⟦0⟧', '⟦0⟧⟦0⟧'), echo + '另见 DeltaProbe。']) {
    assert.equal(withoutNameEcho(row, value), undefined)
  }
  for (const candidate of [structuredClone(row), { ...row, reviewed: true }, { ...row, tokens: [{ ...row.tokens[0] }] }]) {
    assert.equal(repairCachedCalls([old], [candidate]), 0)
    assert.equal(candidate.zhPayload, echo)
  }
  for (const prior of [{ ...old, reviewed: true }, { ...old, start: 99 },
    { ...old, tokens: [{ ...old.tokens[0], display: 'Changed' }] }]) {
    assert.equal(repairCachedCalls([prior], [row]), 0)
    assert.equal(row.zhPayload, echo)
  }
})
