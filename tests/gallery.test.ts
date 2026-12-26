import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { flowSmallPanels } from '../src/lib/latex/gallery'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { sanitizePreamble } from '../src/lib/latex/preamble'

const tex = String.raw
const intro = tex`\documentclass[twocolumn]{article}
\usepackage{graphicx,subcaption}
\newcommand{\Instruction}[2]{\begin{subfigure}[t]{.24\textwidth}
\begin{minipage}[b]{\linewidth}{\fontsize{3}{3.6}\selectfont#2}\end{minipage}
\caption*{\tiny #1}\end{subfigure}\hspace{1.5mm}}
\newcommand{\Picture}[2]{\begin{subfigure}[t]{.24\textwidth}
\includegraphics[width=\linewidth]{images/#1.jpg}
\caption*{\tiny #2}\end{subfigure}\hspace{1.5mm}}
\newcommand{\Pair}[3]{\begin{subfigure}[t]{.24\textwidth}
\includegraphics[width=\linewidth]{images/#1.jpg}
\includegraphics[width=\linewidth]{images/#2.jpg}
\caption*{\tiny #3}\end{subfigure}\hspace{1.5mm}}`
const body = tex`\begin{figure*}
\Instruction{第一组}{请根据图中示例判断轮廓是否准确。${'比较形状边缘和遮挡情况。'.repeat(9)}}
\Picture{a}{左侧图}
\Picture{b}{右侧图}
\Picture{c}{测试}
\Picture{d}{参考}
\Picture{e}{示意}
\Picture{f}{调整}
\Picture{g}{新示意}\\
\Instruction{第二组}{
接下来查看不同条件下的结果。
${'请对每个示例分别评分。'.repeat(10)}}
\Picture{h}{微调}
\Picture{i}{记录}
\Picture{j}{比较}
\Picture{k}{正确}
\Picture{l}{错误}
\Picture{m}{另一组}
\Pair{n}{o}{成对示意}\\
\vspace{-4mm}\caption{完整的图像说明。}
\label{gallery:sample}
\end{figure*}`
const sample = [intro, '\\begin{document}', body, '图后段落。', '\\end{document}'].join('\n')

test('连续小字号子图保留译文、图片命令、间距行号和整图标签', () => {
  for (const nl of ['\n', '\r\n']) {
    const source = sample.replaceAll('\n', nl)
    const out = flowSmallPanels(source)
    assert.equal(out.match(/\\ContinuedFloat\b/g)?.length, 1)
    assert.equal(out.match(/\\label\{gallery:sample\}/g)?.length, 1)
    assert.equal(out.match(/\\caption\{完整的图像说明。\}/g)?.length, 1)
    assert.equal(out.match(/\\begin\{figure\*\}\[p\]/g)?.length, 2)
    assert.match(out, /\\fontsize\{7\}\{8\.54\}\\selectfont\{\}#2/)
    assert.ok(out.startsWith(intro.replaceAll('\n', nl)))
    const a = source.split(nl), b = out.split(nl)
    assert.equal(a.length, b.length)
    for (const [i, line] of a.entries()) {
      if (/^\\(?:Picture|Instruction|Pair)\{|^图后|^接下来/.test(line)) {
        assert.ok(b[i].includes(line.replace(/\\\\$/, '')), line)
      }
    }
    const calls = (s: string) => [...s.matchAll(/\\(?:Picture|Instruction|Pair)\{[^}]*\}\{[^}]*\}(?:\{[^}]*\})?/g)].map(m => m[0])
    assert.equal(calls(out).length, 16)
    assert.deepEqual(calls(out), calls(source))
    assert.equal(flowSmallPanels(out), out)
    const result = sanitizePreamble(source)
    assert.match(result.tex, /\\ContinuedFloat/)
    assert.equal(result.tex.split('\n').length, a.length)
  }
})

test('按调用结构识别，允许不同的命令名、四栏宽度和图片目录', () => {
  const other = sample.replaceAll('Instruction', 'Directions').replaceAll('Picture', 'Screenshot')
    .replaceAll('.24\\textwidth', '0.235\\textwidth').replaceAll('images/', 'appendix/figures/')
  const out = flowSmallPanels(other)
  assert.match(out, /\\ContinuedFloat/)
  assert.ok(out.includes(tex`\includegraphics[width=\linewidth]{appendix/figures/#1.jpg}`))
})

test('普通照片、独立子图编号、宏参数、手工编排和不完整输入保持原样', () => {
  for (const source of [
    sample.replace('subcaption', 'subfig'),
    sample.replace('subcaption', 'subcaptionbox'),
    sample.replace('fontsize{3}', 'fontsize{8}'),
    sample.replaceAll(/[\u3400-\u9fff]/g, 'a'),
    sample.replaceAll('.24\\textwidth', '.24\\textwidthextra'),
    sample.replaceAll('.24\\textwidth', '1.24\\textwidth'),
    sample.replace('.24\\textwidth', '.23\\textwidth'),
    sample.replace('第一组', '第一组\\label{panel:a}'),
    sample.replace('左侧图', '左侧图\\footnote{保留脚注}'),
    sample.replace('\\Picture{a}', '\\Picture中文{a}'),
    sample.replace('\\Picture{a}', '\\Picture*{a}'),
    sample.replace('左侧图}', '左侧图}紧随的正文'),
    sample.replace('\\Picture{a}', '\\hspace{2mm}\\Picture{a}'),
    sample.replace('\\Picture{a}', '\\Picture{a}% 作者说明\n'),
    sample.replace('新示意}\\\\', '新示意}\\\\[5pt]'),
    sample.replace('新示意}\\\\', '新示意}\n\n'),
    sample.replace('成对示意}\\\\', '成对示意}\\\\[1em]'),
    sample.replace('左侧图', '长'.repeat(350)),
    sample.replace('接下来', '长'.repeat(2000)),
    sample.replace('完整的图像说明。', '长'.repeat(1200)),
    sample.replace('\\begin{document}', '\\begin{document}\n\\renewcommand{\\Picture}[2]{#1}'),
    sample.replace('\\begin{figure*}', '\\end{document}\n\\begin{figure*}'),
    sample.replace('-4mm', '-30mm'),
    sample.replace('\\begin{figure*}', '\\begin{figure*}[h]'),
    sample.replace('\\begin{figure*}', '正文\\begin{figure*}'),
    sample.replace('\\end{figure*}', '\\end{figure*}正文'),
    sample.replace('\\label{gallery:sample}', ''),
    sample.replace('\\Picture{a}{左侧图}', ''),
    sample.replace('\\end{figure*}', ''),
    sample.replace('\\Picture{b}', '\\Unknown{b}'),
    '\\begin{lstlisting}\n' + sample + '\n\\end{lstlisting}',
    '\\iffalse\n' + sample + '\n\\fi',
  ]) assert.ok(flowSmallPanels(source) === source)
})

test('XeLaTeX 续图保留全部图片和图号，后一张图仍按顺序编号',
  { skip: !resolveBin('xelatex') && '未安装 XeLaTeX' }, async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-gallery-'))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    // Keep this fixture independent of installed CJK fonts and image files.
    const doc = flowSmallPanels(sample)
      .replace('（续）', 'continued')
      .replace(/[\u3400-\u9fff]+/g, 'test content')
      .replace('\\begin{document}', tex`\newcount\pictures
\renewcommand{\includegraphics}[2][]{\global\advance\pictures by1\relax\rule{.7\linewidth}{7pt}}
\begin{document}
\setcounter{figure}{6}`)
      .replace('\\end{document}', tex`\begin{figure*}\caption{Next}\label{next}\end{figure*}
\typeout{AZPICTURES:\the\pictures}
\end{document}`)
    await fs.writeFile(path.join(dir, 'main.tex'), doc)
    const result = await runLatex('xelatex', dir, 'main.tex', { draft: true, enableInstaller: false })
    if (/File .subcaption\.sty. not found/.test(result.stdout)) return t.skip('未安装 subcaption')
    assert.equal(result.code, 0, result.stdout.slice(-1100))
    const aux = await fs.readFile(path.join(dir, 'main.aux'), 'utf8')
    const log = await fs.readFile(path.join(dir, 'main.log'), 'utf8')
    assert.match(aux, /\\newlabel\{gallery:sample\}\{\{7\}/)
    assert.match(aux, /\\newlabel\{next\}\{\{8\}/)
    assert.match(log, /^AZPICTURES:15$/m)
    assert.doesNotMatch(log, /^Overfull /m)
  })
