import test from 'node:test'
import assert from 'node:assert/strict'
import { documentOrder, inputExists } from '../src/lib/latex/document'
import { prepareSegments } from '../src/lib/latex/segments'
import { joinSplitMain, splitMainInput } from '../src/lib/latex/split-main'
import { readerDisplays } from '../src/lib/reader'
import type { Segment } from '../src/lib/types'

const tex = String.raw
const root = 'paper/main.tex'
const article = (body: string, preamble = '') => tex`\documentclass{article}
` + preamble + tex`
\begin{document}
We report the initial experiment.

` + body + tex`

We discuss the final experiment.
\end{document}`
const paragraph = 'The method compares two controlled experiments.'
const chapter = 'paper/sections/method.tex'

function ordered(files: Map<string, string>, previous: Segment[] = []) {
  const grouped = prepareSegments(files, previous, { id: '2501.00001' }, root)
  return documentOrder(root, files, [...grouped.values()].reverse().flat())
}

test('文件名注释续行恢复整章，旧译文只按相同文件与偏移保留', () => {
  for (const [call, preamble] of [
    [tex`\input{sect% discarded } \input{draft}
 ions/method}`, ''],
    ['\\input{"sections/me% continuation\r\n  thod.tex"}', ''],
    [tex`\import{sec% directory
  tions/}{met% name
  hod}`, ''],
    [tex`\include{sections/method}`, tex`\includeonly{sec% selection
 tions/method}`],
  ]) {
    const source = article(call, preamble)
    const before = ordered(new Map([[root, source]])).map((row, i): Segment => ({
      ...row, zhPayload: i ? '最后的实验。' : '最初的实验。', status: 'done', attempts: 1, reviewed: true,
    }))
    assert.equal(before.length, 2)
    const files = new Map([[chapter, paragraph], [root, source], ['paper/draft.tex', 'This text is not in the article.']])
    const rows = ordered(files, before)
    assert.deepEqual(rows.map(row => row.file), [root, chapter, root])
    assert.equal(rows[1].payload, paragraph)
    assert.equal(rows[1].zhPayload, undefined)
    assert.equal(rows[1].status, 'pending')
    const retained = rows.filter(row => row.file === root)
    const signature = (row: Segment) => [row.start, row.end, row.origLatex, row.payload, row.zhPayload, row.reviewed]
    assert.deepEqual(retained.map(signature), before.map(signature))
  }
})

test('条件载入识别注释续行，缺失、示例和注释中的文件不进入待译范围', () => {
  const source = article(tex`\begin{lstlisting}
\input{draft}
\end{lstlisting}
\verb|\input{draft}|
% \input{draft}
\IfFileExists{sections/% hidden
 method.tex}{\input{first}}{\input{draft}}
\InputIfFileExists{sections/me% comment
 thod.tex}{We announce the next section.}{\input{draft}}
\IfFileExists{sections/% absent
 absent.tex}{\input{draft}}{\input{last}}`)
  const files = new Map([[root, source], [chapter, paragraph], ['paper/draft.tex', 'The hidden draft.'],
    ['paper/first.tex', 'The first section.'], ['paper/last.tex', 'The last section.']])
  const rows = ordered(files)
  assert.deepEqual(rows.map(row => row.file), [root, 'paper/first.tex', root, chapter, 'paper/last.tex', root])
  assert.equal(rows[2].payload, 'We announce the next section.')
  assert.doesNotMatch(rows.map(r => r.payload).join(' '), /draft|hidden|absent|\.tex/)
})

test('注释续行的引用环只访问一次，路径越界和未调用的模板不能引入额外段落', () => {
  const files = new Map([
    [root, article(tex`\input{sections/% note
 method}\input{sections/method}
\input{../../% bad
 draft}`, tex`\def\unused{\input{draft}}`)],
    [chapter, paragraph + '\n' + tex`\input{ma% note
 in}`],
    ['paper/draft.tex', 'An unrelated submission.'],
    ['../draft.tex', 'Outside this submission.'],
  ])
  assert.deepEqual(ordered(files).map(row => row.file), [root, chapter, root])
})

test('Windows 仅补全唯一的 ASCII 大小写差异，重名及非 ASCII 拼写不猜测', () => {
  const files = new Map([[root, article(tex`\input{Sections/Method.TEX}`)], [chapter, paragraph]])
  const windows = process.platform === 'win32'
  assert.deepEqual(ordered(files).map(r => r.file), windows ? [root, chapter, root] : [root, root])
  assert.equal(inputExists(files, root, root)('Sections/Method.TEX'), windows)
  files.set(root, article(tex`\include{Sections/Method}`, tex`\includeonly{Sections/Method}`))
  assert.deepEqual(ordered(files).map(r => r.file), windows ? [root, chapter, root] : [root, root])
  files.set(root, article(tex`\include{Sections/Method}`, tex`\includeonly{sections/method}`))
  assert.deepEqual(ordered(files).map(r => r.file), [root, root])
  files.set(root, article(tex`\input{Sections/Method.TEX}`))
  files.set('paper/SECTIONS/METHOD.tex', 'This is another variant.')
  assert.deepEqual(ordered(files).map(r => r.file), [root, root])
  if (windows) assert.equal(inputExists(files, root, root)('Sections/Method.TEX'), undefined)
  files.set(root, article(tex`\input{sections/method.tex}`))
  assert.deepEqual(ordered(files).map(r => r.file), [root, chapter, root])
  files.set(root, article(tex`\input{Übung.tex}`))
  files.set('paper/übung.tex', 'A filename with different Unicode spelling.')
  assert.deepEqual(ordered(files).map(r => r.file), [root, root])
  files.set(root, article(tex`\input{sections/method}`))
  files.set(chapter, paragraph + '\n\n' + tex`\input{Extra}`)
  files.set('paper/extra.tex', 'A possible appendix.')
  files.set('paper/sections/extra.tex', 'Another possible appendix.')
  assert.deepEqual(ordered(files).map(r => r.file), [root, chapter, root])
})

test('切段和公式各轮共用当次路径索引，相同数量的文件改名后不沿用旧版本', () => {
  let enumerations = 0
  const files = new class extends Map<string, string> {
    override keys() { enumerations++; return super.keys() }
  }()
  const conditional = tex`\IfFileExists{Sections/Method.TEX}{Included results.

\[a=1\]
}{Alternative results.

\[b=2\]
}`
  for (let i = 0; i < 20; i++) files.set('paper/chapter-' + i + '.tex', conditional)
  const verify = (included: boolean) => {
    enumerations = 0
    const rows = [...prepareSegments(files, [], { id: '2501.00004' }, root).values()].flat()
    assert.equal(rows.length, 20)
    assert.ok(rows.every(row => row.payload === (included ? 'Included results.' : 'Alternative results.')))
    assert.ok(enumerations <= 1)
    enumerations = 0
    const displays = readerDisplays(files, rows, root)
    assert.equal(displays.length, 20)
    assert.ok(displays.every(row => row.tokens[0].raw === (included ? '\\[a=1\\]' : '\\[b=2\\]')))
    assert.ok(enumerations <= 1)
  }
  files.set(chapter, '% empty')
  verify(process.platform === 'win32')
  files.delete(chapter)
  files.set('paper/sections/renamed.tex', '% empty')
  verify(false)
  files.delete('paper/sections/renamed.tex')
  files.set('paper/Sections/Method.TEX', '% empty')
  verify(true)
})

test('拆分主文件只拼接字面量，编译副本去掉子文件 BOM，主文件与子文件原文保留', () => {
  const body = tex`\begin{document}
The complete article.
\end{document}`
  const header = tex`\documentclass{article}
\usepackage{amsmath}`
  const entry = '\ufeff' + tex`\input{parts/hea% continuation
 der.ltx}` + '\n' + body
  const part = '\ufeff' + header + '\n\\endinput\nThis line is invisible.'
  const lookup = (name: string) => name === 'paper/parts/header.ltx' ? part : undefined
  assert.equal(splitMainInput(root, entry)?.part, 'paper/parts/header.ltx')
  const combined = joinSplitMain(root, entry, lookup)
  assert.match(combined, /\\documentclass\{article\}/)
  assert.ok(combined.endsWith(body))
  assert.equal(combined.indexOf('\ufeff'), 0)
  assert.equal(combined.lastIndexOf('\ufeff'), 0)
  assert.doesNotMatch(combined, /continuation|invisible|\\endinput/)
  assert.ok(part.startsWith('\ufeff') && entry.includes('continuation'))
  const archived = entry.replace('\\begin{document}', '\\iffalse\\documentclass{draft}\\fi\n\\begin{document}')
  assert.equal(splitMainInput(root, archived)?.part, 'paper/parts/header.ltx')
  assert.ok(joinSplitMain(root, archived, lookup).includes('\\documentclass{article}'))
  const reverse = header + '\n' + tex`\input{body}`
  assert.equal(joinSplitMain(root, reverse, () => '\ufeff' + body), header + '\n\n' + body + '\n')
  for (const call of [tex`\input{parts/% comment
 ../header.ltx}`, tex`\iftrue\input{parts/header.ltx}\fi`, tex`\input{\dynamic}`, tex`\verb|\input{parts/header.ltx}|`]) {
    assert.equal(splitMainInput(root, call + '\n' + body), undefined)
  }
})

test('拆分导言不在停用的 endinput 截断，保留完整条件并只截断有效的独立终止行', () => {
  const entry = tex`\input{head}
\begin{document}
The real paper follows.
\end{document}`
  const header = '\\documentclass{article}\n'
  for (const branch of ['\\iffalse\n\\endinput\n\\fi', '\\iftrue\\else\n\\endinput\n\\fi',
    '\\iffalse\n\\iffalse\n\\endinput\n\\fi\n\\fi']) {
    for (const tail of ['', '\n\\usepackage{amsmath}', '\n\\endinput % done\nInvisible example.']) {
      const combined = joinSplitMain(root, entry, () => header + branch + tail)
      assert.ok(combined.includes(header + branch))
      assert.doesNotMatch(combined, /Invisible example|\\input\{head\}/)
      assert.equal(combined.includes('\\usepackage{amsmath}'), tail.includes('amsmath'))
      assert.ok(combined.endsWith(entry.slice(entry.indexOf('\\begin{document}'))))
    }
  }
  for (const dynamic of [tex`\newcommand{\stopNow}{\endinput}\stopNow`, tex`\iftrue\endinput\fi`,
    tex`\endinput\relax`, tex`\endinput Text on the same line.`]) {
    assert.equal(joinSplitMain(root, entry, () => header + dynamic), entry)
  }
})
