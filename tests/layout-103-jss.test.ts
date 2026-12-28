import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { injectChinese } from '../src/lib/latex/preamble'

const tex = String.raw
const journal = tex`\documentclass[nojss]{jss}`
const sample = tex`\begin{threeparttable}
\resizebox{\linewidth}{!}{
\begin{tabular}[t]{ll}Value & Score \\ \end{tabular}}
\begin{tablenotes}Sample notes.\end{tablenotes}
\end{threeparttable}`
const make = (body: string, start = journal) => [start, tex`\begin{document}`, body, tex`\end{document}`].join('\n')
const noteHook = tex`\ifdefined\ArxivZhJssNotes\ArxivZhJssNotes\fi`

test('JSS 只调整显式按行宽缩放的单个表格的紧邻表注，标题和标签不变', () => {
  const caption = tex`\caption{The original title.}\label{tbl:one}`
  const s = injectChinese(make(caption + '\n' + sample)).tex
  assert.ok(s.includes(caption))
  assert.ok(s.includes(sample.replace(tex`\begin{tablenotes}`, noteHook + tex`\begin{tablenotes}`)))
  assert.equal(injectChinese(s).tex.split(noteHook).length, 2)
  for (const input of [
    sample.replace(tex`\linewidth`, tex`.65\linewidth`),
    sample.replace(tex`\linewidth`, tex`\columnwidth`),
    sample.replace('{!}', '{32mm}'),
    sample.replace('Value', tex`\begin{tabular}{l}Inner\end{tabular}`),
    sample.replace(tex`\begin{tablenotes}`, tex`\vspace{5pt}\begin{tablenotes}`),
    sample.replace(tex`\end{tablenotes}`, ''),
    sample.replace(tex`\end{threeparttable}`, ''),
  ]) assert.ok(!injectChinese(make(input)).tex.includes(noteHook), input)
  for (const other of [journal.replace('jss}', 'article}'), journal + tex`\usepackage{ctex}`]) {
    assert.ok(!injectChinese(make(sample, other)).tex.includes('ArxivZhJss'))
  }
  assert.ok(!injectChinese(make(sample, journal + tex`\pagestyle{custom}`)).tex.includes('ArxivZhJssHead'))
})

test('Xe 仅在旧 JSS 完整宏包列表中略过 ae，保留作者三个字体族、后续包和真实溢出', {
  skip: !resolveBin('xelatex') && '需要 XeLaTeX',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-jss-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const write = (file: string, source: string) => fs.writeFile(path.join(dir, file), source)
  await write('ae.sty', tex`\ProvidesPackage{ae}\typeout{AZ:AELOADED}`)
  await write('afterjss.sty', tex`\ProvidesPackage{afterjss}\typeout{AZ:AFTER}`)
  const preamble = journal + tex`
\renewcommand{\rmdefault}{lmr}\renewcommand{\sfdefault}{lmss}\renewcommand{\ttdefault}{lmtt}
\makeatletter
\newenvironment{threeparttable}{\def\TPT@hsize{\hsize=600pt\relax}}{}
\newenvironment{tablenotes}{\TPT@hsize\ifdim\hsize=\linewidth\typeout{AZ:NOTESFIT}\fi}{}
\makeatother`
  const main = injectChinese(make(tex`\typeout{AZ:FONT:\encodingdefault,\rmdefault,\sfdefault,\ttdefault}
\noindent\hbox to 5pt{\rule{40pt}{4pt}}\par
` + sample + tex`\newpage A second page. `, preamble)).tex
  await write('main.tex', main)
  const packages = tex`\RequirePackage{graphicx,color,ae,fancyvrb}`
  for (const [date, request] of [
    ['2015/09/01', packages],
    ['2015/09/02', packages],
    ['2015/09/01', packages.replace('color,ae', 'ae,color')],
    ['2015/09/01', tex`\RequirePackage[table]{xcolor}` + packages],
  ]) {
    const cls = [
      tex`\ProvidesClass{jss}[` + date + ' Synthetic example]',
      tex`\LoadClass[twoside]{article}`,
      request, tex`\RequirePackage[T1]{fontenc}\RequirePackage{afterjss}`,
      tex`\AtBeginDocument{\markboth{\centerline{Left}}{\centerline{Right}}\pagestyle{myheadings}}`,
    ].join('\n')
    await write('jss.cls', cls)
    const run = await runLatex('xelatex', dir, 'main.tex', { draft: true, enableInstaller: false })
    assert.equal(run.code, 0, run.stdout.slice(-950))
    const log = await fs.readFile(path.join(dir, 'main.log'), 'utf8')
    const active = date === '2015/09/01' && request === packages
    assert.equal(log.includes('AZ:AELOADED'), !active)
    assert.equal(log.includes('AZ:NOTESFIT'), active)
    assert.ok(log.includes('AZ:AFTER'))
    assert.ok(log.includes('AZ:FONT:TU,lmr,lmss,lmtt'))
    assert.match(log, /Overfull \\hbox \(35(?:\.0+)?pt too wide\)/)
    if (active) assert.doesNotMatch(log, /Overfull \\hbox [^\n]*\\output is active/)
    assert.equal(await fs.readFile(path.join(dir, 'jss.cls'), 'utf8'), cls)
  }
})
