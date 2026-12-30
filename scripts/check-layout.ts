// Render a local synthetic paper. In particular, wrapfig can silently draw
// below the physical page even when pdfLaTeX exits successfully.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { checkAdvanced } from './check-layout-extra'
import { auditPdf } from '../src/lib/latex/pdf-audit'
import { compilePaper, resolveBin } from '../src/lib/latex/compile'
import { injectChinese } from '../src/lib/latex/preamble'
import { layoutDiagnostics } from '../src/lib/latex/float-layout'

// Solid red 8 x 4 PNG. Its measured aspect ratio detects clipping or distortion.
const red = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAECAIAAAA8r+mnAAAAEklEQVR4nGP4z8CAFWEXJUsCAFpeH+EeQoQoAAAAAElFTkSuQmCC'
const prose = '这里是围绕图片的中文正文，用来检查页面中的图文位置。'.repeat(6) + '\\par\n'
const source = String.raw`\documentclass{article}
\usepackage[paperwidth=420bp,paperheight=540bp,margin=45bp]{geometry}
\usepackage{graphicx,wrapfig,subcaption,float,hyperref,cleveref}
\hypersetup{hidelinks}
\setlength{\parindent}{0pt}
\pagestyle{empty}
\begin{document}
% Simulate the extra round-trip for BibTeX. With text missing between
% the two wraps on the first two passes, wrapfig reports a collision.
\makeatletter
\ifcsname r@fig:wrap\endcsname
  \immediate\write\@auxout{\string\gdef\string\ArxivResolved{}}
\fi
\makeatother
\vspace*{337bp}NEAR\par
\begin{wrapfigure}[1]{r}{.48\linewidth}
\centering
\begin{subfigure}{\linewidth}
\includegraphics[width=\linewidth]{red.png}
\caption{SUBA}
\end{subfigure}\par
\includegraphics[width=\linewidth]{red.png}
\caption{WRAP}\label{fig:wrap}\vspace{-25pt}
\end{wrapfigure}
\ifdefined\ArxivResolved
${prose.repeat(10)}
\clearpage
\vspace*{146bp}START\par
\fi
\begin{wrapfigure}{l}{.5\linewidth}
\centering\includegraphics[width=\linewidth]{red.png}
\caption{LEFT}
\end{wrapfigure}
${prose}
\begin{figure}[t]\centering\rule{200bp}{184bp}\caption{AFTER}\end{figure}
${prose.repeat(6)}
\clearpage
\begin{wrapfigure}{r}[65bp]{1.15\linewidth}
\centering\includegraphics[width=\linewidth]{red.png}
\caption{GUTTER}
\end{wrapfigure}
${prose.repeat(4)}
\clearpage
\begin{figure}[H]\centering
\includegraphics*[width=1.35\linewidth]{red.png}
\caption{WIDE}
\end{figure}
\begin{table}[H]\centering
\begin{tabular}{lc}\rule{375bp}{5bp} & end\end{tabular}
\caption{GRID}
\end{table}
\clearpage
\begin{figure}[p]\centering
${String.raw`\includegraphics[width=.98\linewidth]{red.png}\par\vspace{6bp}`.repeat(3)}
\caption{TALL}
\end{figure}
\clearpage
\begin{figure}[H]\centering
\scalebox{1.2}[1.2]{\includegraphics[width=300bp]{red.png}}\par
\resizebox*{355bp}{!}{\includegraphics[width=270bp]{red.png}}
\caption{SCALED}
\end{figure}
\clearpage
STANDALONE\par
\includegraphics[width=1.3\linewidth]{red.png}\par
\begin{tabular}{lr}\rule{360bp}{5bp} & OUTER\end{tabular}
\clearpage
\begin{figure}[H]
\centerline{\includegraphics[width=1.42\linewidth]{red.png}}
\par\vspace{4bp}\noindent
\makebox[\linewidth][c]{\includegraphics*[width=1.4\textwidth]{red.png}}
\caption{CENTERBOX}
\end{figure}
\clearpage
\twocolumn[{\begin{figure}[H]\hsize=\textwidth\centering
\includegraphics[width=.9\textwidth]{red.png}
\caption{HEADER}
\end{figure}}]
\begin{figure}[H]\centering
\includegraphics[width=\textwidth]{red.png}
\caption{SINGLE}
\end{figure}
\begin{table}[H]\centering
\begin{subtable}[t]{\textwidth}
\includegraphics[width=148bp]{red.png}
\end{subtable}
\caption{PANEL}
\end{table}
\begin{figure*}[t]\centering
\includegraphics[width=.8\linewidth]{red.png}
\caption{DOUBLE}
\end{figure*}
见\cref{fig:wrap}。${prose.repeat(3)}
\end{document}`

// The two scaled figures have a 1pt gap. Sample below point size so
// raster rounding cannot join separate figures before we check their shape.
const scale = 3
function inspectPage(data: Buffer, page: number) {
  const match = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(data.subarray(0, 64).toString('ascii'))
  assert.ok(match, '无法读取 Poppler 输出的 PPM 图片')
  const width = Number(match[1])
  const height = Number(match[2])
  const blocks: { top: number; bottom: number; left: number; right: number }[] = []
  let i = match[0].length
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i += 3) {
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]]
      if (g > 190) continue
      if (x < 41 * scale || x > 379 * scale || y < 41 * scale || y > 499 * scale) assert.fail(`第 ${page} 页内容越界 (${x},${y})`)
      if (r < 210 || g > 35 || b > 35) continue
      const last = blocks.at(-1)
      if (!last || y > last.bottom + 1) blocks.push({ top: y, bottom: y, left: x, right: x })
      else {
        last.bottom = y
        last.left = Math.min(last.left, x)
        last.right = Math.max(last.right, x)
      }
    }
  }
  return blocks.map(block => {
    const w = (block.right - block.left + 1) / scale
    const h = (block.bottom - block.top + 1) / scale
    assert.ok(Math.abs(w - 2 * h) <= 4 / scale, `第 ${page} 页图片被裁切或变形 ${w}×${h}`)
    return w
  })
}

async function main() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'arxiv-layout-'))
  try {
    const tex = injectChinese(source)
    await fs.writeFile(path.join(dir, 'red.png'), Buffer.from(red, 'base64'))
    await fs.writeFile(path.join(dir, 'layout.tex'), tex.tex)
    const result = await compilePaper({ cwd: dir, mainFile: 'layout.tex', withBibtex: false })
    assert.ok(result.ok, JSON.stringify(result.errors.slice(0, 3)))
    const report = await auditPdf(result.pdfPath!, result.log)
    assert.equal(report.status, 'pass', JSON.stringify(report))
    const { warnings, notes } = layoutDiagnostics(result.log)
    assert.deepEqual(warnings, [])
    assert.doesNotMatch(result.log, /undefined references|Overfull \\hbox|arxiv-zh-fit: block line/)
    const opts = { cwd: dir, windowsHide: true }
    const pages = execFileSync(resolveBin('pdftotext'), ['-layout', 'layout.pdf', '-'], opts).toString().split('\f')
    const at = (marker: string) => {
      const page = pages.findIndex(text => text.includes(marker))
      assert.ok(page >= 0, '缺少图表或图注 ' + marker)
      return page
    }
    execFileSync(resolveBin('pdftoppm'), ['-r', String(72 * scale), 'layout.pdf', 'render'], opts)
    const files = (await fs.readdir(dir)).filter(s => s.endsWith('.ppm')).sort((a, b) =>
      a.localeCompare(b, 'en', { numeric: true }))
    const widths = await Promise.all(files.map(async (f, i) => inspectPage(await fs.readFile(path.join(dir, f)), i + 1)))
    assert.ok(at('WRAP') > at('NEAR'))
    assert.equal(at('WRAP'), at('SUBA'))
    assert.equal(widths[at('WRAP')].length, 2)
    assert.equal(widths[at('LEFT')].length, 1)
    assert.ok(at('AFTER') > at('LEFT'))
    assert.equal(widths[at('TALL')].length, 3)
    assert.ok(Math.abs(widths[at('WIDE')][0] - 330) <= 2)
    assert.equal(widths[at('SCALED')].filter(w => Math.abs(w - 330) <= 2).length, 2)
    assert.ok(widths[at('HEADER')].some(w => Math.abs(w - 297) <= 2))
    assert.ok(widths[at('SINGLE')].some(w => Math.abs(w - 160) <= 2))
    assert.ok(widths[at('PANEL')].some(w => Math.abs(w - 148) <= 2))
    assert.ok(Math.abs(widths[at('DOUBLE')][0] - 264) <= 2)
    assert.ok(Math.abs(widths[at('GUTTER')][0] - 247.5) <= 2)
    assert.ok(Math.abs(widths[at('STANDALONE')][0] - 330) <= 2)
    assert.equal(widths[at('CENTERBOX')].filter(w => Math.abs(w - 330) <= 2).length, 2)
    assert.equal(widths.flat().length, 17)
    assert.ok(notes.some(n => n.includes('过宽表格')) && at('GRID') >= 0)
    console.log(`已验证 ${files.length} 页，${widths.flat().length} 个图块的比例、页边距、图注和单栏双栏宽度均通过检查。`)
    assert.equal(report.rendered, files.length)
    await checkAdvanced(dir)
  } finally {
    if (path.dirname(dir) === path.resolve(os.tmpdir()) && path.basename(dir).startsWith('arxiv-layout-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 4 })
    }
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1 })
