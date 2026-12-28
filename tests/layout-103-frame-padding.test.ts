import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { layoutSource } from '../src/lib/latex/layout-source'

const tex = String.raw
const gap = tex`\vspace{.5em}`
const box = tex`\begin{minipage}{.9\textwidth}`
const sample = tex`\begin{framed}
\centering
\vspace{.5em}
\begin{minipage}{.9\textwidth}
\textbf{Example} Text $x+1$, \ref{ref}.
\end{minipage}
\vspace{.5em}
\end{framed}`

test('同一个框内的上下间距计入框自身留白，框外不留下可单独分页的高度', () => {
  const code = tex`\begin{verbatim}
\end{minipage}
\vspace{.5em}
\end{verbatim}`
  const input = (sample + '\n' + sample.replace('Example', '示例').replace('Text', code)).replaceAll('\n', '\r\n')
  const actual = layoutSource(input)
  assert.equal(actual.split('\n').length, input.split('\n').length)
  assert.equal((actual.match(/\\ifdefined\\FrameSep/g) ?? []).length, 4)
  assert.equal((actual.match(/\\centering\s*\\relax\s*\\begin\{minipage\}/g) ?? []).length, 2)
  assert.equal((actual.match(/\\end\{minipage\}\s*\\relax\s*\\end\{framed\}/g) ?? []).length, 2)
  assert.ok(actual.includes(code.replaceAll('\n', '\r\n')))
  assert.equal(layoutSource(actual), actual)
})

test('带标题和额外段落的框、不对称间距、作者自定义间距和嵌套图框保持不变', () => {
  for (const raw of [
    sample.replace(gap, ''), sample.replace(gap, tex`\vspace{.2em}`),
    ...['.9em', '-.3em', '\\smallskipamount', '2mm', '0em'].map(size => sample.replaceAll('.5em', size)),
    sample.replace(gap, 'Introduction\n' + gap), sample.replaceAll('.9\\textwidth', '.5\\linewidth'),
    sample.replace('Example', '#1'), sample.replace('Example', 'Example\\end{framed}'),
    sample.replace(box, box + box), sample.replace(box, box + '\\end{minipage}\n' + box),
    sample.replace(tex`\end{framed}`, tex`Postscript\end{framed}`),
    tex`\newcommand{\showboxsample}{` + sample + '}',
    tex`\begin{verbatim}` + sample + tex`\end{verbatim}`,
    tex`\iffalse ` + sample + tex`\fi`,
    tex`\setlength{\FrameSep}{0pt}` + sample,
    tex`\newenvironment{framed}{}{}` + sample,
  ]) assert.equal(layoutSource(raw), raw)
})

test('XeLaTeX 按已有框内距补足留白，无 FrameSep 时仍保持设定的上下留白', {
  skip: !resolveBin('xelatex') && '需要 XeLaTeX',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-frame-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const source = [tex`\documentclass{article}
\newenvironment{framed}{\setbox0=\vbox\bgroup}{\egroup
  \typeout{AZFRAME:\number\dimexpr\ht0+\dp0\relax}\box0}
\begin{document}`, layoutSource(sample), tex`\newdimen\FrameSep\FrameSep=.25em`,
    layoutSource(sample), tex`\FrameSep=1em`, layoutSource(sample), sample.replaceAll(gap, tex`\relax`),
    tex`\end{document}`].join('\n')
  await fs.writeFile(path.join(dir, 'main.tex'), source)
  const run = await runLatex('xelatex', dir, 'main.tex', { enableInstaller: false, draft: true })
  assert.equal(run.code, 0, run.stdout.slice(-850))
  const log = await fs.readFile(path.join(dir, 'main.log'), 'utf8')
  const heights = [...log.matchAll(/^AZFRAME:(\d+)/gm)].map(m => Number(m[1]))
  assert.equal(heights.length, 4)
  assert.deepEqual(heights.map(h => Math.round((h - heights[3]) / 65536)), [10, 5, 0, 0])
})
