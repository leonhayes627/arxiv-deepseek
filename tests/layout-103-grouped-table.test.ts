import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { layoutSource } from '../src/lib/latex/layout-source'

const tex = String.raw
const tail = tex`\caption{Measurements for \textit{all} tasks.}
}
\label{tab:all}
\end{table}`
const after = tex`\begin{figure}\rule{7pt}{1pt}\caption{Following chart.}\label{fig:chart}\end{figure}`
const lead = 'Name & Unit & Value'
const names = ['A', 'B', 'C', 'D', 'E', 'F', 'G']
function fixture(extra = true, count = 3) {
  const gap = tex`<{\hspace{3ex}}`
  const spec = 'llc' + (gap + 'rrrrrrr').repeat(3) + (extra ? 'c' : '')
  const fields = [lead, ...names, ...names, ...names]
  if (extra) fields.push(tex`\shortstack{G\\(extra)}`)
  const rows = Array.from({ length: count }, (_, i) => {
    const header = [(i % 2 ? 'East' : tex`West$\to$North`), 'grams', String(i)]
    const data = Array.from({ length: 21 }, (_v, n) => String((i + 10) * 100 + n))
    if (extra) data.push(i ? '' : '83.04')
    return header.concat(data).join(' & ') + ' \\\\'
  })
  return [
    tex`\begin{table}[!htbp]
{\setlength\tabcolsep{1pt}
\centering\tiny
\begin{adjustwidth}{-.65in}{-.65in}
\begin{center}`,
    '\\begin{tabular}{' + spec + '}', tex`\toprule`,
    tex`& & & \multicolumn{7}{c}{Morning} & \multicolumn{7}{c}{Noon} & \multicolumn{7}{c}{Night}\\`,
    tex`\cmidrule(r{3ex}){4-10} \cmidrule(r{3ex}){11-17} \cmidrule(r){18-` + (extra ? 25 : 24) + '}',
    fields.join(' & ') + tex` \\ \midrule`,
    ...rows,
    tex`\bottomrule
\end{tabular}
\end{center}
\end{adjustwidth}`,
    tail,
    after,
  ].join('\n')
}

test('分组依据重复列与横线范围，保留唯一题注、标签、顺序和后续行号', () => {
  for (const raw of [fixture(), fixture(false, 7).replaceAll('\n', '\r\n')]) {
    const actual = layoutSource(raw)
    assert.equal((actual.match(/\\begin\{table\}/g) ?? []).length, 3)
    assert.equal((actual.match(/\\caption\{Measurements/g) ?? []).length, 1)
    assert.equal((actual.match(/\\label\{tab:all\}/g) ?? []).length, 1)
    assert.equal((actual.match(/\\textbf\{\\tablename~\\thetable\}/g) ?? []).length, 2)
    assert.equal(actual.split('\n').length, raw.split('\n').length)
    assert.ok(actual.endsWith(after))
    assert.ok(actual.replaceAll('\r\n', '\n').includes(tail))
    const generated = actual.slice(actual.indexOf('\\else '))
    assert.equal(generated.split('East&grams&1').length, 4)
    for (let i = 0; i < 21; i++) {
      assert.equal(generated.split('&' + (1000 + i)).length, 2)
    }
    assert.equal(generated.includes('83.04'), raw.includes('83.04'))
    assert.equal(layoutSource(actual), actual)
  }
})

test('不能确认所有行和列的对应关系时不分块，也不改星号表、条件分支或宏定义', () => {
  const src = fixture()
  for (const raw of [
    src.replaceAll('{table}', '{table*}'), src.replace('[!htbp]', '[H]'),
    src.replace('3ex', '5ex'), src.replace('rrrrrrr', 'rrcrrrr'),
    src.replace('4-10', '3-10'), src.replace('18-25', '18-24'),
    src.replace('multicolumn{7}', 'multicolumn{6}'), src.replace('Noon', 'Night'),
    src.replace('G\\\\(extra)', 'F\\\\(extra)'), src.replace('C & D', 'C & R'),
    src.replace(' & 1000', ''), src.replace('1000', '99 & 1000'), src.replace('1000', ''),
    src.replace('1000', '-10.2'), src.replace('1000', 'n/a'),
    src.replace('1000', tex`$-12$`), src.replace('East', tex`West \& East`),
    src.replace('East', tex`\multirow{2}{*}{East}`),
    src.replace('1000', tex`\textbf{1000}`), src.replace('1000', tex`\label{cell}`),
    src.replace('East', '#1'), src.replace('East', '% hidden'),
    src.replace(tex`\caption{`, tex`\caption*{`),
    src.replace(tex`\label{tab:all}`, ''),
    src.replace(tex`\tiny`, tex`\footnotesize`),
    src.replace(tex`\end{tabular}`, tex`\end{tabular}\par Notes`),
    tex`\newcommand{\samples}{` + src + '}',
    tex`\begin{verbatim}` + src + tex`\end{verbatim}`,
    tex`\iffalse ` + src + tex`\fi`,
  ]) assert.equal(layoutSource(raw), raw)
})

test('XeLaTeX 宽栏排出三个数据块且只编号一次，窄栏仍使用原表', {
  skip: !resolveBin('xelatex') && '需要 XeLaTeX',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-groups-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  for (const [name, width] of [['wide', '445pt'], ['narrow', '315pt']]) {
    const src = [
      tex`\documentclass{article}
\usepackage{array}
\IfFileExists{booktabs.sty}{\usepackage{booktabs}}{\typeout{AZSKIP-BOOKTABS}\stop}
\newenvironment{adjustwidth}[2]{\typeout{AZORIGINAL}}{}
\AddToHook{env/tabular/begin}{\typeout{AZBLOCK}}
\setlength{\textwidth}{` + width + '}',
      tex`\begin{document}`, layoutSource(fixture()),
      tex`\clearpage\typeout{AZCOUNT:\thetable:\thefigure}\end{document}`,
    ].join('\n')
    await fs.writeFile(path.join(dir, name + '.tex'), src)
    const run = await runLatex('xelatex', dir, name + '.tex', { draft: true, enableInstaller: false })
    const log = await fs.readFile(path.join(dir, name + '.log'), 'utf8')
    if (log.includes('AZSKIP-BOOKTABS')) return t.skip('需要 booktabs 宏包')
    assert.equal(run.code, 0, run.stdout.slice(-850))
    assert.match(log, /^AZCOUNT:1:1/m)
    assert.equal((log.match(/^AZBLOCK/gm) ?? []).length, name === 'wide' ? 3 : 1)
    assert.equal(log.includes('AZORIGINAL'), name === 'narrow')
    if (name === 'wide') assert.doesNotMatch(log, /^Overfull /m)
    const aux = await fs.readFile(path.join(dir, name + '.aux'), 'utf8')
    assert.deepEqual([...aux.matchAll(/\\newlabel\{([\w:]+)\}/g)].map(m => m[1]).sort(), ['fig:chart', 'tab:all'])
  }
})
