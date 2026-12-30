import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { layoutSource } from '../src/lib/latex/layout-source'
import { inspectLog } from '../src/lib/latex/layout-log'
import { applyLayoutPlan, measureColumns, measureHeights, responsiveLayout } from '../src/lib/latex/responsive'
import { compilePaper, installedEngines, resolveBin } from '../src/lib/latex/compile'
import { injectChinese } from '../src/lib/latex/preamble'
import { nativeCompatibility } from '../src/lib/latex/native-compat'

const tex = String.raw
const sp = (...v: number[]) => v.map(n => Math.round(n * 65536)).join(':')
const frame = 'AZP:0:' + sp(612, 792, 72, 72) + '\nAZM:' + sp(468, 648, 225, 18)
const overflow = 'Overfull \\vbox (1.85829pt too high) has occurred while \\output is active'
const box = (line: number, width: number, height: number, x = 72) =>
  'AZB:F:' + line + ':' + sp(width, height, 0, x, 150)

test('环绕图表必须实际写入页面，不让其他图表的重复位置掩盖遗漏', () => {
  const mark = (line: number) => 'arxiv-zh-fit: wrap line ' + line
  const shipped = (line: number, y: number) => 'AZB:W:' + line + ':' + sp(130, 70, 0, 72, y)
  const good = [mark(10), mark(20), frame, shipped(20, 190), shipped(10, 380)].join('\n')
  assert.equal(inspectLog(good).wrapRisk, false)
  const missing = inspectLog(good.replace(shipped(10, 380), shipped(20, 380)))
  assert.equal(missing.wrapRisk, true)
  assert.equal(missing.issues.find(item => item.kind === 'wrap')?.line, 10)
  assert.equal(inspectLog(frame + '\n' + shipped(30, 300)).wrapRisk, false)
})

test('同页通栏和窄栏图表共用高度，左右栏和相邻页独立计量', () => {
  const measure = (...rows: string[]) => measureHeights([overflow, frame, ...rows].join('\n')).floats!
  const large = box(1196, 468, 512), small = box(1227, 225, 99)
  assert.deepEqual([...measure(large, small).keys()], ['1196:' + sp(512)])
  assert.equal(measure(large, frame, small).size, 0)
  assert.equal(measure(box(1, 225, 364), box(2, 225, 260, 315)).size, 0)
  assert.equal(measure(large, box(2, 225, 30), box(3, 225, 31, 315)).size, 0)
})

test('只对真实溢出的窄表头和公式说明放宽列宽，增量和可写指令仍有上限', () => {
  const stub = '15:' + sp(2.845), annotation = '99999:' + sp(165)
  const line = (key: string, n: number) => 'AZCELL:' + key + '\nOverfull \\hbox (' + n + 'pt too wide) in paragraph\nAZEND'
  const plan = measureColumns([line(stub, 3.42), line(annotation, 9.64), line('32:' + sp(165), 3),
    line('23:' + sp(2.85), 12), line('99999:' + sp(198), 4)].join('\n'))
  assert.deepEqual([...plan.keys()], [stub, annotation])
  const out = applyLayoutPlan(responsiveLayout, plan)
  for (const key of plan.keys()) assert.ok(out.includes('azw:' + key + '\\endcsname'))
})

test('附录和文献前的短段落按需收紧行距，强制分页、公式和代码保持原样', () => {
  const text = '中文排版最后一个段落。'.repeat(10)
  const fit = (input: string) => nativeCompatibility('\\documentclass{article}\n\\begin{document}\n' + input + '\n\\end{document}', [])
  for (const suffix of ['\\newpage\n\n\\appendix', '\\clearpage\\bibliography{refs}']) {
    const source = '\\section{结论}\r\n\r\n' + text + '\r\n\r\n' + suffix
    const out = fit(source)
    assert.ok(out.includes('\\begingroup\\widowpenalty=10000'))
    assert.ok(out.includes(text + '\\par\\endgroup\r\n\r\n' + suffix))
    assert.equal(out, nativeCompatibility(out, []))
    for (const other of [source.replace(text, '$x$' + text), source.replace(text, text.repeat(5)),
      source.replace(suffix, '\\newpage\\section{正文}'), '\\begin{verbatim}\n' + source + '\n\\end{verbatim}']) {
      assert.ok(!fit(other).includes('\\widowpenalty'))
    }
  }
})

test('独立目录只在多出少量内容时压缩，不删除作者分页或正文里的目录', () => {
  const fit = (input: string) => nativeCompatibility('\\documentclass{article}\n\\begin{document}\n' + input + '\n\\end{document}', [])
  const source = tex`\clearpage\tableofcontents\clearpage`
  const out = fit(source)
  assert.ok(out.includes('AZTOCSTART'))
  assert.equal(out.split('\\clearpage').length, 3)
  assert.ok(!fit('\\tableofcontents\\section{Start}').includes('AZTOCSTART'))
  const toc = (total: number, pages: number) =>
    measureHeights('AZTOCSTART\n' + (frame + '\n').repeat(pages) + 'AZTOCEND:' + sp(total, 648))
  assert.equal(toc(670, 0).compactToc, true)
  assert.equal(toc(32, 1).compactToc, true)
  assert.ok(!toc(492, 1).compactToc && !toc(394, 0).compactToc && !toc(30, 2).compactToc)
})

test('仅测量独立居中单图与旋转的零宽列，保留图片裁切、叠加定位与示例', () => {
  const figure = tex`\centering
\hbox{\includegraphics[scale=0.3, trim={2 3 4 5}, clip]
{my_chart.png}}`
  const row = tex`\multirow{5}{0em}{\rotatebox[origin=c]{90}{Label}}`
  assert.equal(layoutSource(figure), figure.replace('\\hbox', '\\ArxivZhGraphicBox'))
  assert.equal(layoutSource(row), row.replace('0em', '*'))
  for (const other of [figure.replace('\\centering', '\\setbox0='), figure.replace('}}', '}\\hss}'),
    row.replace('90', '30'), '% ' + row, '\\begin{verbatim}\n' + figure + '\n\\end{verbatim}']) {
    assert.equal(layoutSource(other), other)
  }
})

test('跨栏图的 center 环境不能让末尾的大负间距把表题压入图注', () => {
  const figure = tex`\begin{figure*}[t]
\begin{center}\includegraphics[width=.8\linewidth]{img}\end{center}
\vspace{-14pt}\caption{Caption}\vspace{-18pt}\label{chart}
\end{figure*}`
  assert.equal(layoutSource(figure), figure.replace('\\vspace{-18pt}', '\\relax'))
  for (const other of [figure.replace('-18pt', '-2pt'), figure.replace('\\end{center}', ''), figure.replace('[t]', '[H]')]) {
    assert.equal(layoutSource(other), other)
  }
})

test('仅将列宽固定且每行字体相同的旧 tabu 表转换为 tabular', () => {
  const table = tex`\begin{tabu}[ht]{@{}l*{2}{c}@{} }
\rowfont{\footnotesize} Label & A & B \tabularnewline
\rowfont{\footnotesize} Unit & 10 & 20 \tabularnewline\end{tabu}`
  const patched = layoutSource(table)
  assert.ok(patched.includes(tex`\footnotesize\begin{tabular}{@{}l*{2}{c}@{} }`))
  assert.ok(patched.includes('Unit & 10 & 20'))
  assert.ok(!patched.includes('\\rowfont'))
  assert.equal(layoutSource(patched), patched)
  for (const other of [table.replace('{c}', '{X}'), table.replace('footnotesize', 'small'),
    table.replace('Unit', '% comment\nUnit')]) assert.equal(layoutSource(other), other)
})

test('真实三段式表格及其嵌套表头、表注、引用完整写入成品', {
  skip: !installedEngines().length || !resolveBin('pdftotext'),
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'three-part-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const input = tex`\documentclass{article}
\usepackage{booktabs,threeparttable,graphicx}
\begin{document}
表格引用 \ref{scores}。
\begin{table*}[ht]\centering
\begin{threeparttable}[t]
\caption{图像评测指标}\label{scores}
\begin{tabular}{lc}
\toprule
\begin{tabular}{@{}c@{}}输入\\分辨率\end{tabular} & 数值 \\
\midrule
实验组 & 97.42 \\
\bottomrule
\end{tabular}
\begin{tablenotes}\item[1] 数据来源说明\end{tablenotes}
\end{threeparttable}
\end{table*}
\end{document}`
  await fs.writeFile(path.join(dir, 'main.tex'), injectChinese(input).tex)
  const result = await compilePaper({ cwd: dir, mainFile: 'main.tex' })
  assert.ok(result.ok, result.errors[0]?.message)
  const text = execFileSync(resolveBin('pdftotext'), ['-enc', 'UTF-8', result.pdfPath!, '-'],
    { cwd: dir, windowsHide: true }).toString().replace(/\s/g, '')
  for (const fragment of ['表格引用1', '图像评测指标', '分辨率', '97.42', '数据来源说明']) assert.ok(text.includes(fragment), fragment)
  assert.deepEqual(inspectLog(result.log).issues, [])
})

test('很长的中文论文库路径仍能找到图像，编译前后文件名与输出路径不变', {
  skip: process.platform !== 'win32' || !installedEngines().length,
}, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'arxiv-long-'))
  t.after(() => fs.rm(temp, { recursive: true, force: true, maxRetries: 3 }))
  const dir = path.join(temp, '中文论文库', 'layout-'.repeat(13), 'build')
  const fig = 'f'.repeat(128) + '.pdf'
  const rel = 'Figures/' + fig
  const asset = path.join(dir, rel)
  assert.ok(asset.length > 260)
  await fs.mkdir(path.dirname(asset), { recursive: true })
  const source = tex`\documentclass{article}\begin{document}\rule{8mm}{8mm}\end{document}`
  await fs.writeFile(path.join(temp, 'image.tex'), source)
  const image = await compilePaper({ cwd: temp, mainFile: 'image.tex' })
  assert.ok(image.ok, image.errors[0]?.message)
  await fs.copyFile(image.pdfPath!, asset)
  const entry = path.join(dir, 'main.tex')
  const main = tex`\documentclass{article}
\usepackage{graphicx}
\graphicspath{{Figures/}}
\begin{document}\includegraphics[width=2cm]{` + fig + tex`}\end{document}`
  await fs.writeFile(entry, main)
  const result = await compilePaper({ cwd: dir, mainFile: 'main.tex', sourceFiles: ['main.tex', rel] })
  assert.ok(result.ok, result.errors[0]?.message)
  assert.equal(result.pdfPath, path.join(dir, 'main.pdf'))
  assert.ok((await fs.stat(result.pdfPath!)).size > 100)
  assert.deepEqual(await fs.readFile(asset), await fs.readFile(image.pdfPath!))
})
