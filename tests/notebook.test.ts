import assert from 'node:assert/strict'
import test from 'node:test'
import { collectMacroSpecs, scanLatex } from '../src/lib/latex/scan'
import { toReadable, restorePayload } from '../src/lib/latex/restore'
import { layoutSource } from '../src/lib/latex/layout-source'
import { prepareSegments } from '../src/lib/latex/segments'
import { localizeStyle } from '../src/lib/latex/preamble'
import { inspectLog } from '../src/lib/latex/layout-log'

const raw = String.raw

test('交互式输入、输出和跨文件别名原样保留，框前框后的正文照常翻译', () => {
  const macros = collectMacroSpecs([raw`\newcommand{\readcell}{\begin{jinput}}
    \newcommand{\nextcell}{\end{jinput}\begin{joutput}}
    \newcommand{\finishcell}{\end{joutput}}`])
  const source = raw`A useful first example. \readcell
  rand(3,3) \sh{\# Create an array of random numbers} \\
  % \finishcell
  \nextcell
  Three rows with three numbers.
  \finishcell The next example uses a different library.

  \readcell Pkg.add("Something") \end{jinput}
  \begin{joutput}
    Imported all requested functions.
  \end{joutput}
  The final paragraph should remain visible.`
  const result = scanLatex(source, false, undefined, macros)
  assert.deepEqual(result.segments.map(s => s.payload), ['A useful first example.',
    'The next example uses a different library.', 'The final paragraph should remain visible.'])
  assert.ok(result.segments.every(s => !/rand|array|numbers|Pkg|Imported/.test(source.slice(s.start, s.end))))
})

test('没有完整代码块或别名含糊时不得跳过后续章节', () => {
  const definitions = raw`\newcommand{\rd}{\begin{jinput}}
    \renewcommand{\rd}{\relax}
    \newcommand{\fin}{\end{jinput}}`
  const source = raw`\rd This text must not disappear. \fin
    \begin{jinput} The transcript is unfinished.
    \section{A later chapter}
    The discussion should still appear here.
    \end{jinput}`
  const result = scanLatex(source, false, undefined, collectMacroSpecs([definitions]))
  const prose = result.segments.map(s => s.payload).join(' ')
  assert.ok(prose.includes('must not disappear') && prose.includes('still appear'))
})

test('提示词模板中的字段整体保留，单独字段不提交模型', () => {
  const source = raw`Use \{source\_text\} to answer \{input\}.\\
\{context\}\\
\{answer\} is the expected response.`
  const rows = scanLatex(source).segments
  assert.equal(rows.length, 2)
  assert.equal(rows[0].payload, 'Use ⟦0⟧ to answer ⟦1⟧.')
  assert.equal(rows[1].payload, '⟦0⟧ is the expected response.')
  assert.equal(toReadable(rows[0].payload, rows[0].tokens, 'en'), 'Use {source_text} to answer {input}.')
  const restored = restorePayload('用⟦0⟧回答⟦1⟧。', rows[0].tokens)
  assert.ok(restored.ok)
  assert.equal(restored.latex, '用\\{source\\_text\\}回答\\{input\\}。')
})

test('含长代码的不可拆分输入框只改该次行距，代码和后续块不变', () => {
  const definition = '\\newenvironment{jinput}[1][]{\\ttfamily\\begin{minipage}{.8\\textwidth}}{\\end{minipage}}'
  const cell = (size: number) => '\\begin{jinput}\n\\begin{verbatim}\n' +
    'x = evaluate(data)\n'.repeat(size) + '\\end{verbatim}\n\\end{jinput}\n'
  const article = definition + '\n' + cell(61) + cell(7)
  const fixed = layoutSource(article)
  assert.ok(fixed.endsWith(cell(61) + cell(7)))
  assert.equal(fixed.split('\n').length, article.split('\n').length)
  assert.equal(fixed.match(/\\linespread/g)?.length, 1)
  assert.equal(layoutSource(fixed), fixed)
  const breakable = article.replace('minipage', 'quote')
  assert.equal(layoutSource(breakable), breakable)
})

test('普通 article 的命令式摘要补齐闭合环境，防止正文整篇缩进', () => {
  const tex = raw`\documentclass{article}
\begin{document}
\maketitle
\abstract{Results with \textbf{nested formatting}.}
\newpage
\section{Discussion}
\end{document}`
  const fixed = layoutSource(tex)
  assert.equal(fixed, tex.replace('\\abstract{', '\\begin{abstract}{').replace('.}', '.}\\end{abstract}'))
  assert.equal(layoutSource(fixed), fixed)
  for (const other of [tex.replace('article', 'myclass'), tex.replace('\\maketitle', '\\def\\abstract#1{#1}\\maketitle'),
    tex.replace('\\newpage', '\\endabstract\\newpage'), tex.replace('\\newpage', '{Second argument}'),
    tex.replace('article}', 'article}\n\\usepackage{abstract}')]) assert.equal(layoutSource(other), other)
})

test('旧 ACM 类按新宏包要求载入元数据，不改变脚注命令备份顺序', () => {
  const tex = raw`\ProvidesClass{acmart}
\RequirePackage{hyperxmp}
\let\@footnotemark@nolink\@footnotemark
\let\@footnotetext@nolink\@footnotetext
\RequirePackage[bookmarksnumbered,unicode]{hyperref}`
  const fixed = localizeStyle(tex)
  assert.equal(fixed, tex.replace('\\RequirePackage{hyperxmp}', '') + '\\RequirePackage{hyperxmp}')
  assert.equal(fixed.split('\n').length, tex.split('\n').length)
  assert.equal(localizeStyle(fixed), fixed)
  for (const other of [tex.replace('acmart', 'unrelated'), tex.replace('\\RequirePackage', '%\\RequirePackage'),
    tex.replace('\\let', '\\IfFileExists{other.sty}{}{}\\let')]) assert.equal(localizeStyle(other), other)
})

test('仅过滤 Academicons 载入时对空格的探测，真正的缺字继续告警', () => {
  const warning = 'Missing character: There is no   in font [academicons.otf]/OT!'
  for (const message of [warning, warning.replace('OT!', 'OT:language=dflt;!')]) {
    assert.equal(inspectLog(message).issues.length, 0)
  }
  for (const message of [warning.replace('   ', ' ∑ '), warning.replace('academicons', 'other')]) {
    assert.ok(inspectLog(message).issues.some(item => item.kind === 'font'))
  }
})

test('相同模板保留已校对的旧分隔符，新稿不复用变更过的字段', () => {
  const text = raw`Please use \{class\_name\} in this query.`
  const files = new Map([['main.tex', text]])
  const [fresh] = prepareSegments(files, [], { id: 'test' }, 'main.tex').get('main.tex')!
  assert.equal(fresh.payload, 'Please use ⟦0⟧ in this query.')
  assert.equal(fresh.tokens[0].raw, raw`\{class\_name\}`)
  const old = { ...fresh, reviewed: true, status: 'done' as const,
    tokens: ['\\{', '\\_', '\\}'].map(raw => ({ raw, kind: 'other' as const, display: '' })),
    payload: 'Please use ⟦0⟧class⟦1⟧name⟦2⟧ in this query.',
    zhPayload: '请在此查询中使用⟦0⟧class⟦1⟧name⟦2⟧。' }
  const restored = () => prepareSegments(files, [old], { id: 'test' }, 'main.tex').get('main.tex')![0]
  assert.equal(restored().zhPayload, old.zhPayload)
  assert.equal(restored().zhLatex, raw`请在此查询中使用\{class\_name\}。`)
  assert.ok(restored().reviewed)
  files.set('main.tex', text.replace('class', 'brand'))
  assert.equal(restored().status, 'pending')
  assert.equal(restored().tokens.length, 1)
  files.set('main.tex', text)
  old.tokens[1].raw = '\\&'
  assert.equal(restored().status, 'pending')
})

test('连续两级标题后紧跟页顶图时，仅在页末判断剩余空间', () => {
  const block = raw`  \subsection{Testing}
\subsubsection{Scoring}
\begin{figure}[t]
\includegraphics{score}
\end{figure}`
  for (const source of [block, block.replaceAll('\n', '\r\n').replace('[t]', '[!t]')]) {
    const fixed = layoutSource(source)
    assert.ok(fixed.includes('\\pagegoal-\\pagetotal\\relax<4\\baselineskip'))
    assert.ok(fixed.endsWith(source.trimStart()))
    assert.equal(fixed.split('\n').length, source.split('\n').length)
    assert.equal(layoutSource(fixed), fixed)
  }
  for (const source of [block.replace('[t]', '[h]'), block.replace('subsubsection', 'section'),
    block.replace('Testing}', 'Testing} Some text.'), '\\iffalse\n' + block + '\n\\fi',
    '\\begin{verbatim}\n' + block + '\n\\end{verbatim}']) assert.equal(layoutSource(source), source)
})

test('同一论文的训练标签与物体类别、数据集场景名按所在行区分', () => {
  const table = raw`\begin{tabular}{llll}
    Method & Train & mAP & Test \\
    \tiny sofa & \tiny train & \tiny tv & \tiny car \\
    Truck & Train & Dr Johnson & Playroom \\
    Model & \textbf{Train} & Validation & Test \\
  \end{tabular}`
  const rows = prepareSegments(new Map([['main.tex', table]]), [], { id: 'test' }, 'main.tex').get('main.tex')!
  const cells = rows.filter(row => /\btrain\b/i.test(row.payload))
  assert.equal(cells.length, 4)
  assert.deepEqual(cells.map(c => c.zhText), ['训练', undefined, undefined, '训练'])
})
