import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { floatLayout, layoutDiagnostics } from '../src/lib/latex/float-layout'
import { injectChinese } from '../src/lib/latex/preamble'

const tex = String.raw
const body = tex`\begin{document}
\newsavebox{\probe}
\newcommand{\measurelabel}[2]{\sbox{\probe}{#2}%
  \typeout{AZLABEL:#1:\the\wd\probe:\the\dimexpr\ht\probe+\dp\probe\relax}%
  \usebox{\probe}}
\begin{table}
\begin{tabular}{|c|c|c|c|c|}
\hline
\multirow{3}{*}{\measurelabel{tall}{\rotatebox{90}{\parbox[t]{2cm}{\centering\bfseries\footnotesize Existing\\Algorithms}}}} &
\multirow{3}{*}{\measurelabel{reverse}{\rotatebox{-90}{\rule{39pt}{3pt}}}} &
\multirow{3}{*}{\measurelabel{image}{\rotatebox{90}{\includegraphics{test}}}} &
\multirow{3}{*}{\measurelabel{center}{\rotatebox[origin=c]{90}{Image}}} &
\multirow{3}{*}{\measurelabel{plain}{\rule{14pt}{3pt}}} \\
& & & & \\
& & & & \\ \hline
\end{tabular}
\measurelabel{outside}{\rotatebox{90}{\rule{55pt}{3pt}}}
\end{table}
\end{document}`

test('旋转表头在引擎中测量，保留作者设定的行数、角度和图片', () => {
  const source = tex`\documentclass[11pt]{article}
\usepackage{graphicx,multirow}
` + body
  const prepared = injectChinese(source).tex
  assert.ok(prepared.includes(floatLayout))
  assert.ok(prepared.endsWith(body))
  assert.match(layoutDiagnostics('arxiv-zh-fit: row line 17').notes[0], /1 处跨行/)
})

test('XeLaTeX 只缩放放不下的旋转单元格，逆向旋转可借用基线空间，图片不重复缩放',
  { skip: !resolveBin('xelatex') && '未安装 XeLaTeX' }, async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-rotated-'))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    const source = tex`\documentclass[11pt]{article}
\usepackage{graphicx,multirow}
\renewcommand{\includegraphics}[1]{\rule{12pt}{64pt}}
` + floatLayout + '\n' + body
    await fs.writeFile(path.join(dir, 'main.tex'), source)
    const result = await runLatex('xelatex', dir, 'main.tex', { draft: true, enableInstaller: false })
    if (/File .multirow\.sty. not found/.test(result.stdout)) return t.skip('未安装 multirow')
    assert.equal(result.code, 0, result.stdout.slice(-1200))
    const log = await fs.readFile(path.join(dir, 'main.log'), 'utf8')
    assert.doesNotMatch(log, /^Overfull /m)
    assert.equal(log.match(/^arxiv-zh-fit: row line/gm)?.length, 1)
    const sizes = new Map([...log.matchAll(/^AZLABEL:(\w+):([.\d]+)pt:([.\d]+)pt/gm)]
      .map(m => [m[1], { w: Number(m[2]), h: Number(m[3]) }]))
    assert.equal(sizes.size, 6)
    assert.ok(sizes.get('tall')!.h > 40 && sizes.get('tall')!.h < 41)
    assert.equal(sizes.get('reverse')!.h, 39)
    assert.deepEqual(sizes.get('image'), { w: 64, h: 12 })
    assert.ok(sizes.get('center')!.h < 39)
    assert.deepEqual(sizes.get('plain'), { w: 14, h: 3 })
    assert.equal(sizes.get('outside')!.h, 55)
  })
