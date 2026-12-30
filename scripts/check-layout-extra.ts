import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { repairTranslations } from '../src/lib/latex/repair'
import type { Segment } from '../src/lib/types'
import { compilePaper, resolveBin } from '../src/lib/latex/compile'
import { injectChinese } from '../src/lib/latex/preamble'
import { auditPdf } from '../src/lib/latex/pdf-audit'

const fixture = String.raw`\documentclass[10pt]{article}
\usepackage[paperwidth=350bp,paperheight=480bp,margin=50bp]{geometry}
\usepackage{amsmath,amssymb,graphicx,multirow,array,wrapfig,caption,hyperref}
\newcommand{\bigexpr}{\sum_{k=1}^n\frac{j^k}{n^2}+\underbrace{a_1+a_2+a_3+\cdots+a_{30}}_{30}+\lambda\times\sum_{k=1}^{\infty}\frac{x_k}{1+y^2_k}+b+c+d+12}
\pagestyle{empty}
\begin{document}
验证公式 \eqref{eq:first}、\eqref{eq:group} 和 \eqref{eq:last}。
\begin{equation}\label{eq:first}x=\bigexpr\end{equation}
\begin{equation*}x=\bigexpr\end{equation*}
\[y=\bigexpr\]
\begin{gather}
 y=\bigexpr \label{eq:group} \\
 2z=1
\end{gather}
\begin{align}
 x &= \bigexpr \label{eq:last} \\
 b &= z+5
\end{align}
\begin{equation}a^2+b^2=c^2\end{equation}
\clearpage
\begin{figure}[htbp]
\begin{minipage}{.5\linewidth}
\includegraphics[width=\linewidth]{red.png}
\end{minipage}
\begin{minipage}{.5\linewidth}
\includegraphics[width=\linewidth]{red.png}
\end{minipage}
\caption{PANELS}
\end{figure}
\begin{table}[htbp]
\centering
\begin{tabular}{lp{31pt}l}
\multirow{3}{*}{\includegraphics[height=48pt]{red.png}} & \mbox{1234.567} & SCORE \\
 & 9 & BB \\ & 4 & CC
\end{tabular}
\caption{ROWS}
\end{table}
\clearpage
两个环绕图与表应有各自的图注。参见图~\ref{fig:first}、图~\ref{fig:second} 和表~\ref{tab:last}。
\begin{wrapfigure}[4]{r}[1cm]{.5\linewidth}
\centering\rule{.8\linewidth}{48pt}
\caption{FIRST}\label{fig:first}
\end{wrapfigure}
\begin{wrapfigure}{l}{.46\linewidth}
\centering\rule{\linewidth}{58pt}
\caption{SECOND}\label{fig:second}
\end{wrapfigure}
\begin{wraptable}{r}{.45\linewidth}
\centering\begin{tabular}{lc}A & 15\end{tabular}
\caption{THIRD}\label{tab:last}
\end{wraptable}
核对图表末尾的正文。
\end{document}`

const templates = String.raw`\documentclass{article}
\usepackage[paperwidth=400bp,paperheight=600bp,margin=45bp]{geometry}
\usepackage{amsmath,graphicx,tabularx,float,caption}
% \usepackage{minted}
\usepackage[frozencache]{minted}
\usepackage{hyperref}
\newcolumntype{Y}{>{\centering\arraybackslash}X}
\newbox\tablebox
\begin{document}
参看公式 \eqref{a}、\eqref{b} 和 \eqref{alias}。行内程序 \mintinline{python}{n % 3}。
\begin{eqnarray}
x &=& a + b + c \label{a}\\
y &=& a+b+c+d+e+f+g+h+i+j+k+l+m+n+o+p+q+r+s \label{b}
\end{eqnarray}
\begin{eqnarray}
z &=& 3 \label{original}\label{alias}
\end{eqnarray}
\begin{listing}[htbp]
\inputminted[linenos,firstline=2,lastline=2]{python}{snippet.py}
\caption{CODE}
\end{listing}
\begin{minted}[linenos,fontsize=\small]{python}
# KEEPCOMMENT and a literal \usepackage{minted}
print("KEEPLINE", a_b % 3)
\end{minted}
\begin{figure}[!ct]
\centering
\begin{minipage}{.47\linewidth}
  \begin{table}[H]\centering
    \begin{tabular}{cc} A & B \\ 1 & 2 \end{tabular}
    \caption{INNER}
  \end{table}
\end{minipage}\hfill
\begin{minipage}{.47\linewidth}
  \includegraphics[width=2\textwidth]{red.png}
\end{minipage}
\caption{OUTER}
\end{figure}
\clearpage
\begin{table}[htbp]
\centering
\begin{tabularx}{\linewidth}{l|YYYYYYYY}
One & 123.45 & 456.78 & 111.11 & 283.30 & 777.11 & 54.55 & 11.74 & 818.13\\
Two & 123.45 & 456.78 & 111.11 & 283.30 & 777.11 & 54.55 & 11.74 & 818.13\\
Tri & 123.45 & 456.78 & 111.11 & 283.30 & 777.11 & 54.55 & 11.74 & 818.13\\
\end{tabularx}
\caption{DENSE}
\end{table}
\begin{table}[htbp]
\setbox\tablebox=\vbox{\halign{#\hfil&#\hfil\cr
  LEFT\quad\rule{325pt}{1pt}&RIGHT\cr}}
$$\hss\copy\tablebox\hss$$
\caption{SAVED}
\end{table}
\end{document}`

// The width of a tabular* is its requested width, even when the last cell
// extends beyond it. A p column can also paint on top of the next cell.
const fixedWidths = String.raw`\documentclass[10pt]{article}
\usepackage[paperwidth=350bp,paperheight=500bp,margin=50bp]{geometry}
\usepackage{array,float,graphicx,hyperref}
\pagestyle{empty}
\begin{document}
\begin{table}[H]\centering
\begin{tabular*}{.65\linewidth}{@{}l@{\extracolsep{\fill}}r@{}}
\hline
\rule{165bp}{3bp}& ENDMARK\\
A & 123.4\\ \hline
\end{tabular*}
\caption{OVER}\label{t:over}
\end{table}
\begin{table}[H]\centering
\begin{tabular*}{.65\linewidth}{@{}l@{\extracolsep{\fill}}r@{}}
\hline
LEFT & RIGHT\\
A & 123.4\\ \hline
\end{tabular*}
\caption{FILL}\label{t:fill}
\end{table}
\begin{table}[H]\centering
\begin{tabular*}{\linewidth}[t]{@{}p{24pt}@{\extracolsep{\fill}}r@{}}
\hline
\mbox{1234.567} & NARROW\\
A & 123.4\\ \hline
\end{tabular*}
\caption{CELL}\label{t:narrow}
\end{table}
\begin{table}[H]\centering
\begin{tabular*}{\linewidth}[b]{@{}p{24pt}@{\extracolsep{\fill}}r@{}}
\hline
\mbox{1234.567}& \rule{230bp}{4bp}\\
A & 123.4\\ \hline
\end{tabular*}
\caption{BOTH}\label{t:both}
\end{table}
\begin{table}[H]\centering
\begin{tabular}{@{}p{24pt}r@{}}
\hline
\mbox{1234.567} & \rule{230bp}{4bp}\\
A & 123.4\\ \hline
\end{tabular}
\caption{PLAIN}\label{t:plain}
\end{table}
对照表~\ref{t:over}、\ref{t:fill}、\ref{t:narrow}、\ref{t:both} 和 \ref{t:plain}。
\end{document}`

const shifted = String.raw`\documentclass[10pt]{article}
\usepackage[paperwidth=350bp,paperheight=600bp,margin=50bp]{geometry}
\usepackage{amsmath,graphicx,float,hyperref}
\pagestyle{empty}
\begin{document}
\begin{figure}[H]\centering
\hspace*{-130bp}\includegraphics[width=1.3\linewidth]{red.png}
\caption{LEAD}
\end{figure}
\begin{figure}[H]\centering
\includegraphics[width=\linewidth]{red.png}\hspace*{-70bp}
\caption{TRAIL}
\end{figure}
\begin{figure}[H]\centering
\hspace*{-20bp}\includegraphics[width=.5\linewidth]{red.png}
\caption{SAFE}
\end{figure}
\clearpage
\begin{figure}[H]\centering
\includegraphics[width=.5\linewidth]{red.png}
\includegraphics[width=.5\linewidth]{red.png}
\caption{PAIR}
\end{figure}
\begin{figure}[H]\centering
\hspace*{-1.5cm}\includegraphics*[width=.94\linewidth,trim=1bp 0bp 1bp 0bp,clip]{red.png}
\caption{CROP}
\end{figure}
\clearpage
\newcommand{\wide}{a+b+c+d+e+f+g+h+i+j+k+l+m+n+o+p+q+r}
\begin{multline}\label{m1}
x=\wide+s\\*[.4ex]+3\\+4
\end{multline}
\begin{multline}
x=3\\[3pt]+\wide+s\label{m2}
\end{multline}
\begin{multline}
\wide+s\\+\wide+s\tag{LONG}\label{m3}
\end{multline}
\begin{multline*}
x=\wide+s\\+3
\end{multline*}
\begin{flalign}
x&=\wide & \label{m4}\\ y&=3 &\label{m5}
\end{flalign}
\begin{flalign*}
m&=4,&x&=\wide\\ n&=5, & y&=3
\end{flalign*}
\begin{align}
m&=4,&x&=\wide\label{m6}\\ n&=5, & y&=3 \label{m7}
\end{align}
\begin{equation}\label{m8}a+b=2\end{equation}
检查 \eqref{m1} 至 \eqref{m8} 及 \eqref{m3}。
\clearpage
\twocolumn
\begin{figure}[H]\centering
\begin{minipage}{.5\textwidth}\includegraphics[width=\linewidth]{red.png}\end{minipage}%
\begin{minipage}{.5\textwidth}\includegraphics[width=\linewidth]{red.png}\end{minipage}
\caption{NARROWPANELS}
\end{figure}
\begin{figure}[H]\centering
\includegraphics[width=.5\textwidth]{red.png}%
\includegraphics[width=.5\textwidth]{red.png}
\caption{NARROWPAIR}
\end{figure}
\end{document}`

function checkRedRows(pdf: string, page: number, expected: number[][]) {
  // Measure painted pixels. A cropped image's original bounding box
  // extends beyond the active clipping path and would give a false alarm.
  const scale = 3
  const image = execFileSync(resolveBin('pdftoppm'), ['-f', String(page), '-singlefile', '-r', String(72 * scale), pdf],
    { windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
  const header = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(image.subarray(0, 64).toString('ascii'))
  assert.ok(header)
  const rows: number[][] = []
  let offset = header[0].length
  for (let y = 0; y < Number(header[2]); y++) {
    for (let x = 0; x < Number(header[1]); x++, offset += 3) {
      if (image[offset] < 210 || image[offset + 1] > 35 || image[offset + 2] > 35) continue
      const last = rows.at(-1)
      if (!last || y > last[3] + 1) rows.push([x, x, y, y])
      else {
        last[0] = Math.min(last[0], x)
        last[1] = Math.max(last[1], x)
        last[3] = y
      }
    }
  }
  assert.equal(rows.length, expected.length, JSON.stringify(rows))
  for (const [i, [left, right, height]] of expected.entries()) {
    const [x1, x2, y1, y2] = rows[i]
    assert.ok(Math.abs(x1 / scale - left) < 2 && Math.abs((x2 + 1) / scale - right) < 2 &&
      Math.abs((y2 + 1 - y1) / scale - height) < 2,
      '图片偏移、换行或裁切异常 ' + JSON.stringify(rows))
  }
}

const damaged = String.raw`\documentclass{article}
\usepackage[paperwidth=350bp,paperheight=480bp,margin=50bp]{geometry}
\pagestyle{empty}
\begin{document}
\noindent\hspace*{-55bp}\rule{90bp}{15bp}
\clearpage
\null\clearpage
后一页有文字。
\clearpage
\noindent 中文标题与段落内容\par\vspace{-9.5pt}
\noindent\hspace{9pt}重叠的第二段文字。
\end{document}`

export async function checkAdvanced(dir: string) {
  const compile = async (name: string, tex: string) => {
    const mainFile = name + '.tex'
    await fs.writeFile(path.join(dir, mainFile), injectChinese(tex).tex)
    const result = await compilePaper({ cwd: dir, mainFile })
    assert.ok(result.ok && result.pdfPath, JSON.stringify(result.errors))
    const report = await auditPdf(result.pdfPath, result.log)
    return { log: result.log, report, pdf: result.pdfPath }
  }

  const titleBlock = await compile('authorblock', String.raw`\documentclass{article}
\usepackage{authblk,graphicx}
\title{Title with author affiliations}
\author[1]{AUTHORCHECK}
\affil[1]{Institute of Applied Science}
\date{}
\begin{document}
\maketitle
验证作者栏下方的正文表格。
\begin{table}[h]
\centering
\begin{tabular}{cc}
BODYCHECK & \rule{470pt}{2pt}\\
\end{tabular}
\caption{Table after the author block}
\end{table}
\end{document}`)
  assert.equal(titleBlock.report.status, 'pass', JSON.stringify(titleBlock.report))
  assert.match(titleBlock.log, /arxiv-zh-fit: table line/)
  assert.doesNotMatch(titleBlock.log, /Overfull |Not allowed in LR mode/)
  const titleText = execFileSync(resolveBin('pdftotext'), ['-layout', titleBlock.pdf, '-'], { cwd: dir, windowsHide: true }).toString()
  for (const word of ['AUTHORCHECK', 'BODYCHECK']) assert.ok(titleText.includes(word), word)

  const { log, report, pdf } = await compile('complex', fixture)
  assert.equal(report.status, 'pass', JSON.stringify(report))
  assert.equal(report.boxes, 5)
  assert.doesNotMatch(log, /Overfull |undefined references|Collision between/)
  assert.equal((log.match(/arxiv-zh-fit: math line/g) ?? []).length, 5)
  assert.equal((log.match(/arxiv-zh-fit: block line/g) ?? []).length, 3)
  assert.match(log, /arxiv-zh-fit: row line/)
  assert.match(log, /AZFIX:/)
  const body = execFileSync(resolveBin('pdftotext'), ['-layout', pdf, '-'], { cwd: dir, windowsHide: true }).toString()
  for (const item of ['PANELS', 'ROWS', '1234.567', 'SCORE', 'FIRST', 'SECOND', 'THIRD']) assert.ok(body.includes(item), item)
  const aux = await fs.readFile(path.join(dir, 'complex.aux'), 'utf8')
  for (const [label, n] of [['eq:first', 1], ['eq:group', 2], ['eq:last', 4]] as const) {
    assert.ok(aux.includes('\\newlabel{' + label + '}{{' + n + '}'), label + ' 编号不正确')
  }
  await fs.writeFile(path.join(dir, 'snippet.py'), 'SKIPME\nprint("EXTERNAL")\nSKIPLAST\n')
  const combined = await compile('templates', templates)
  assert.equal(combined.report.status, 'pass', JSON.stringify(combined.report))
  assert.equal(combined.report.textPages, combined.report.pages)
  assert.doesNotMatch(combined.log, /Overfull |undefined references|Multiple \\label/)
  assert.match(combined.log, /arxiv-zh-fit: table line/)
  const rendered = execFileSync(resolveBin('pdftotext'), ['-layout', combined.pdf, '-'], { cwd: dir, windowsHide: true }).toString()
  assert.doesNotMatch(rendered, /SKIPME|SKIPLAST|\?\?/)
  for (const item of ['KEEPCOMMENT', 'KEEPLINE', 'EXTERNAL', 'CODE', 'INNER', 'OUTER', '818.13', 'DENSE', 'LEFT', 'RIGHT', 'SAVED']) {
    assert.ok(rendered.includes(item), '未找到排版样本 ' + item)
  }
  const refs = await fs.readFile(path.join(dir, 'templates.aux'), 'utf8')
  for (const [key, n] of [['a', 1], ['b', 2], ['original', 3], ['alias', 3]] as const) {
    assert.ok(refs.includes('\\newlabel{' + key + '}{{' + n + '}'), key + ' 编号异常')
  }
  console.log('已验证代码清单、嵌套浮动体、旧式编号、多标签公式、密集表格与手工对齐的宽表。')

  const fixed = await compile('fixed', fixedWidths)
  assert.equal(fixed.report.status, 'pass', JSON.stringify(fixed.report))
  assert.equal(fixed.report.boxes, 5)
  assert.doesNotMatch(fixed.log, /Overfull |undefined references/)
  assert.equal((fixed.log.match(/arxiv-zh-fit: table line/g) ?? []).length, 3)
  for (const id of [3, 4, 5]) assert.ok(fixed.log.includes('AZFIX:' + id + ':'), '未修复窄列 ' + id)
  const boxes = execFileSync(resolveBin('pdftotext'), ['-bbox', fixed.pdf, '-'], { windowsHide: true }).toString()
  const words = [...boxes.matchAll(/<word xMin="([\d.]+)"[^>]*?xMax="([\d.]+)"[^>]*?>([^<]+)<\/word>/g)]
  const edge = (text: string, side: 1 | 2, expected: number) => {
    const word = words.find(w => w[3] === text)
    assert.ok(word && Math.abs(Number(word[side]) - expected) < 1.5, text + ' 未按指定表格宽度排版')
  }
  // Both fixed-width tables must fill 65% of the text width. Switching
  // every tabular* to a normal tabular would incorrectly shrink the second.
  edge('ENDMARK', 2, 256.25)
  edge('LEFT', 1, 93.75)
  edge('RIGHT', 2, 256.25)
  edge('NARROW', 2, 300)
  assert.equal(words.filter(w => w[3] === '1234.567').length, 3)
  console.log('已验证五张表的指定宽度、窄列数字和末列位置。')

  const artwork = await compile('shifted', shifted)
  assert.equal(artwork.report.status, 'pass', JSON.stringify(artwork.report))
  assert.equal(artwork.report.pages, 4)
  assert.doesNotMatch(artwork.log, /Overfull |undefined references/)
  assert.equal((artwork.log.match(/^AZSHIFT:/gm) ?? []).length, 3)
  checkRedRows(artwork.pdf, 1, [[50, 300, 125], [50, 300, 125], [102.5, 227.5, 62.5]])
  checkRedRows(artwork.pdf, 2, [[50, 300, 62.5], [50, 285, 156.7]])
  checkRedRows(artwork.pdf, 4, [[50, 170, 30], [50, 170, 30]])
  const labels = await fs.readFile(path.join(dir, 'shifted.aux'), 'utf8')
  for (const [i, id] of ['1', '2', '{LONG}', '3', '4', '5', '6', '7'].entries()) {
    assert.ok(labels.includes('\\newlabel{m' + (i + 1) + '}{{' + id + '}'), '多行公式编号异常 ' + id)
  }
  console.log('已验证图片负偏移、原始裁切、并排图片和多行公式的编号与引用。')

  // Simulate an unprintable phrase in the middle of otherwise usable
  // cached translations. Probes should skip PDF generation and the final
  // result must retain both the translated prefix and the full suffix.
  const rows: Segment[] = Array.from({ length: 8 }, (_, id) => ({
    id, file: 'repair.tex', start: id, end: id + 1, line: id + 1,
    kind: 'para', payload: 'original' + id, origLatex: 'original' + id, status: 'done',
    tokens: [], attempts: 0, zhPayload: '译文' + id,
    zhLatex: id === 3 ? '\\undefinedForLayoutTest' : '译文' + id,
  }))
  const stages: boolean[] = []
  const repaired = await repairTranslations(rows, async probeOnly => {
    stages.push(probeOnly)
    const text = '\\documentclass{article}\n\\begin{document}\n' +
      rows.map(r => r.zhLatex).join('\\par\n') + '\n\\end{document}'
    await fs.writeFile(path.join(dir, 'repair.tex'), injectChinese(text).tex)
    const result = await compilePaper({ cwd: dir, mainFile: 'repair.tex', probeOnly })
    if (probeOnly) {
      assert.equal(result.rounds, 1)
      assert.equal(result.pdfPath, undefined)
    }
    return result
  })
  assert.ok(repaired.ok && repaired.pdfPath && repaired.rounds >= 3)
  assert.deepEqual(stages, [true, true, true, true, false])
  assert.deepEqual(rows.filter(r => r.status === 'fallback').map(r => r.id), [3])
  const text = execFileSync(resolveBin('pdftotext'), ['-enc', 'UTF-8', repaired.pdfPath, '-'], { windowsHide: true }).toString().replace(/\s/g, '')
  assert.ok(text.includes('译文0译文1译文2original3译文4译文5译文6译文7'), text)
  assert.equal((await auditPdf(repaired.pdfPath, repaired.log)).status, 'pass')
  console.log('已验证首轮试排只定位错误段落，最终 PDF 保留其他所有译文。')

  const bad = await compile('damaged', damaged)
  assert.equal(bad.report.status, 'review')
  assert.deepEqual(bad.report.issues.map(i => [i.page, i.kind]), [[1, 'edge'], [2, 'blank'], [4, 'collision']])
  assert.equal((await auditPdf(pdf, '')).status, 'partial')
  // A template can exit successfully before it ships any page. The
  // previous PDF in the work directory must never count as a new result.
  await fs.writeFile(path.join(dir, 'empty.pdf'), '%PDF-not-the-new-result')
  await fs.writeFile(path.join(dir, 'empty.tex'), String.raw`\documentclass{article}\begin{document}\end{document}`)
  const empty = await compilePaper({ cwd: dir, mainFile: 'empty.tex' })
  assert.ok(!empty.ok && !empty.pdfPath)

  console.log('已验证超宽公式、编号与引用、并排子图、窄表列、跨行图片，以及环绕图冲突修复。已检出故意制造的裁切、空白页和中文文字重叠。')
}
