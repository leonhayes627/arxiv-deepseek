import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { injectChinese, localizeStyle } from '../src/lib/latex/preamble'

const tex = String.raw
const cls = tex`\NeedsTeXFormat{LaTeX2e}
\ProvidesClass{jss}[2015/09/01 Sample class]
\LoadClass{article}
\RequirePackage{hyperref}
\newcommand{\jsssec}[2][default]{%
  \pdfbookmark[1]{#1}{Section.\thesection.#1}%
  \refstepcounter{section}#2\par}
\newcommand{\jsssubsec}[2][default]{%
  \pdfbookmark[2]{#1}{Subsection.\thesubsection.#1}%
  \refstepcounter{subsection}#2\par}
% \pdfbookmark[1]{#1}{Section.\thesection.#1}
\endinput`

test('legacy JSS bookmark keys are distinct from printed headings and existing links', () => {
  const patched = localizeStyle(cls)
  assert.equal((patched.match(/\\newcount\\ArxivZhJssBookmark/g) ?? []).length, 1)
  assert.equal((patched.match(/\\pdfbookmark\[[12]\]\{#1\}\{ArxivZh\.JSS\./g) ?? []).length, 2)
  assert.ok(patched.includes(tex`% \pdfbookmark[1]{#1}{Section.\thesection.#1}`))
  assert.equal(localizeStyle(patched), patched)
  for (const source of [cls.replace('Class{jss}', 'Class{other}'), cls.replace('\\jsssec', '\\another'),
    cls.replaceAll('.#1}', '.fixed}')]) assert.equal(localizeStyle(source), source)
})

test('the second and third pdfLaTeX passes can read Chinese JSS bookmarks with repeated titles', {
  skip: !resolveBin('hjfy-pdflatex') && '需要 hjfy-pdflatex',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'arxiv-jss-bookmarks-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await fs.writeFile(path.join(dir, 'jss.cls'), localizeStyle(cls))
  const source = tex`\documentclass{jss}
\begin{document}
\hypertarget{first}{\jsssec[实验设计]{实验设计}\label{first}}
\jsssubsec[结果]{结果}\label{results}
\jsssec[实验设计]{实验设计}
参见第 \ref{first} 节及第 \ref{results} 节。
\end{document}`
  await fs.writeFile(path.join(dir, 'main.tex'), injectChinese(source).tex)
  for (let n = 0; n < 3; n++) {
    const run = await runLatex('hjfy-pdflatex', dir, 'main.tex')
    assert.equal(run.code, 0, run.stdout.slice(-900))
  }
  const out = await fs.readFile(path.join(dir, 'main.out'), 'utf8')
  const keys = Array.from(out.matchAll(/\\BOOKMARK[^{}]*\{([^}]+)\}/g), m => m[1])
  assert.deepEqual(keys, ['ArxivZh.JSS.1.1', 'ArxivZh.JSS.2.2', 'ArxivZh.JSS.3.1'])
  const log = await fs.readFile(path.join(dir, 'main.log'), 'utf8')
  assert.doesNotMatch(log, /undefined references|duplicate ignored|Missing \\endcsname/)
})
