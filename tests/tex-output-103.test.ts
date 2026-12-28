import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { compilePaper, resolveBin, runLatex } from '../src/lib/latex/compile'
import { alternateJobName } from '../src/lib/latex/document'

const tex = String.raw

test('生成文件名避开同名插图、目录中的局部图名和已有辅助文件', () => {
  assert.equal(alternateJobName('tex/Result.tex', ['tex/Result.tex', 'Tex/RESULT.PDF', 'arxivzh1.out']), 'arxivzh2')
  assert.equal(alternateJobName('fig/a.ltX', ['fig/a.ltX', 'plots/a.png', 'arxivzh1.aux', 'ArxivZh2.bbl']), 'arxivzh3')
  assert.equal(alternateJobName('manuscript.2.tex', ['manuscript.2.tex', 'manuscript.2.jpg']), 'arxivzh1')
  assert.equal(alternateJobName('main.tex', ['main.tex', 'main.bbl', 'main.aux', 'other.pdf']), undefined)
})

test('主文档引用同名 PDF 时保留该图、作者文献和引用编号', async t => {
  if (!existsSync(resolveBin('xelatex'))) return t.skip('需要 XeLaTeX')
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'arxiv-pdf-name-'))
  t.after(() => fs.rm(root, { force: true, recursive: true, maxRetries: 3 }))
  const folder = path.join(root, 'body')
  await fs.mkdir(folder)
  const file = 'body/result.tex'
  const entry = path.join(folder, 'result.tex')
  const image = path.join(folder, 'result.pdf')
  const bibliography = path.join(folder, 'result.bbl')
  await fs.writeFile(path.join(folder, 'chart.tex'), tex`\documentclass{article}
\pagestyle{empty}
\begin{document}
\noindent\fbox{Measured data}
\end{document}`)
  const chart = await runLatex('xelatex', folder, 'chart.tex', { enableInstaller: false })
  assert.equal(chart.code, 0, chart.stdout.slice(-700))
  const bytes = await fs.readFile(path.join(folder, 'chart.pdf'))
  await fs.writeFile(image, bytes)
  const bbl = tex`\begin{thebibliography}{1}
\bibitem{known} Author. Evidence. 2020.
\end{thebibliography}`
  await fs.writeFile(bibliography, bbl)
  const source = tex`\documentclass{article}
\usepackage{graphicx}
\newcommand{\chart}[1]{\includegraphics[width=36pt]{#1}}
\begin{document}
\section{Test}\label{sec:real}
We use the measurements in Section~\ref{sec:real} and the data in~\cite{known}.
\chart{result.pdf}
\bibliography{unused}
\end{document}`
  await fs.writeFile(entry, source)
  const reserved = path.join(folder, 'arxivzh1.pdf')
  await fs.writeFile(reserved, 'reserved')
  const sourceFiles = (await fs.readdir(folder)).map(f => 'body/' + f)
  const options = { cwd: root, mainFile: file, sourceFiles, enableInstaller: false }
  for (const probeOnly of [true, false]) {
    const result = await compilePaper({ ...options, probeOnly })
    assert.ok(result.ok, result.log.slice(-800))
    assert.deepEqual(await fs.readFile(image), bytes)
    assert.equal(await fs.readFile(reserved, 'utf8'), 'reserved')
    assert.equal(await fs.readFile(bibliography, 'utf8'), bbl)
    if (probeOnly) continue
    assert.equal(result.pdfPath, path.join(folder, 'arxivzh2.pdf'))
    assert.doesNotMatch(result.log, /undefined references|Citation .* undefined|Unable to load picture/i)
    assert.match(result.log, /result\.pdf/)
    const aux = await fs.readFile(path.join(folder, 'arxivzh2.aux'), 'utf8')
    assert.match(aux, /\\newlabel\{sec:real\}\{\{1\}/)
    assert.match(aux, /\\bibcite\{known\}\{1\}/)
  }
})
