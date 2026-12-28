import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { inspectLog, referenceWarnings, unlinkedTargets } from '../src/lib/latex/layout-log'

const summary = 'LaTeX Warning: There were undefined references.'
const label = (name: string) => "LaTeX Warning: Label `" + name + "' multiply defined."
const link = (name: string) => "LaTeX Warning: Hyper reference `" + name + "' on page 22 undefined on input line 431."
const citation = (name: string) => "Package natbib Warning: Citation `" + name + "' multiply defined."
const wrap = (line: string) => line.match(/.{1,79}/g)!.join('\r\n')

test('恢复 TeX 在键名、警告后缀、行号处的硬换行，保留作者的撇号', () => {
  const long = 'sec:' + 'abcdefghijklmnop'.repeat(9)
  const key = 'fig:veryLongExample-01234567890123456789'
  const log = [label(long), label(key), label("sec:Allen's"), label(long + '@cref'),
    label('sub@' + key), label(key)].map(wrap).join('\r\n\r\n')
  const notes = referenceWarnings(log)
  assert.equal(notes.length, 1)
  assert.match(notes[0], /3 个重复的引用标签/)
  for (const name of [long, key, "sec:Allen's"]) assert.ok(notes[0].includes(name))
  assert.doesNotMatch(notes[0], /sub@|@cref/)
  assert.deepEqual(inspectLog(log).issues, [])
})

test('无对应主键时保留原始标签名，普通标签和 natbib 的同名引用键不能合并', () => {
  const log = [label('sub@standalone'), label('m@cref'), citation('sub@standalone'),
    citation('sub@standalone'), citation('year-'.repeat(15))].map(wrap).join('\n')
  const notes = referenceWarnings(log)
  assert.equal(notes.length, 2)
  assert.match(notes[0], /2 个重复的引用标签.*sub@standalone、m@cref/)
  assert.match(notes[1], /2 个重复的文献引用键.*sub@standalone、year-/)
  assert.doesNotMatch(notes.join(''), /原稿中|作者/)
})

test('常见短键、冒号键、中文键和普通引用混用时仍能定位缺失链接，审计保持未解析状态', () => {
  const names = ['ID', 'tab:method', '图:本节主要结论', "fig:Allen's-study", 'link-with-hyphen-2019']
  const log = [...names.map(link), link('ID'),
    "LaTeX Warning: Reference `chapter:missing' on page 12 undefined on input line 123.",
    "Package natbib Warning: Citation `new' on page 11 undefined on input line 45.", summary,
    'Package natbib Warning: There were undefined citations.'].map(wrap).join('\n\n')
  const notes = referenceWarnings(log)
  assert.equal(notes.length, 1)
  assert.match(notes[0], /5 个内部链接缺少跳转目标/)
  assert.ok(notes[0].includes(names.join('、')))
  assert.deepEqual(unlinkedTargets(log), [])
  assert.deepEqual(inspectLog(log).issues.map(i => i.kind), ['reference'])
  for (const name of names.slice(0, 4)) assert.deepEqual(unlinkedTargets(link(name) + '\n' + summary), [])
})

test('只有完整、单纯的缺失链接日志才能进入 PDF 文字复核，截断或夹杂其他警告时不放行', () => {
  const wrapped = [link('Repeated-Target-01'), link('Repeated-Target-01'), link('Double.2'), summary]
    .map(wrap).join('\n')
  assert.deepEqual(unlinkedTargets(wrapped), ['Repeated-Target-01', 'Double.2'])
  for (const extra of [
    "LaTeX Warning: Reference `other' on page 4 undefined on input line 63.",
    'LaTeX Warning: Hyper reference', 'LaTeX Warning: Hyper reference unfinished',
    "LaTeX Warning: Hyper reference `" + 'a'.repeat(47) + '\n' + label('control'),
    'Package natbib Warning: There were undefined citations.',
  ]) assert.deepEqual(unlinkedTargets(wrapped + '\n' + extra), [])
  assert.deepEqual(unlinkedTargets(wrap(link('Single'))), [])
  const tooMany = Array.from({ length: 129 }, (_, index) => link('entry' + index))
  assert.deepEqual(unlinkedTargets([...tooMany, summary].join('\n')), [])
})

test('日志摘要丢失明细时不编造标签，普通日志文本和截断记录不会伪造警告', () => {
  const cut = "LaTeX Warning: Label `" + 't'.repeat(57)
  assert.deepEqual(referenceWarnings([cut, '', "x' multiply defined.", 'body ' + label('test'),
    "LaTeX Warning: Hyper reference `unfinished", 'AZP:0:1:1:1:1',
    "Package natbib Warning: Citation `new' on page 1 undefined on input line 1."].join('\n')), [])
  const partial = referenceWarnings(cut + '\n' + label('other'))
  assert.equal(partial.length, 1)
  assert.match(partial[0], /1 个重复的引用标签.*（other）/)
  const fallback = referenceWarnings('LaTeX Warning: There were multiply-defined labels.\n' +
    'Package natbib Warning: There were multiply defined citations.')
  assert.equal(fallback.length, 2)
  assert.match(fallback[0], /重复的引用标签/)
  assert.match(fallback[1], /重复的文献引用键/)
  assert.doesNotMatch(fallback.join(''), /\d/)
})

test('真实 XeLaTeX 复核长标签、重复文献键和失效内部链接', {
  skip: !resolveBin('xelatex') && '需 XeLaTeX',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-ref-log-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const key = 'fig:very-long-paper-key-for-a-parameter-study-with-many-independent-variables'
  const tex = String.raw`\documentclass{article}
\usepackage[numbers]{natbib}
\usepackage{hyperref}
\begin{document}
\section{First}\label{PLACEHOLDER}
\section{Second}\label{PLACEHOLDER}
\hyperref[app:missing-method]{Appendix} and \ref{sec:missing-reference}, \cite{entry}.
\begin{thebibliography}{2}
\bibitem{entry} A first publication.
\bibitem{entry} A second publication.
\end{thebibliography}
\end{document}`.replaceAll('PLACEHOLDER', key)
  await fs.writeFile(path.join(dir, 'main.tex'), tex)
  for (let pass = 0; pass < 2; pass++) {
    const result = await runLatex('xelatex', dir, 'main.tex', { enableInstaller: false, draft: true })
    if (result.code && /(?:natbib|hyperref)\.sty['’] not found/.test(result.stdout)) {
      t.skip('需 natbib 和 hyperref')
      return
    }
    assert.equal(result.code, 0, result.stdout.slice(-1000))
  }
  const log = await fs.readFile(path.join(dir, 'main.log'), 'utf8')
  const notes = referenceWarnings(log)
  assert.equal(notes.length, 3)
  assert.ok(notes[0].includes(key))
  assert.match(notes[1], /1 个重复的文献引用键.*entry/)
  assert.match(notes[2], /1 个内部链接缺少跳转目标.*app:missing-method/)
  assert.deepEqual(unlinkedTargets(log), [])
  assert.ok(inspectLog(log).issues.some(i => i.kind === 'reference'))
})
