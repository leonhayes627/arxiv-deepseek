import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { layoutSource } from '../src/lib/latex/layout-source'

const tex = String.raw
function row(gap: string, widths = ['.67', '.33'], basis = 'linewidth') {
  const panels = widths.map((width, i) => [
    '\\begin{subfigure}[b]{' + width + '\\' + basis + '}',
    '\\includegraphics[clip, trim={0 1pt 2pt 0},width=0.95\\textwidth]{panel' + i + '.pdf}',
    '\\caption{Trial $x_' + i + '$}\\label{panel:' + i + '}',
    tex`\end{subfigure}`,
  ].join('\n'))
  return [tex`\begin{figure}[htbp]\centering`, panels.join(gap), tex`\caption{Measurements}\end{figure}`].join('\n')
}

test('占满行的两幅或三幅子图扣除显式连接空格，原图、标签、注释和换行完整', () => {
  for (const [gap, spaces] of [['~', 1], ['%\n~%\n', 1], ['%\r\n    ~\r\n    ', 2], ['\n~\n', 3]] as const) {
    for (const sizes of [['0.5', '0.5'], ['.67', '.33'], ['.33', '.33', '.33']]) {
      const input = row(gap, sizes)
      const actual = layoutSource(input)
      const available = '\\dimexpr\\linewidth-' + spaces * (sizes.length - 1) + '\\fontdimen2\\font\\relax'
      assert.equal(actual, input.replaceAll(tex`\linewidth`, available))
      assert.equal(layoutSource(actual), actual)
    }
  }
  const source = row('~', undefined, 'textwidth')
  assert.equal(layoutSource(source), layoutSource(row('~')))
  const wide = source.replaceAll('{figure}', '{figure*}')
  assert.equal(layoutSource(wide), layoutSource(row('~')).replaceAll('{figure}', '{figure*}')
    .replaceAll(tex`\dimexpr\linewidth`, tex`\dimexpr\textwidth`))
})

test('不改手工留白、非相邻行、嵌套、宏定义和无法跟随栏宽缩放的子图', () => {
  const source = row('~')
  for (const raw of [
    ...['~~', ' ~ ', '~%', '% keep\n~\n', '\n\n~\n', tex`\hspace{3pt}`, tex`\hfill`, '\\\\'].map(gap => row(gap)),
    row('~', ['.44', '.51']), row('~', ['.4', '.65']),
    source.replace('panel0', '#1'),
    source.replace('0.95\\textwidth', '95pt'),
    source.replace('clip,', 'angle=90,'),
    source.replace('panel0.pdf}', 'panel0.pdf}\\hspace{2pt}'),
    source.replace('0.95\\textwidth', '\\dynamic'),
    source.replace('~', tex`\label{extra}~`),
    tex`\spaceskip=4pt ` + source,
    tex`\let~\relax ` + source,
    tex`\begin{verbatim}` + source + tex`\end{verbatim}`,
    tex`\iffalse ` + source + tex`\fi`,
    tex`\newcommand{\displaypair}{` + source + '}',
    source.replace(tex`\centering`, tex`\centering\begin{minipage}{\linewidth}`)
      .replace(tex`\end{figure}`, tex`\end{minipage}\end{figure}`),
  ]) assert.equal(layoutSource(raw), raw)
})

test('XeLaTeX 编译非等宽带连接空格的子图，超宽消失且两份子标签均能写入', {
  skip: !resolveBin('xelatex') && '需要 XeLaTeX',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-tied-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const raw = row('%\n    ~\n    ')
  for (const [name, body] of [['before', raw], ['after', layoutSource(raw)]]) {
    const input = [tex`\documentclass{article}\usepackage[demo]{graphicx}
\IfFileExists{subcaption.sty}{\usepackage{subcaption}}{\typeout{AZSKIP-SUBCAPTION}\stop}
\begin{document}`, body, tex`\end{document}`].join('\n')
    await fs.writeFile(path.join(dir, name + '.tex'), input)
    const run = await runLatex('xelatex', dir, name + '.tex', { draft: true, enableInstaller: false })
    const log = await fs.readFile(path.join(dir, name + '.log'), 'utf8')
    if (log.includes('AZSKIP-SUBCAPTION')) return t.skip('需要 subcaption 宏包')
    assert.equal(run.code, 0, run.stdout.slice(-750))
    if (name === 'before') assert.match(log, /^Overfull \\hbox/m)
    else assert.doesNotMatch(log, /^Overfull /m)
    const aux = await fs.readFile(path.join(dir, name + '.aux'), 'utf8')
    assert.deepEqual(Array.from(aux.matchAll(/\\newlabel\{panel:(\d)\}/g), m => m[1]), ['0', '1'])
  }
})
