import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { collectMacroSpecs, scanLatex } from '../src/lib/latex/scan'
import { prepareSegments } from '../src/lib/latex/segments'
import { restorePayload } from '../src/lib/latex/restore'
import type { Segment } from '../src/lib/types'

const tex = String.raw
const file = 'paper.tex'
const id = '2602.01992'
function read(doc: string, saved: Segment[] = []) {
  return prepareSegments(new Map([[file, doc]]), saved, { id }, file).get(file)!
}
function paid(row: Segment, zhPayload: string): Segment {
  const restored = restorePayload(zhPayload, row.tokens, row.origLatex)
  assert.ok(restored.ok, restored.reason)
  return { ...row, zhPayload, zhLatex: restored.latex, status: 'done', attempts: 1, reviewed: true }
}

test('排版别名中的术语会被提取，路径、命令和定义冲突仍受保护', () => {
  const body = tex`We evaluate \term{streaming
algorithms} with \inputfig{images/a.pdf} and \name{private-id}.`
  const defs = tex`\newcommand{\term}{\emph}
\newcommand{\inputfig}{\includegraphics}
\newcommand{\name}{\label}`
  const aliases = collectMacroSpecs([defs])
  assert.equal(aliases.get('term')?.mode, 'format')
  const row = scanLatex(body, false, undefined, aliases).segments[0]
  assert.match(row.payload, /streaming algorithms/)
  assert.doesNotMatch(row.payload, /private-id|images/)
  const result = restorePayload('我们用⟦2⟧和⟦3⟧评估⟦0⟧流式算法⟦1⟧。', row.tokens, body)
  assert.equal(result.latex, tex`我们用\inputfig{images/a.pdf}和\name{private-id}评估\term{流式算法}。`)
  for (const other of [tex`\renewcommand{\term}{\label}`, tex`\renewcommand{\term}[1]{\label{#1}}`]) {
    assert.equal(collectMacroSpecs([defs, other]).get('term'), undefined)
  }
  assert.equal(collectMacroSpecs(['% ' + tex`\newcommand{\term}{\emph}`]).has('term'), false)
})

test('修订命令里的整句与引文分开处理，短引用和删除稿不发送', () => {
  const doc = tex`\documentclass{article}
\newcommand{\rev}[1]{#1}
\newcommand{\omitold}[2]{#2}
\begin{document}
A comparison follows. \rev{Our second experiment used a separate validation set~\cite{prior}.} \rev{See \ref{sec:first}.}

We publish \omitold{Never print this draft.}{the final results here.}
\end{document}`
  const rows = read(doc)
  assert.equal(rows.length, 2)
  assert.match(rows[0].payload, /Our second experiment used/)
  assert.doesNotMatch(rows[0].payload, /prior|sec:first|See/)
  assert.deepEqual(rows[0].tokens.map(t => t.raw), [tex`\rev{`, tex`\cite{prior}`, '}', tex`\rev{See \ref{sec:first}.}`])
  assert.doesNotMatch(rows[1].payload, /Never print/)
  assert.match(rows[1].payload, /final results/)
  const saved = paid(rows[0], '下面进行比较。⟦0⟧第二次实验使用了单独的验证集⟦1⟧。⟦2⟧ ⟦3⟧')
  assert.match(saved.zhLatex!, /\\rev\{第二次实验使用了单独的验证集\\cite\{prior\}。\}/)
  const recovered = read(doc, [saved])[0]
  assert.equal(recovered.zhPayload, saved.zhPayload)
  assert.equal(recovered.reviewed, true)
})

const checklist = tex`\documentclass{article}
\usepackage[final]{neurips_2022}
\begin{document}
Is access open? \answerNo{The benchmark has usage restrictions.}

Were all results reported? \answerYes{See Section~\ref{sec:result}.}

Did you recruit people? \answerNA{}

Are any other results hidden? \answerNo{}
\end{document}`

test('清单正文参与翻译，选择项、空回答、分节引用和人工校对保持不变', () => {
  const rows = read(checklist)
  assert.equal(rows.length, 4)
  assert.match(rows[0].payload, /benchmark has usage restrictions/)
  assert.match(rows[1].payload, /See Section/)
  assert.deepEqual(rows[2].tokens.map(t => t.raw), ['\\answerNA{}'])
  assert.deepEqual(rows[3].tokens.map(t => t.raw), ['\\answerNo{}'])
  const translated = ['可以公开访问吗？⟦0⟧该基准有使用限制。⟦1⟧', '是否报告了所有结果？⟦0⟧见第⟦1⟧节。⟦2⟧',
    '是否招募了受试者？⟦0⟧', '是否还隐藏了其他结果？⟦0⟧']
  const saved = rows.map((r, i) => paid(r, translated[i]))
  assert.equal(saved[0].zhLatex, tex`可以公开访问吗？\answerNo{该基准有使用限制。}`)
  assert.equal(saved[1].zhLatex, tex`是否报告了所有结果？\answerYes{见第\ref{sec:result}节。}`)
  const reloaded = read(checklist, saved)
  assert.deepEqual(reloaded.map(r => r.zhPayload), translated)
  assert.ok(reloaded.every(r => r.reviewed))
  for (const preamble of ['', '%\\usepackage{neurips_2022}', tex`\usepackage{neurips_2022}\def\answerNo#1{}`,
    tex`\iffalse\usepackage{neurips_2022}\fi`, tex`\usepackage{unrelated_neurips_2022}`]) {
    const other = read(checklist.replace('\\usepackage[final]{neurips_2022}', preamble))
    assert.doesNotMatch(other[0].payload, /benchmark/, preamble)
  }
})

test('读取旧稿时仅显示有明确定义的回答，嵌套引文编号可查，不为已付费段落改写标记', async t => {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'arxiv-answers-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  process.env.ARXIV_CACHE_ROOT = dir
  const p = await import('../src/lib/paths')
  assert.equal(p.CACHE_ROOT, dir)
  const { readerSegments } = await import('../src/lib/reader')
  await fs.mkdir(p.srcDir(id), { recursive: true })
  await fs.mkdir(p.buildDir(id), { recursive: true })
  await fs.writeFile(path.join(p.srcDir(id), file), checklist)
  await fs.writeFile(path.join(p.buildDir(id), 'paper.aux'), tex`\newlabel{sec:result}{{4}{9}}`)
  const older = scanLatex(checklist, false, undefined, new Map()).segments
  const saved = older.map((row, i) => paid({
    ...row, id: 40 + i, file, status: 'pending', attempts: 0, origLatex: checklist.slice(row.start, row.end), enText: row.payload,
  }, '问题已校对。⟦0⟧'))
  const before = structuredClone(saved)
  const rows = await readerSegments(id, saved)
  assert.equal(rows[0].zh, '问题已校对。[否] 〔原文〕The benchmark has usage restrictions.')
  assert.equal(rows[1].en, 'Were all results reported? [Yes] See Section 4.')
  assert.equal(rows[2].zh, '问题已校对。[不适用]')
  const scanned = read(checklist, saved)
  assert.deepEqual(scanned.map(r => r.zhPayload), saved.map(r => r.zhPayload))
  assert.deepEqual(scanned.map(r => r.zhLatex), saved.map(r => r.zhLatex))
  assert.ok(scanned.every(r => r.reviewed))
  assert.deepEqual(saved, before)
  const fresh = read(checklist)
  const translated = await readerSegments(id, [paid(fresh[0], '可以公开访问吗？⟦0⟧该基准有使用限制。⟦1⟧')])
  assert.equal(translated[0].zh, '可以公开访问吗？[否] 该基准有使用限制。')
})
