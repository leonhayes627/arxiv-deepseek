import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { displayLayout, measureDisplays } from '../src/lib/latex/math-layout'
import { injectChinese } from '../src/lib/latex/preamble'
import { applyLayoutPlan, responsiveLayout } from '../src/lib/latex/responsive'
import { legacyDisplayLayout } from '../src/lib/latex/wide-equations'

const tex = String.raw
const body = tex`\begin{document}
\typeout{AZSTRETCH:\the\emergencystretch}
\begin{equation}x=y\label{short}\end{equation}
\begin{equation}y=\rule{1.11\linewidth}{1pt}\label{wide}\end{equation}
\begin{eqnarray}
P&=&\rule{1.07\linewidth}{1pt}\label{first}\\[2pt]
Q&=&a+b\nonumber\\
R&=&a+c\label{last}
\end{eqnarray}
\begin{eqnarray*}P&=&\rule{1.07\linewidth}{1pt}\\Q&=&a+b\end{eqnarray*}
\begin{equation}x=y\label{end}\end{equation}
% This row alone is narrower than the column. The unreserved zero-width
% tag would be printed over its right edge without any TeX warning.
\begin{eqnarray}A &=& \rule{.88\linewidth}{1pt}\label{edge}\end{eqnarray}
\begin{eqnarray}B &=& 4\label{small}\end{eqnarray}
\end{document}`

test('旧式陈列公式使用同一测量计划，忽略行内公式和未溢出的编号', () => {
  const log = tex`AZEQ:1
AZEQEND
AZEQ:2
Overfull \hbox (107.65189pt too wide) detected at line 1168
AZEQEND
AZEQ:3
Overfull \hbox (28.1pt too wide) in alignment at lines 1592--1597
AZEQEND
AZEQ:4
Overfull \hbox (14.8pt too wide) in alignment at lines 1858--1862
AZEQEND
AZEQ:5
AZEQEND
Overfull \hbox (23.1pt too wide) in paragraph at lines 2764--2765`
  const selected = measureDisplays(log)
  assert.deepEqual([...selected], [2, 3, 4])
  const original = injectChinese('\\documentclass[1p]{elsarticle}\n' + body).tex
  assert.equal(original.split(legacyDisplayLayout).length, 2)
  assert.ok(original.indexOf(displayLayout) < original.indexOf(legacyDisplayLayout))
  const fitted = applyLayoutPlan(original, new Map(), selected)
  assert.deepEqual([...fitted.matchAll(/\\csname azm:(\d+)\\endcsname/g)].map(m => m[1]), ['2', '3', '4'])
  assert.ok(fitted.endsWith(body))
  assert.equal(fitted.split('\n').length, original.split('\n').length)
  assert.equal(applyLayoutPlan(fitted, new Map(), selected), fitted)
  assert.equal(applyLayoutPlan(fitted, new Map()), original)
})

test('段落与公式同时溢出时，旧模板全局调整，AMS 仅在证明内部扩大换行余量', () => {
  const original = responsiveLayout + '\n' + displayLayout + '\n' + legacyDisplayLayout
  for (const math of [true, false]) {
    for (const paragraph of [true, false]) {
      const plan = applyLayoutPlan(original, new Map(), new Set(math ? [2] : []), false, paragraph)
      assert.equal(plan.includes(tex`\let\az@mathpending\@empty`), math)
      assert.equal(plan.includes(tex`\let\az@relaxlines\@empty`), paragraph)
    }
  }
  assert.match(legacyDisplayLayout,
    /\\ifdefined\\az@mathpending[^]*?\\ifdefined\\az@relaxlines\s+\\ifdefined\\az@eqserial\s+\\AddToHook\{env\/proof\/begin\}[^]*?\\else\s+\\AddToHook\{begindocument\/end\}[^]*?\\fi\s+\\fi\s+\\fi/)
})

const xelatex = { skip: !resolveBin('xelatex') && '未安装 XeLaTeX' }
for (const ams of [false, true]) {
  test('XeLaTeX 保留短式、星号、跳号和标签，修复整栏越界' + (ams ? '（AMS）' : '（旧模板）'), xelatex, async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-equations-'))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    const source = [
      tex`\documentclass{article}`, tex`\usepackage{graphicx}`, ams ? tex`\usepackage{amsmath}` : '',
      tex`\newenvironment{proof}{}{}`, responsiveLayout, displayLayout, legacyDisplayLayout,
      body.replace(tex`\begin{equation}`, tex`\begin{proof}\typeout{AZPROOF:\the\emergencystretch}\end{proof}
\typeout{AZAFTER:\the\emergencystretch}
\begin{equation}`),
    ].join('\n')
    const run = async (input: string) => {
      await fs.writeFile(path.join(dir, 'main.tex'), input)
      const result = await runLatex('xelatex', dir, 'main.tex', { draft: true, enableInstaller: false })
      assert.equal(result.code, 0, result.stdout.slice(-1000))
      const log = await fs.readFile(path.join(dir, 'main.log'), 'utf8')
      const aux = await fs.readFile(path.join(dir, 'main.aux'), 'utf8')
      const labels = [...aux.matchAll(/^\\newlabel\{([^}]+)\}\{\{([^}]*)/gm)].map(m => m[1] + ':' + m[2])
      assert.deepEqual(labels, ['short:1', 'wide:2', 'first:3', 'last:4', 'end:5', 'edge:6', 'small:7'])
      assert.deepEqual([...log.matchAll(/^AZEQ:(\d+)/gm)].map(m => m[1]), ['1', '2', '3', '4', '5', '6', '7'])
      return { log, stretch: Number(/AZSTRETCH:([\d.]+)pt/.exec(log)?.[1]) }
    }
    const base = await run(source)
    const selected = measureDisplays(base.log)
    assert.deepEqual([...selected], [2, 3, 4, 6])
    const fitted = await run(applyLayoutPlan(source, new Map(), selected, false, true))
    assert.equal(measureDisplays(fitted.log).size, 0)
    assert.doesNotMatch(fitted.log, /^Overfull |^AZTINY:/m)
    assert.ok((fitted.log.match(/arxiv-zh-fit: math line/g)?.length ?? 0) >= 3)
    assert.equal((fitted.log.match(/arxiv-zh-fit: math line/g)?.length ?? 0) +
      (fitted.log.match(/arxiv-zh-fit: relation line/g)?.length ?? 0) >= 4, true)
    assert.ok(base.stretch < 30)
    assert.ok(ams ? fitted.stretch < 65 : fitted.stretch > 130)
    for (const round of [base, fitted]) {
      const proof = Number(/AZPROOF:([\d.]+)pt/.exec(round.log)?.[1])
      const after = Number(/AZAFTER:([\d.]+)pt/.exec(round.log)?.[1])
      assert.ok(round === base ? proof === base.stretch : proof > 130)
      assert.equal(after, round.stretch)
    }
  })
}
