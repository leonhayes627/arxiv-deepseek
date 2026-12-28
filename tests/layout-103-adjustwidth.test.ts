import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { floatLayout } from '../src/lib/latex/float-layout'
import { inspectLog } from '../src/lib/latex/layout-log'
import { layoutSource } from '../src/lib/latex/layout-source'

const tex = String.raw
const sample = tex`\begin{table}[h]
{\footnotesize
\begin{adjustwidth}{-1.25in}{-1.25in}
\begin{center}
\begin{tabular}{l c c c c r}
\hline Dataset & Average & Standard & Initial & Final & Rate\\
\hline Compass & 833.71 & 33.14 & 5401 & 6012 & 57\%\\
\hline
\end{tabular}
\end{center}
\end{adjustwidth}
}
\caption{Test data}\label{tab:test}
\end{table}`

test('恢复位于负边距内的单一宽表至本栏，保留行号、每个单元格、分组和题注', () => {
  for (const input of [
    sample, sample.replaceAll('{table}', '{table*}'),
    sample.replaceAll('1.25in', '.95cm').replaceAll('\n', '\r\n'),
    sample.replaceAll('1.25in', '9 mm').replace('{center}', '{center}% note'),
    sample.replace(tex`\begin{center}`, tex`{\tiny\centering\footnotesize\begin{center}`)
      .replace(tex`\end{center}`, tex`\end{center}}`),
  ]) {
    const actual = layoutSource(input)
    assert.equal(actual, input.replace(/\{-[^{}]+\}\{-[^{}]+\}/,
      tex`{0pt}{0pt}\ifdim\tabcolsep>2pt\relax\setlength{\tabcolsep}{2pt}\fi`))
    assert.equal(layoutSource(actual), actual)
  }
})

test('避开非对称边距、用户宏、整页插图、手工列间隔、嵌套、超密和小字号表格', () => {
  for (const raw of [
    sample.replace('-1.25in', '-1in'), sample.replaceAll('-1.25in', '-1pt'),
    sample.replaceAll('-1.25in', '-\\offsetpage'), sample.replaceAll('-1.25in', '2cm'),
    sample.replaceAll('{adjustwidth}', '{adjustwidth*}'), sample.replaceAll('{table}', '{figure}'),
    sample.replaceAll('{center}', '{minipage}'),
    sample.replace('{l c c c c r}', '{l@{\\hspace{1cm}}ccccr}'),
    sample.replace('{l c c c c r}', '{' + 'l'.repeat(18) + '}'),
    sample.replace('{l c c c c r}', '{lcr}'),
    sample.replace(tex`\footnotesize`, tex`\tiny`),
    sample.replace(tex`\begin{center}`, tex`\tiny\begin{center}`),
    sample.replace('Dataset', tex`\includegraphics{data}`),
    sample.replace('Dataset', tex`\begin{tabular}{c}A\end{tabular}`),
    sample.replace('Dataset', '#1'),
    sample.replace(tex`\end{center}`, tex`\par Additional text\end{center}`),
    sample.replace(tex`\end{adjustwidth}`, ''),
    tex`\newcommand{\mytable}{` + sample + '}',
    tex`\begin{verbatim}` + sample + tex`\end{verbatim}`,
    tex`\iffalse ` + sample + tex`\fi`,
  ]) assert.equal(layoutSource(raw), raw)
})

test('XeLaTeX 原表越出纸边，修复后的表头和两端列均在正文内且表外间距不变', {
  skip: !resolveBin('xelatex') && '需要 XeLaTeX',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-expanded-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const table = sample.replace('Dataset', tex`\checksep Leftmost`)
    .replace('Rate', tex`\rule{320pt}{.3pt}Rightmost`)
  const source = [tex`\documentclass{article}
\usepackage{graphicx}
\IfFileExists{changepage.sty}{\usepackage{changepage}}{}
\ifdefined\adjustwidth\else
  \newenvironment{adjustwidth}[2]
    {\begin{list}{}{\leftmargin=#1\relax\rightmargin=#2\relax}\item[]}
    {\end{list}}
\fi
\newcommand{\checksep}{\typeout{AZCOL:\the\tabcolsep}}
\setlength{\textwidth}{468pt}
\setlength{\oddsidemargin}{0pt}
\setlength{\tabcolsep}{6pt}`, floatLayout, tex`\begin{document}`,
    table, tex`\clearpage`, layoutSource(table.replace('tab:test', 'tab:fixed')),
    tex`\clearpage\typeout{AZAFTER:\the\tabcolsep}\setlength{\tabcolsep}{1pt}`,
    layoutSource(table.replace('tab:test', 'tab:narrow')), tex`\end{document}`].join('\n')
  await fs.writeFile(path.join(dir, 'main.tex'), source)
  const run = await runLatex('xelatex', dir, 'main.tex', { draft: true, enableInstaller: false })
  const log = await fs.readFile(path.join(dir, 'main.log'), 'utf8')
  assert.equal(run.code, 0, run.stdout.slice(-600))
  const { frames, issues } = inspectLog(log)
  assert.equal(frames.length, 3)
  assert.ok(issues.some(i => i.kind === 'edge' && i.page === 1), JSON.stringify({ issues, first: frames[0] }))
  assert.deepEqual(issues.filter(i => i.page !== 1), [])
  assert.deepEqual([...log.matchAll(/^AZCOL:(\d+)\.0pt/gm)].map(m => m[1]), ['6', '2', '1'])
  assert.match(log, /^AZAFTER:6\.0pt/m)
  assert.match(log, /^arxiv-zh-fit: table /m)
  assert.doesNotMatch(log, /^Overfull /m)
  const aux = await fs.readFile(path.join(dir, 'main.aux'), 'utf8')
  assert.deepEqual([...aux.matchAll(/\\newlabel\{tab:(\w+)\}/g)].map(m => m[1]), ['test', 'fixed', 'narrow'])
})
