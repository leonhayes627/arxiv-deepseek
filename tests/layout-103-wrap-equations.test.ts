import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { compilePaper, resolveBin, runLatex } from '../src/lib/latex/compile'
import { floatLayout } from '../src/lib/latex/float-layout'
import { inspectLog } from '../src/lib/latex/layout-log'
import { displayLayout, measureDisplays } from '../src/lib/latex/math-layout'
import { applyLayoutPlan, responsiveLayout } from '../src/lib/latex/responsive'
import { legacyDisplayLayout } from '../src/lib/latex/wide-equations'

const tex = String.raw
const xelatex = { skip: !resolveBin('xelatex') && '需要 XeLaTeX' }
const layout = [floatLayout, responsiveLayout, displayLayout, legacyDisplayLayout].join('\n')

test('仅将当前公式中的 AMS 环绕越界信号纳入重排，保留其他已测出的公式', () => {
  const log = tex`AZWRAPMATH
AZEQ:1
AZEQEND
AZWRAPMATH
AZEQ:2
AZWRAPMATH
AZWRAPMATH
AZEQEND
AZEQ:3
AZWRAPMATH:invalid
Overfull \hbox (9pt too wide) in paragraph at lines 24--25
AZEQEND
AZEQ:4
Overfull \hbox (4.31pt too wide) detected at line 32
AZEQEND`
  assert.deepEqual([...measureDisplays(log, new Set([8]))], [8, 2, 4])
})

for (const ams of [false, true]) {
  test('双栏中 displaymath、方括号与编号公式独立重排，不丢失后续编号' + (ams ? '（AMS）' : '（旧模板）'), xelatex, async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-math-alias-'))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    const input = [tex`\documentclass[twocolumn]{article}
\usepackage{graphicx}`, ams ? tex`\usepackage{amsmath}` : '', layout, tex`\newenvironment{localmath}{\[}{\]}
\begin{document}
\begin{equation} a=b\label{a}\end{equation}
\begin{displaymath}v=\rule{1.09\linewidth}{2pt}\end{displaymath}
\[ x = y \]
\[ z = \rule{1.08\linewidth}{2pt} \]
\makeatletter\ifdefined\az@inmath\typeout{LEAKED-MATH}\fi\makeatother
\begin{equation} z=\rule{1.06\linewidth}{2pt}\label{b}\end{equation}
\begin{displaymath}y=x\end{displaymath}
\begin{equation} u=v\label{c}\end{equation}
\begin{localmath}t=\rule{1.07\linewidth}{2pt}`, ams ? tex`\tag{R}\label{tagged}` : '',
      tex`\end{localmath}
\end{document}`].filter(Boolean).join('\n')
    async function run(source: string) {
      await fs.writeFile(path.join(dir, 'm.tex'), source)
      const result = await runLatex('xelatex', dir, 'm.tex', { draft: true, enableInstaller: false })
      assert.equal(result.code, 0, result.stdout.slice(-1200))
      const log = await fs.readFile(path.join(dir, 'm.log'), 'utf8')
      const aux = await fs.readFile(path.join(dir, 'm.aux'), 'utf8')
      assert.deepEqual([...log.matchAll(/^AZEQ:(\d+)$/gm)].map(m => Number(m[1])), [1, 2, 3, 4, 5, 6, 7, 8])
      assert.equal(log.match(/^AZEQEND$/gm)?.length, 8)
      assert.doesNotMatch(log, /^LEAKED-MATH/m)
      if (ams) assert.match(aux, /\\newlabel\{tagged\}\{\{\{?R\}/)
      assert.deepEqual([...aux.matchAll(/^\\newlabel\{([abc])\}\{\{(\d+)\}/gm)].map(m => m[1] + m[2]), ['a1', 'b2', 'c3'])
      return log
    }
    const measured = measureDisplays(await run(input))
    assert.deepEqual([...measured], [2, 4, 5, 8])
    const fitted = await run(applyLayoutPlan(input, new Map(), measured))
    assert.doesNotMatch(fitted, /^Overfull |^AZTINY:/m)
    assert.equal(fitted.match(/^arxiv-zh-fit: math line/gm)?.length, 4)
  })
}

test('multline 保留左右定位、跨行标签和外部自定义命令，仅调整原生 AMS 溢出行', xelatex, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-shove-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const input = [tex`\documentclass[twocolumn,leqno]{article}
\usepackage{amsmath,graphicx}`, layout, tex`\begin{document}
\begin{multline}
\shoveleft{a=\rule{1.03\linewidth}{2pt}}\\*[2pt]
+x^2\label{left}
\end{multline}
\begin{multline}
b=x\\
\shoveright{c=\rule{1.04\linewidth}{2pt}}\label{right}
\end{multline}
\begin{multline}
\shoveleft{c=x}\\
d=\rule{1.03\linewidth}{2pt}\label{next}
\end{multline}
\begin{multline*}
d=x\\
\shoveleft{e=\rule{1.04\linewidth}{2pt}}\\
+x
\end{multline*}
\renewcommand{\shoveleft}[1]{#1}
\begin{multline}
\shoveleft{f=\rule{1.04\linewidth}{2pt}}\\
+x\label{custom}
\end{multline}
\end{document}`].join('\n')
  async function run(source: string) {
    await fs.writeFile(path.join(dir, 'm.tex'), source)
    const result = await runLatex('xelatex', dir, 'm.tex', { draft: true, enableInstaller: false })
    assert.equal(result.code, 0, result.stdout.slice(-1200))
    const log = await fs.readFile(path.join(dir, 'm.log'), 'utf8')
    const aux = await fs.readFile(path.join(dir, 'm.aux'), 'utf8')
    assert.deepEqual([...aux.matchAll(/^\\newlabel\{(\w+)\}\{\{(\d+)\}/gm)].map(m => m[1] + m[2]),
      ['left1', 'right2', 'next3', 'custom4'])
    return log
  }
  const measured = measureDisplays(await run(input))
  assert.deepEqual([...measured], [1, 2, 3, 4, 5])
  const fitted = await run(applyLayoutPlan(input, new Map(), measured))
  assert.deepEqual([...measureDisplays(fitted)], [5])
  assert.equal(fitted.match(/^arxiv-zh-fit: math line/gm)?.length, 4)
  assert.doesNotMatch(fitted, /^AZTINY:/m)
})

for (const ams of [false, true]) {
  test('环绕图保留短式和正文，长式只在本图下方恢复整栏字号' + (ams ? '（AMS fleqn）' : '（旧模板）'), xelatex, async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-wrap-math-'))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    const head = ams ? tex`\documentclass[twocolumn,fleqn]{article}
\usepackage{amsmath}` : tex`\documentclass[twocolumn]{article}`
    const sample = [head, tex`\usepackage[demo]{graphicx}
\usepackage{wrapfig,hyperref}`, layout, tex`\makeatletter
\def\Mark#1{\az@pos\write-1{QEP:#1:\the\az@x:\the\az@y}}
\makeatother
\setlength{\parindent}{0pt}
\begin{document}`]
    for (const [idx, side, formula] of [
      [1, 'r', tex`\begin{equation}\Mark{a1}\rule{.78\columnwidth}{4pt}\Mark{b1}\label{wide}\end{equation}`],
      [2, 'l', tex`\[\Mark{a2}\rule{24pt}{4pt}\Mark{b2}\]`],
      [3, 'r', tex`\begin{displaymath}\Mark{a3}\rule{24pt}{4pt}\Mark{b3}\end{displaymath}`],
    ] as const) {
      sample.push(tex`A chart with observations.\par
\begin{wrapfigure}{` + side + tex`}{.38\columnwidth}
\centering\includegraphics[width=\linewidth,height=90pt]{chart.pdf}
\caption{A complete caption.}\label{fig` + idx + tex`}
\end{wrapfigure}`, idx === 2 ? '' : tex`Initial data.\par`, formula,
        (tex`\Mark{w` + idx + tex`}\rule{15pt}{5pt}\hskip 3pt plus 1fil `).repeat(125),
        tex`\par See Figure~\ref{fig` + idx + tex`} and Equation~\ref{wide}.\clearpage`)
    }
    sample.push(tex`\end{document}`)
    await fs.writeFile(path.join(dir, 'm.tex'), sample.join('\n'))
    const draft = await runLatex('xelatex', dir, 'm.tex', { enableInstaller: false, draft: true })
    if (draft.code && /(?:wrapfig|hyperref)\.sty['’] not found/.test(draft.stdout)) {
      t.skip('需要 wrapfig 和 hyperref')
      return
    }
    assert.equal(draft.code, 0, draft.stdout.slice(-1200))
    const initial = await fs.readFile(path.join(dir, 'm.log'), 'utf8')
    assert.deepEqual([...measureDisplays(initial)], [1])
    const result = await compilePaper({ cwd: dir, mainFile: 'm.tex', engine: 'xelatex', enableInstaller: false, withBibtex: false })
    assert.equal(result.ok, true, result.log.slice(-1200))
    assert.doesNotMatch(result.log, /^AZTINY:|^AZWRAPMATH|fit: (?:block|math) line|undefined references/m)
    assert.equal(result.log.match(/^arxiv-zh-fit: wrap math line/gm)?.length, 1)
    const { frames, issues } = inspectLog(result.log)
    assert.deepEqual(issues, [])
    assert.equal(frames.length, 3)
    const aux = await fs.readFile(path.join(dir, 'm.aux'), 'utf8')
    assert.match(aux, /\\newlabel\{wide\}\{\{1\}\{1\}.*\{equation\.1\}/)
    for (const [i, frame] of frames.entries()) {
      const n = i + 1
      assert.equal(frame.floats.length, 1)
      const image = frame.floats[0]
      assert.equal(image.wrap, true)
      assert.ok(aux.includes('\\newlabel{fig' + n + '}{{' + n + '}{' + n + '}'))
      const points = [...result.log.matchAll(/^QEP:([abw])(\d+):(\d+):(\d+)$/gm)]
        .filter(m => Number(m[2]) === n)
        .map(m => ({ kind: m[1], x: Number(m[3]) / 65536, y: frame.paperHeight - Number(m[4]) / 65536 }))
      const [a, b, ...words] = points
      assert.equal(a.kind + b.kind, 'ab')
      assert.equal(words.length, 125)
      assert.ok(Math.abs(b.x - a.x - (i === 0 ? .78 * frame.column : 24)) < .1)
      assert.ok(a.x >= frame.left - 1 && b.x < frame.left + frame.column + 1)
      if (i === 0) assert.ok(a.y - 4 > image.bottom)
      else assert.ok(a.y < image.bottom && (b.x < image.left || a.x > image.right))
      for (const w of words) {
        assert.ok(w.y - 5 >= image.bottom || w.y <= image.top || w.x + 15 <= image.left || w.x >= image.right,
          '正文与第 ' + n + ' 个图重叠')
      }
    }
  })
}
