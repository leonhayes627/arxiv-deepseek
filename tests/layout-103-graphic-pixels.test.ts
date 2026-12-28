import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { graphicPixels, graphicPixelSupport } from '../src/lib/latex/graphic-pixels'
import { injectChinese, sanitizePreamble } from '../src/lib/latex/preamble'

const tex = String.raw
const px = (value: string) => '\\ArxivZhGraphicPx{' + value + '}'

test('图像宽高和四维裁剪支持不同符号、标准单位、星号、转发文件名和换行', () => {
  const src = tex`\newcommand{\panel}[1]{%
  \includegraphics*[width={ 360 px },trim={-18px +44px .25px 2.5px},clip]{#1}}
\includegraphics[totalheight = 75px, keepaspectratio]{data/240px.png}
\includegraphics [height=1px,viewport={ 2px 0pt 40bp 96.2px },alt={width=2px, 200px chart}]{demo.pdf}
\includegraphics[bb=0 0 4px 6px, % leave 14px
  width=\linewidth]{figs/scale}
\includegraphics[trim={ 1px
2px 3px 4px }]{p}`.replaceAll('\n', '\r\n')
  const fixed = graphicPixels(src)
  assert.equal(fixed, src.replace('360 px', px('360')).replace('-18px +44px .25px 2.5px',
    ['-18', '+44', '.25', '2.5'].map(px).join(' ')).replace(' 75px', ' ' + px('75'))
    .replace('height=1px', 'height=' + px('1')).replace('2px 0pt 40bp 96.2px', px('2') + ' 0pt 40bp ' + px('96.2'))
    .replace('4px 6px', px('4') + ' ' + px('6'))
    .replace('1px\r\n2px 3px 4px', px('1') + '\r\n' + ['2', '3', '4'].map(px).join(' ')))
  assert.equal(graphicPixels(fixed), fixed)
})

test('横跨注释的裁剪参数只转换四个有效坐标，保留注释中的旧参数', () => {
  const src = tex`\includegraphics[trim={15px 8px % older 19px and 12px
2pt 15px}, clip, width=220px]{measured.png}`
  const actual = graphicPixels(src)
  assert.equal(actual, src.replaceAll('15px', px('15')).replace('8px', px('8')).replace('220px', px('220')))
  assert.equal(graphicPixels(actual), actual)
})

test('不改模型名、引用键、注释、源码示例、路径、复合表达式和未确认裁剪范围', () => {
  const image = tex`\includegraphics[width=80px]{name_32px.pdf}`
  for (const raw of [
    tex`The scale at 22px is described by \cite{experiment:2000px}.`,
    tex`\includegraphics[width=.8\linewidth,alt={input, width=200px}]{folder/64px.jpg}`,
    tex`\includegraphics[width=\dimexpr100px+3pt\relax]{p}`,
    tex`\includegraphics[height=#1px,trim={0px 2px #1 0px}]{#2}`,
    tex`\includegraphics[trim=1px 0 2px]{p}`,
    tex`\includegraphics[trim={1px 0 4 2px 5px}]{p}`,
    tex`\includegraphics[width=128px][0,1]{p}`,
    tex`\includegraphics[width=128px]{unfinished`,
    tex`\includegraphics[width=128px`,
    tex`\includegraphics[width=4cm]{` + image + '}',
    tex`\detokenize{` + image + '}',
    tex`\string` + image,
    tex`\noexpand` + image,
    tex`\verb|` + image + '|',
    tex`\begin{lstlisting}` + image + tex`\end{lstlisting}`,
    tex`\iffalse ` + image + tex`\fi`,
    tex`\pxdimen=.75bp ` + image,
    tex`\pdfpxdimen=1pt ` + image,
    '% ' + image,
    tex`\includegraphics[width=` + ' '.repeat(7800) + '99px{}]{p}',
  ]) assert.equal(graphicPixels(raw), raw)
})

test('子文件清洗可使用主文件提供的单位宏，已有中文模板、重复注入和自定义像素比例受保护', () => {
  const child = sanitizePreamble(tex`\includegraphics[width=15px]{plot}`)
  assert.ok(child.tex.includes(px('15')))
  assert.equal(child.notes.filter(n => n.includes('px')).length, 1)
  const input = tex`\documentclass{ctexart}\begin{document}\input{child}\end{document}`
  const result = injectChinese(input)
  const helper = graphicPixelSupport(input)
  assert.ok(result.tex.includes(helper) && result.tex.indexOf(helper) < result.tex.indexOf('\\input{child}'))
  assert.equal(injectChinese(result.tex).tex.split(helper).length, 2)
  const custom = input.replace('\\input', '\\pxdimen=0.75bp\\input')
  const saved = injectChinese(custom).tex
  assert.ok(saved.includes(graphicPixelSupport(custom)))
  assert.ok(!saved.includes(helper))
})

test('XeLaTeX 可按实际像素宽度排图，LuaTeX 对默认和自定像素宽度及裁剪保持逐 sp 一致', {
  skip: !resolveBin('xelatex') && '需要 XeLaTeX',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-pixels-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const graphic = tex`\documentclass{article}\begin{document}\rule{60pt}{35pt}\end{document}`
  await fs.writeFile(path.join(dir, 'chart.tex'), graphic)
  const make = await runLatex('xelatex', dir, 'chart.tex', { draft: false, enableInstaller: false })
  assert.equal(make.code, 0, make.stdout.slice(-800))
  const sample = tex`\measure{W}{\includegraphics[width=360px]{chart.pdf}}
\measure{C}{\includegraphics[trim={12px 23px % previous 17px
  -4px 9.5px},clip]{chart.pdf}}`
  for (const engine of ['xelatex', 'lualatex'] as const) {
    if (!resolveBin(engine)) continue
    const fixed = graphicPixels(sample)
    const src = [
      tex`\documentclass{article}\usepackage{graphicx}`, graphicPixelSupport(''),
      tex`\newcommand{\measure}[2]{\setbox0=\hbox{#2}\typeout{AZ#1:\number\wd0:\number\ht0}}
\begin{document}`, fixed,
      engine === 'xelatex' ? tex`\dimen0=1bp\typeout{AZBP:\number\dimen0}` :
        [sample, tex`\ifdefined\pxdimen\pxdimen=.75bp\else\pdfpxdimen=.75bp\fi`, fixed, sample].join('\n'),
      tex`\end{document}`,
    ].join('\n')
    await fs.writeFile(path.join(dir, engine + '.tex'), src)
    const run = await runLatex(engine, dir, engine + '.tex', { enableInstaller: false, draft: true })
    assert.equal(run.code, 0, run.stdout.slice(-800))
    const log = await fs.readFile(path.join(dir, engine + '.log'), 'utf8')
    const dimensions = [...log.matchAll(/^AZ[WC]:(\d+):(\d+)/gm)].map(m => [Number(m[1]), Number(m[2])])
    if (engine === 'xelatex') {
      assert.equal(dimensions.length, 2)
      assert.equal(dimensions[0][0], 360 * Number(/^AZBP:(\d+)/m.exec(log)?.[1]))
      assert.ok(dimensions[1].every(d => d > 0))
    } else {
      assert.equal(dimensions.length, 8)
      for (const n of [0, 1, 4, 5]) assert.deepEqual(dimensions[n], dimensions[n + 2])
      assert.notDeepEqual(dimensions[0], dimensions[4])
    }
  }
})
