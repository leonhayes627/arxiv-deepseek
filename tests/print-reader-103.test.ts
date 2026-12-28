import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import PaperView, { PendingReaderText } from '../src/components/PaperView'
import { SettingsProvider } from '../src/components/TranslationSettings'
import { fitReaderMath, printRow } from '../src/components/reader-print'
import type { ReaderSegment } from '../src/components/reader-state'
import { renderFormula } from '../src/lib/latex/render-math'
import type { PaperState, PublicSettings } from '../src/lib/types'

function inject(t: TestContext, name: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { value, configurable: true })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous)
    else Reflect.deleteProperty(globalThis, name)
  })
}

const title: ReaderSegment = { id: 1, kind: 'title', status: 'done',
  en: 'Efficient $\\alpha$-sparse estimates in $O(n^2)$ time', zh: '使用 $O(n^2)$ 时间的 $\\alpha$ 稀疏估计' }

test('中文正文的未译段保留英文、公式及编号，对照模式不重复原文', t => {
  inject(t, 'React', React)
  const row: ReaderSegment = { ...title, kind: 'para', zh: null, status: 'pending',
    en: 'Still pending $a_i \\leq b_i$ and $x^2$.', equation: '(A.1)' }
  const render = (onlyZh: boolean) => renderToStaticMarkup(React.createElement(PendingReaderText, { row, onlyZh }))
  const zh = render(true)
  assert.equal(zh.match(/class="katex"/g)?.length, 2)
  assert.match(zh, /Still pending/)
  assert.match(zh, /equation-number">\(A\.1\)/)
  assert.doesNotMatch(zh, /\\leq|\$|math-fail/)
  for (const view of [zh, render(false)]) assert.equal(view.match(/尚未翻译/g)?.length, 1)
  assert.doesNotMatch(render(false), /Still pending|katex|equation-number/)
})

test('阅读器页首中英文题名都排版公式，保留作者和单语题名', t => {
  inject(t, 'React', React)
  const network = t.mock.method(globalThis, 'fetch', async () => { throw Error('offline') })
  const initial: PublicSettings = { provider: 'deepseek', model: 'deepseek-flash', concurrency: 2,
    keySource: 'memory', canRemember: false, revision: 'local' }
  const id = '2501.00007', time = '2026-01-02T03:04:05.000Z'
  const render = (titleZh?: string) => {
    const state: PaperState = { id, stage: 'degraded', createdAt: time, updatedAt: time, compileRounds: 1,
      warnings: [], fallbackCount: 0, segmentTotal: 1, segmentDone: 1,
      meta: { id, title: title.en, titleZh, authors: ['Ada Anders', '王小明'] } }
    return renderToStaticMarkup(React.createElement(SettingsProvider,
      { initial, children: React.createElement(PaperView, { initial: state }) }))
  }
  const both = render(title.zh!)
  assert.match(both, /稀疏估计/)
  assert.match(both, /Efficient/)
  assert.match(both, /Ada Anders、王小明/)
  assert.doesNotMatch(both, /\\alpha|\$|math-fail/)
  assert.equal(both.match(/class="katex"/g)?.length, 4)
  for (const view of [render(), render(title.en)]) {
    assert.equal(view.match(/Efficient/g)?.length, 1)
    assert.equal(view.match(/class="katex"/g)?.length, 2)
  }
  assert.equal(network.mock.callCount(), 0)
})

test('仅纸面隐藏与中英文页首完全相同的首段，保留其他标题、筛选项与待核对信息', () => {
  const heading = { en: title.en, zh: title.zh }
  for (const onlyZh of [false, true]) {
    assert.equal(printRow(title, onlyZh, heading), 'repeat-title')
    assert.equal(printRow(title, onlyZh), undefined)
    for (const patch of [
      { kind: 'heading' }, { en: title.en + ' with appendix' }, { zh: title.zh + '（补充材料）' },
      { status: 'pending', zh: null }, { status: 'fallback' }, { status: 'failed' },
      { review: '核对符号' }, { equation: '(1)' }, { pdfFallback: true },
    ] satisfies Partial<ReaderSegment>[]) assert.equal(printRow({ ...title, ...patch }, onlyZh, heading), undefined)
    assert.equal(printRow(title, onlyZh, { zh: title.zh }), undefined)
    assert.equal(printRow({ ...title, zh: title.en }, onlyZh, { en: title.en }), 'repeat-title')
  }
})

test('只放开参与打印的超长正文分页，普通中英文短段仍然成对', () => {
  const row: ReaderSegment = { ...title, kind: 'abstract', en: 'Detailed observations. '.repeat(120), zh: '短摘要。' }
  assert.equal(printRow(row, false), 'flow')
  assert.equal(printRow(row, true), undefined)
  assert.equal(printRow({ ...row, zh: null, status: 'pending' }, true), 'flow')
  assert.equal(printRow({ ...row, zh: '重复试验。'.repeat(620) }, true), 'flow')
  assert.equal(printRow({ ...row, kind: 'heading' }, false), undefined)
  assert.equal(printRow({ ...row, en: 'One short abstract.' }, false), undefined)
})

test('跨页长和式存在独立换行点，单个矩阵或分数没有内部换行点', () => {
  const terms = Array.from({ length: 300 }, (_, i) => 'x_{' + i + '}').join(' + ')
  const row: ReaderSegment = { ...title, kind: 'para', en: '', zh: '\\[' + terms + '\\]' }
  assert.equal(printRow(row, true), 'flow')
  const boxes = (math: string) => renderFormula(math, true).match(/class="(?:katex-)?base"/g)?.length ?? 0
  assert.ok(boxes(terms) >= 256)
  assert.equal(boxes('\\frac{' + terms + '}{1+x}'), 1)
  assert.equal(boxes('\\begin{matrix}a&b\\\\c&d\\end{matrix}'), 1)
})

test('打印适配按题名、正文实际字号限制不可拆分公式，连续打印清除过时比例', t => {
  const fits = new Map<string, string>()
  let width = 900
  const names = ['paper-title', 'paper-title-zh', 'en', 'zh']
  const formulas = names.map(name => ({
    closest: () => ({ classList: { contains: (c: string) => c === name } }),
    querySelectorAll: () => [{ getBoundingClientRect: () => ({ width, height: 21 }) }],
    style: {
      getPropertyValue: () => fits.get(name) ?? '',
      removeProperty: () => fits.delete(name),
      setProperty: (key: string, value: string) => { assert.equal(key, '--reader-fit'); fits.set(name, value) },
    },
  }))
  inject(t, 'document', { querySelectorAll: () => formulas })
  inject(t, 'getComputedStyle', () => ({ fontSize: '16px' }))
  fitReaderMath()
  for (const [index, name] of names.entries()) {
    const scaled = width * Number(fits.get(name)) * [18, 11, 10, 10.5][index] * (96 / 72) * 1.08 / 16
    assert.ok(Math.abs(scaled - 174 * 96 / 25.4) < 0.01)
  }
  width = 48
  fitReaderMath()
  assert.equal(fits.size, 0)
})
