import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { floatLayout } from '../src/lib/latex/float-layout'
import { layoutSource } from '../src/lib/latex/layout-source'

const tex = String.raw
const image = (n: number) => '\\includegraphics[trim={2bp 0bp 2bp 1bp},clip,width=.5\\textwidth]{p/' + n + '.pdf}'
const panel = (n: number) => '\\subcaptionbox{Result $x_' + n + '$\\label{p:' + n + '}}{' + image(n) + '}'
const row = (n: number) => panel(n) + '% keep the panels together\n' + panel(n + 1)
const figure = (items: string) => '\\begin{figure}[!t]\\centering\n' + items + '\n\\caption{Results.}\\label{fig:results}\n\\end{figure}'

test('多组并排子图依据当前栏宽排版，逐行保留换行、注释、裁切、公式和标签', () => {
  for (const br of ['\\\\[4pt]\n', '\n\n', '\\par\\medskip\n', '\\\\*\r\n']) {
    const source = figure('\\small\n' + row(0) + br + row(2) + br + row(4))
    const actual = layoutSource(source)
    assert.equal(actual, source.replaceAll('\\textwidth', '\\linewidth'))
    assert.equal(layoutSource(actual), actual)
    const full = source.replaceAll('{figure}', '{figure*}')
    assert.equal(layoutSource(full), full)
  }
})

test('图题在前或子图藏在等栏宽的居中盒中时，不让隐藏的宽度侵入邻栏', () => {
  const pair = row(0)
  for (const source of [
    '\\begin{figure}\\centering\\caption[Short]{Results.}\\label{fig:a}\n' + pair + '\\end{figure}',
    '\\begin{figure}\\caption{Results.}\\centering\n' + pair + '\\end{figure}',
    '\\begin{figure}\n' + pair + '\\end{figure}',
    figure('\\vspace{2pt}\n' + pair + '\\vspace{1mm}'),
    figure(pair + '\\par\\vspace{2mm}\n' + row(2)),
    figure(pair + '\\caption{First group.}\\label{fig:b}\n' + row(2)),
    figure('\\makebox[\\linewidth]{' + pair + '}'),
    figure('\\makebox[\\textwidth]{' + pair + '}'),
    figure('\\makebox[\\columnwidth][c]{' + pair + '}'),
    figure('\\centerline{' + pair + '}'),
    figure('\\hbox{' + pair + '}'),
    figure('\\begin{center}' + pair + '\\end{center}'),
    figure('\\footnotesize ' + image(0) + '\\hfill%\n' + image(1) + '\\\\\n' + image(2) + '%\n' + image(3)),
  ]) {
    const actual = layoutSource(source)
    assert.equal(actual, source.replaceAll('\\textwidth', '\\linewidth'))
    assert.equal(layoutSource(actual), actual)
  }
})

test('单独占行的弹性间隔连接整组子图，段落和显式空行仍分组', () => {
  const left = tex`\begin{subfigure}{.5\textwidth}\includegraphics[width=\linewidth]{a}\end{subfigure}`
  const right = left.replace('{a}', '{b}')
  const gap = '\n    \\hfill\n    '
  for (const [a, b] of [[left, right], [panel(0), panel(1)]]) {
    const original = figure('\\makebox[\\textwidth]{' + a + gap + b + '}')
    const result = layoutSource(original)
    assert.equal(result, original.replaceAll('\\textwidth', '\\linewidth').replace(gap, '\\ignorespaces' + gap))
    assert.equal(layoutSource(result), result)
    for (const blank of ['\n\n\\hfill\n', '\n\\hfill\n\n', '\\par\\hfill\n']) {
      const separate = figure(a + blank + b)
      assert.equal(layoutSource(separate), separate)
    }
  }
})

test('边框本身占宽，紧贴的同排纯图片连同边框一起测量，保留图注原字号', () => {
  for (const wide of [false, true]) {
    const pair = '\\fbox{' + image(0) + '}%\n\\fbox{' + image(1) + '}'
    const source = wide ? figure(pair).replaceAll('{figure}', '{figure*}') : figure(pair)
    const body = wide ? pair : pair.replaceAll('\\textwidth', '\\linewidth')
    const actual = layoutSource(source)
    assert.equal(actual, source.replace(pair, '\\ArxivZhGraphicBox{' + body + '}'))
    assert.equal(layoutSource(actual), actual)
  }
  const spread = '\\fbox{' + image(0) + '}\\hfill\n\\fbox{' + image(1) + '}'
  const source = figure(spread.replaceAll('.5', '.49').replaceAll('\\textwidth', '\\linewidth'))
  const actual = layoutSource(source)
  assert.match(actual, /\\ArxivZhGraphicSpread\{\\fbox/)
  assert.equal(layoutSource(actual), actual)
})

test('显式百分比间距恰好填满一行时，保留间距且防止独立取整导致换行', () => {
  for (const kind of ['image', 'minipage', 'subfigure']) {
    const part = (id: number) => kind === 'image' ? image(id).replace('.5', '.49') :
      '\\begin{' + kind + '}{.49\\textwidth}' + image(id).replace('.5\\textwidth', '\\linewidth') + '\\end{' + kind + '}'
    const source = figure(part(0) + '\\hspace{.02\\textwidth}' + part(1))
    const actual = layoutSource(source)
    assert.equal(actual, source.replaceAll('\\textwidth', '\\linewidth').replace('\\hspace', '\\nobreak\\hspace'))
    assert.equal(layoutSource(actual), actual)
    for (const gap of ['1em', '.15\\textwidth', '.04\\textwidth', '-.02\\textwidth']) {
      const other = source.replace('.02\\textwidth', gap)
      assert.equal(layoutSource(other), other)
    }
  }
})

test('正文、大小混排、用户覆盖和不明确的图组维持原状', () => {
  for (const items of [
    panel(0) + '%\n\n' + panel(1),
    row(0) + '\\\\\n' + panel(2),
    row(0) + '\\par ' + row(2).replace('width=', 'angle=90,width='),
    row(0) + '\\label{fig:later}Legend text.',
    '\\makebox[0pt]{' + row(0) + '}',
    '\\makebox[\\linewidth][r]{' + row(0) + '}',
    '\\fbox{' + image(1) + ' Body}\\fbox{' + image(2) + '}',
    '\\fbox{' + image(1) + '}\\hspace{3pt}\\fbox{' + image(2) + '}',
    row(0).replace('p/0.pdf', 'p/#1.pdf'),
    row(0).replace('p/1.pdf', 'p/\\name.pdf'),
    row(0).replace('.5\\textwidth', '.48\\linewidth'),
  ]) assert.equal(layoutSource(figure(items)), figure(items))
  const code = tex`\begin{verbatim}` + '\n' + figure(row(0)) + '\n' + tex`\end{verbatim}`
  assert.equal(layoutSource(code), code)
})

test('XeLaTeX 在边框占满栏宽时整体缩放，原本能放下的图片保留原尺寸和弹性间距', {
  skip: !resolveBin('xelatex') && '未安装 XeLaTeX',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-panels-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const source = [
    tex`\documentclass{article}\usepackage{graphicx}`, floatLayout,
    tex`\begin{document}
\linewidth=240pt
\setbox0=\hbox{\fbox{\rule{50pt}{10pt}}}
\typeout{AZBASE:\number\ht0}
\setbox0=\hbox{\ArxivZhGraphicSpread{\fbox{\rule{50pt}{10pt}}\hfill\fbox{\rule{50pt}{10pt}}}}
\typeout{AZFITS:\number\wd0:\number\ht0}
\setbox0=\hbox{\ArxivZhGraphicSpread{\fbox{\rule{.49\linewidth}{10pt}}\hfill\fbox{\rule{.49\linewidth}{10pt}}}}
\typeout{AZWIDE:\number\wd0:\number\ht0}
\box0
\end{document}`,
  ].join('\n')
  await fs.writeFile(path.join(dir, 'main.tex'), source)
  const run = await runLatex('xelatex', dir, 'main.tex', { draft: true, enableInstaller: false })
  assert.equal(run.code, 0, run.stdout.slice(-1000))
  const log = await fs.readFile(path.join(dir, 'main.log'), 'utf8')
  assert.doesNotMatch(log, /^Overfull /m)
  const base = Number(/^AZBASE:(\d+)/m.exec(log)?.[1])
  const fitted = /^AZFITS:(\d+):(\d+)/m.exec(log)
  const wide = /^AZWIDE:(\d+):(\d+)/m.exec(log)
  assert.equal(Number(fitted?.[1]), 240 * 65536)
  assert.equal(Number(fitted?.[2]), base)
  assert.ok(Math.abs(Number(wide?.[1]) / 65536 - 240) < .1)
  assert.ok(Number(wide?.[2]) < base && Number(wide?.[2]) > base * .94)
})
