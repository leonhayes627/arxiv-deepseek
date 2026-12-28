import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { layoutSource } from '../src/lib/latex/layout-source'
import { responsiveLayout } from '../src/lib/latex/responsive'

const tex = String.raw
const rows = tex`\caption{Measurements.}\label{tbl:measurements}\\
\hline
ID & Description & Value\\\hline\endfirsthead
ID & Description & Value\\\hline\endhead
1 & Sample 1 & $x+y$\\\hline
\end{longtable}`
const table = (spec: string) => '\\begin{longtable}[l]{' + spec + '}\n' + rows

test('长表估算竖线和边缘留白，兼容声明、混合基准与跨页表头，不触及正文', () => {
  for (const [header, args] of [
    [tex`|p{.2\textwidth}|p{.6\textwidth}|p{.2\textwidth}|`, '{0.000000}{6}{4}{1.000000}{0.000000}'],
    [tex`@{}p{.22\linewidth}p{.55\linewidth}p{.23\columnwidth}@{}`, '{0.770000}{4}{0}{0.000000}{0.230000}'],
    [tex`>{\raggedright\arraybackslash}p{.2\linewidth}% keep this note
>{\centering\arraybackslash}m{.5\linewidth}b{.3\linewidth}`, '{1.000000}{6}{0}{0.000000}{0.000000}'],
    [tex`|p{.25\textwidth}|p{.58\columnwidth}|p{.22\linewidth}|`, '{0.220000}{6}{4}{0.250000}{0.580000}'],
  ]) {
    const source = table(header)
    const result = layoutSource(source)
    assert.ok(result.startsWith('\\AddToHookNext{env/longtable/begin}{\\ArxivZhLongTable' + args + '}'))
    assert.ok(result.endsWith(source.replaceAll('\\textwidth', '\\ArxivZhLongText')
      .replaceAll('\\linewidth', '\\ArxivZhLongLine').replaceAll('\\columnwidth', '\\ArxivZhLongColumn')))
    assert.equal(layoutSource(result), result)
    assert.equal(result.split('\n').length, source.split('\n').length)
    assert.doesNotMatch(result, /\\(?:resizebox|scalebox|makebox)\b/)
  }
})

test('不猜测长表未知列、自定义间距、双线、绝对尺寸和示例代码', () => {
  for (const header of [
    tex`l p{.5\linewidth}p{.48\linewidth}`,
    tex`p{.45\textwidth}@{\hspace{5pt}}p{.55\textwidth}`,
    tex`p{.45\textwidth}||p{.55\textwidth}`,
    tex`p{.45\textwidth}p{80mm}`,
    tex`p{.45\linewidth}p{\dimexpr.55\linewidth-5pt\relax}`,
    tex`p{.45\textwidth}p{#1}`,
    tex`p{.25\textwidth}p{.25\textwidth}`,
    tex`p{.65\textwidth}p{.65\textwidth}`,
    tex`>{\custom}p{.45\linewidth}p{.55\linewidth}`,
    tex`p{.08\linewidth}`.repeat(13),
  ]) assert.equal(layoutSource(table(header)), table(header))
  const raw = table(tex`p{.5\linewidth}p{.5\linewidth}`)
  const literal = '\\begin{verbatim}\n' + raw + '\n\\end{verbatim}\n' + raw.replace(/^/gm, '% ')
  assert.equal(layoutSource(literal), literal)
})

test('XeLaTeX 长表各页不溢出，保留数据顺序、行数和表外间距', {
  skip: !resolveBin('xelatex') && '未安装 XeLaTeX',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-longtable-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const input = table(tex`|p{.2\textwidth}|>{\raggedright\arraybackslash}p{.6\linewidth}|p{.2\columnwidth}|`)
    .replace(tex`1 & Sample 1 & $x+y$\\\hline`, Array.from({ length: 32 }, (_, i) =>
      '\\typeout{AZROW:' + i + '}' + i + ' & Sample data & $x+y$\\\\\\hline').join('\n'))
  const source = [
    tex`\documentclass{article}
\usepackage{array,longtable,graphicx}
\setlength{\textwidth}{260pt}
\setlength{\textheight}{220pt}
\setlength{\tabcolsep}{6pt}`,
    responsiveLayout,
    tex`\begin{document}`,
    layoutSource(input),
    tex`\typeout{AZSPACES:\the\tabcolsep}
\typeout{AZLASTPAGE:\thepage}
\end{document}`,
  ].join('\n')
  await fs.writeFile(path.join(dir, 'main.tex'), source)
  for (let n = 0; n < 2; n++) {
    const result = await runLatex('xelatex', dir, 'main.tex', { draft: true, enableInstaller: false })
    assert.equal(result.code, 0, result.stdout.slice(-1000))
  }
  const log = await fs.readFile(path.join(dir, 'main.log'), 'utf8')
  assert.doesNotMatch(log, /^Overfull |Table widths have changed/m)
  assert.deepEqual([...log.matchAll(/^AZROW:(\d+)/gm)].map(m => Number(m[1])), Array.from({ length: 32 }, (_, i) => i))
  assert.match(log, /^AZSPACES:6\.0pt/m)
  assert.ok(Number(/^AZLASTPAGE:(\d+)/m.exec(log)?.[1]) > 1)
})
