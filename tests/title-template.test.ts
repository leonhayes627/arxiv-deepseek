import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { fitIdentifierLists } from '../src/lib/latex/code-layout'
import { paperNames } from '../src/lib/latex/document'
import { localizeStyle, sanitizePreamble } from '../src/lib/latex/preamble'
import { scanLatex } from '../src/lib/latex/scan'
import { prepareSegments, translatedTitle } from '../src/lib/latex/segments'
import type { PaperMeta } from '../src/lib/types'

const tex = String.raw

test('metadata resolves project names, spacing and logos without modifying title commands', () => {
  const source = tex`\documentclass{article}
\newcommand{\modelname}{\textbf{DemoV3}}
\title{\vspace{-3mm}\centering\modelname{}:\\[-.25em]
\raisebox{-.005\textheight}{\includegraphics[width=1cm]{logo.pdf}}A Scientific Report\vspace{-6mm}}
\begin{document}\maketitle\end{document}`
  const meta: PaperMeta = { id: 'test' }
  const rows = prepareSegments(new Map([['paper.tex', source]]), [], meta, 'paper.tex').get('paper.tex')!
  assert.equal(meta.title, 'DemoV3: A Scientific Report')
  assert.ok(rows.some(r => r.kind === 'title' && r.origLatex?.includes(tex`\modelname{}`)))
  for (const r of rows) assert.equal(source.slice(r.start, r.end), r.origLatex)
  assert.equal(scanLatex(tex`\title{\begin{tcolorbox}[width=\textwidth]\color{red}New Results\end{tcolorbox}}`).title, 'New Results')
  assert.equal(paperNames([tex`\def\model{$\pi_{0.5}$}`]).get('model'), 'π₀.₅')
  assert.equal(paperNames([tex`\def\model{$\pi_{0.5} + 1$}`]).has('model'), false)
})

test('title math stays literal including braces and matrix line breaks', () => {
  const formula = tex`$\begin{pmatrix}a & \color{blue}b \\ c & x_{i+1}\end{pmatrix}$`
  const text = tex`Costs \$5:\\` + formula + tex`\\[2pt] Results \(\bm{w}\)`
  assert.equal(scanLatex('\\title{' + text + '}').title, tex`Costs \$5: ` + formula + tex` Results \(\bm{w}\)`)
  assert.equal(scanLatex(tex`\title{2021 Measurements\\[Dataset] and Findings}`).title, '2021 Measurements [Dataset] and Findings')
})

test('only the included title is used when the main file has no metadata', () => {
  const sources = new Map([['draft.tex', tex`\title{Old Draft}`],
    ['header.tex', tex`\title{The Final Work}`],
    ['main.tex', tex`\input{header}\begin{document}\maketitle\end{document}`]])
  const meta: PaperMeta = { id: 'test' }
  prepareSegments(sources, [], meta, 'main.tex')
  assert.equal(meta.title, 'The Final Work')
  const supplied = { id: 'test', title: 'Title supplied by the archive' }
  prepareSegments(sources, [], supplied, 'main.tex')
  assert.equal(supplied.title, 'Title supplied by the archive')
  sources.set('main.tex', tex`\input{header}\input{draft}\begin{document}\maketitle\end{document}`)
  const ambiguous: PaperMeta = { id: 'test' }
  prepareSegments(sources, [], ambiguous, 'main.tex')
  assert.equal(ambiguous.title, undefined)
})

test('title footnotes stay editable but do not become part of either library heading', () => {
  const source = tex`\title{Study of Markets\footnote{We thank the \textbf{committee} for $x_i$.}}`
  const meta: PaperMeta = { id: 'test' }
  const [row] = prepareSegments(new Map([['f.tex', source]]), [], meta, 'f.tex').get('f.tex')!
  assert.equal(meta.title, 'Study of Markets')
  assert.match(row.payload, /committee/)
  const zhPayload = row.payload.replace('Study of Markets', '市场研究').replace('We thank the ', '感谢').replace('committee', '委员会')
  assert.equal(translatedTitle({ ...row, zhPayload, zhText: '市场研究感谢委员会' }), '市场研究')
  assert.equal(scanLatex(tex`\title{Extra Data\footnote[3]{Acknowledgement} and Policy}`).title, 'Extra Data and Policy')
})

test('teaser in a title wrapper only exposes a printed caption, including inline mathematics', () => {
  const source = tex`\documentclass{article}
\begin{document}
\makeatletter
\let\@oldmaketitle\@maketitle
\renewcommand{\@maketitle}{\@oldmaketitle%
  \begin{center}
    \includegraphics[width=\textwidth]{figures/teaser.pdf}
    \captionof{figure}[Short version]{A robot moves $k$ objects in a series of \emph{steps}.}
    \label{fig:teaser}
  \end{center}}
\makeatother
\maketitle
\acknowledgments{We are grateful for feedback from the research team.}
\end{document}`
  const rows = scanLatex(source).segments
  assert.deepEqual(rows.map(r => r.kind), ['caption', 'para'])
  assert.match(rows[0].payload, /A robot moves/)
  assert.ok(rows[0].tokens.some(t => t.raw === '$k$'))
  assert.equal(rows[0].line, 8)
  assert.ok(rows[0].start >= source.indexOf('\\captionof') && rows[0].end <= source.indexOf('\\label'))
  assert.doesNotMatch(rows[0].payload, /teaser|Short version|maketitle/)
  assert.match(rows[1].payload, /grateful for feedback/)
  for (const alt of [source.replace('{\\@maketitle}{', '{\\@maketitle}[1]{'),
    source.replace('A robot moves', '#1 moves'), source.replace('{\\@maketitle}{', '{\\other}{')]) {
    assert.ok(!scanLatex(alt).segments.some(r => r.kind === 'caption'))
  }
  assert.match(scanLatex(tex`\acknowledgments
We appreciate the team's support.`).segments[0].payload, /appreciate/)
})

test('a symbol name remains visible in plain text without rewriting its command', () => {
  const source = tex`\documentclass{article}
\def \ModelSymbol {$\pi_0$}
\newcommand{\SymbolBold}{$\bm{\pi_{10}}$}
\newcommand{\NotName}{$\pi_0+1$}
\title{\ModelSymbol: A new method}
\begin{document}
Our method is called \ModelSymbol{} and is based on prior work.
\end{document}`
  const meta: PaperMeta = { id: 'test' }
  const rows = prepareSegments(new Map([['main.tex', source]]), [], meta, 'main.tex').get('main.tex')!
  assert.equal(meta.title, 'π₀: A new method')
  assert.equal(rows[0].enText, meta.title)
  assert.match(rows[1].enText ?? '', /called π₀ and/)
  assert.equal(paperNames([source]).get('SymbolBold'), 'π₁₀')
  assert.equal(paperNames([source]).has('NotName'), false)
  assert.equal(rows[0].tokens[0].raw, '\\ModelSymbol')
})

test('pdfTeX metadata stays out of prose and retains native primitives and macro fields', () => {
  const source = tex`\begin{document}
\pdfinfo{
 /Author (A Team)
 /Title (@title)
 /Subject (Robotics)
 /Keywords (a \macro{argument})
}
The study uses two different cameras.
\end{document}`
  assert.equal(scanLatex(source).segments.length, 1)
  const out = sanitizePreamble(source).tex
  assert.equal(out.split('\n').length, source.split('\n').length)
  assert.equal(out, source)
  assert.doesNotMatch(out, /\\hypersetup/)
  const sample = tex`% \pdfinfo{/Author (Anyone)}
\begin{verbatim}
\pdfinfo{/Author (Anyone)}
\end{verbatim}`
  assert.equal(sanitizePreamble(sample).tex, sample)
})

test('class-local font packages, captions and heading labels respect user definitions and code', () => {
  const style = tex`\RequirePackage{bm}
\usepackage{fontspec}
{\Large\sffamily\bfseries Abstract\par}
\subsubsection*{Acknowledgments}
% \subsubsection*{Acknowledgments}`
  const out = localizeStyle(style)
  assert.match(out, /\\PassOptionsToPackage\{no-math\}\{fontspec\}\\usepackage\{fontspec\}/)
  assert.match(out, /摘要\\par/)
  assert.equal((out.match(/致谢/g) || []).length, 1)
  assert.equal(localizeStyle(out), out)
  assert.equal(localizeStyle('% \\RequirePackage{bm}\n\\usepackage{fontspec}'), '% \\RequirePackage{bm}\n\\usepackage{fontspec}')
  const explicit = tex`\captionsetup[table]{name=Table}
\captionsetup[figure]{name=Figure}
\captionsetup[table]{name=MyTable}
% \captionsetup[table]{name=Table}`
  const captions = sanitizePreamble(explicit).tex
  assert.match(captions, /name=表\}/)
  assert.match(captions, /name=图\}/)
  assert.match(captions, /name=MyTable\}/)
  assert.match(captions, /% \\captionsetup\[table\]\{name=Table\}/)
})

const list = [
  '\\begin{verbatim}',
  'group/short, group/test',
  'unit/first_example, unit/second_example, unit/third_example, unit/fourth',
  'group/last, group/last_test',
  '\\end{verbatim}', '',
].join('\n')

test('verbatim measurement leaves notebook cells, literal examples and exact identifier bytes intact', () => {
  const result = fitIdentifierLists(list)
  assert.ok(result.includes(list))
  assert.match(result, /ArxivListSize/)
  assert.equal(fitIdentifierLists(result), result)
  for (const snippet of [list.replace('group/short', 'if (flag) {'), list.replace('group/short', 'a = 42'),
    '\\begin{lstlisting}\n' + list + '\\end{lstlisting}', '% ' + list, list.replace('unit/first_example', 'x')]) {
    assert.equal(fitIdentifierLists(snippet), snippet)
  }
})

test('hjfy-pdflatex honors the declared Unicode mapping and fits a long verbatim list locally',
  { skip: !resolveBin('hjfy-pdflatex') && '未安装 hjfy-pdflatex' }, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'arxiv-names-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const source = tex`\documentclass{article}
\usepackage[utf8]{inputenc}
\DeclareUnicodeCharacter{2212}{\typeout{AZ-MINUS-PRINTED}\ensuremath{-}}
\begin{document}
Value −1.
\typeout{AZ-BEFORE:\the\font}
${list}
\typeout{AZ-AFTER:\the\font}
\end{document}`
    const out = sanitizePreamble(source).tex
    await writeFile(path.join(dir, 'main.tex'), out, 'utf8')
    const run = await runLatex('hjfy-pdflatex', dir, 'main.tex', { draft: true })
    assert.equal(run.code, 0, run.stdout.slice(-900))
    const log = await readFile(path.join(dir, 'main.log'), 'utf8')
    assert.match(log, /^AZ-MINUS-PRINTED/m)
    assert.match(log, /arxiv-zh-fit: list line/)
    assert.doesNotMatch(log, /^Overfull /m)
    assert.equal(log.match(/^AZ-BEFORE:(.+)$/m)?.[1], log.match(/^AZ-AFTER:(.+)$/m)?.[1])
  })

test('title wrapping keeps the final Chinese words together only in assembled prose', async () => {
  const { applyTranslations } = await import('../src/lib/latex/assemble')
  const source = tex`\title{An example of a long scientific paper title}`
  const [title] = prepareSegments(new Map([['main.tex', source]]), [], { id: 'test' }, 'main.tex').get('main.tex')!
  const text = '一种用于通用机器人控制的视觉语言动作模型'
  const row = { ...title, status: 'done' as const, zhLatex: text }
  assert.equal(applyTranslations(source, [row]), tex`\title{一种用于通用机器人控制的\mbox{视觉语言动作模型}}`)
  for (const other of [{ ...row, runningTitle: true }, { ...row, kind: 'heading' as const },
    { ...row, zhLatex: text + '$A+B$' }, { ...row, zhLatex: '短标题' }, { ...row, zhLatex: text + '\\\\手动换行' }]) {
    assert.doesNotMatch(applyTranslations(source, [other]), /mbox/)
  }
  assert.equal(row.zhLatex, text)
})

test('双栏节标题和主图图注避免末行孤字，行内小标题、短图注和公式保持原样', async () => {
  const { applyTranslations } = await import('../src/lib/latex/assemble')
  const text = '下面讨论不同条件下的实验设计和参数设置'
  for (const name of ['section', 'subsection', 'caption', 'paragraph', 'subcaption']) {
    const source = '\\' + name + '{An example with a long heading}'
    const [row] = prepareSegments(new Map([['main.tex', source]]), [], { id: 'test' }, 'main.tex').get('main.tex')!
    // Main and subcaptions include their structural tokens, whereas
    // section spans cover only the text inside the braces.
    const zhLatex = source.slice(row.start, row.end).replace('An example with a long heading', text)
    const translated = { ...row, status: 'done' as const, zhLatex }
    const actual = applyTranslations(source, [translated])
    if (name === 'paragraph' || name === 'subcaption') assert.doesNotMatch(actual, /mbox/)
    else assert.ok(actual.endsWith(tex`\mbox{参数设置}}`))
    assert.doesNotMatch(applyTranslations(source, [{ ...translated, optionalCaption: true }]), /mbox/)
    assert.doesNotMatch(applyTranslations(source, [{ ...translated, zhLatex: zhLatex.replace(text, text + '$a$') }]), /mbox/)
  }
})

test('试排标题保留强调的框架名，天文表格续句不把省略号印成三个句号', async () => {
  const { fillLayoutSample } = await import('../src/lib/latex/sample')
  const { applyTranslations } = await import('../src/lib/latex/assemble')
  const source = tex`\title{Efficient memory management with \emph{PagedAttention}}`
  const [title] = prepareSegments(new Map([['main.tex', source]]), [], { id: 'test' }, 'main.tex').get('main.tex')!
  const payload = '... is large (12 atoms, 60 amu)'
  const cell = { ...title, kind: 'cell' as const, origLatex: payload, payload, tokens: [], id: 1 }
  fillLayoutSample([title, cell], 'long')
  assert.ok(title.zhLatex?.includes(tex`\emph{PagedAttention}`))
  assert.ok(cell.zhLatex?.startsWith('…'))
  assert.ok(cell.zhLatex?.includes('60 amu'))
  const translated = { ...title, zhLatex: tex`用于语言模型推理的内存管理和\emph{并行计算}` }
  assert.match(applyTranslations(source, [translated]), /\\emph\{\\mbox\{并行计算\}\}/)
})

test('试排保留带小数点的模型名，全句加粗的图注在加粗范围内收尾', async () => {
  const { fillLayoutSample } = await import('../src/lib/latex/sample')
  const { applyTranslations } = await import('../src/lib/latex/assemble')
  const source = tex`\caption{\textbf{Performance of Qwen2.5-VL and Llama-3.1-8B on document and chart benchmarks.}}`
  const [row] = prepareSegments(new Map([['main.tex', source]]), [], { id: 'test' }, 'main.tex').get('main.tex')!
  fillLayoutSample([row], 'long')
  assert.ok(row.zhLatex?.includes('Qwen2.5-VL'))
  assert.ok(row.zhLatex?.includes('Llama-3.1-8B'))
  const caption = tex`\caption{\textbf{各种视觉语言模型在文档理解和图表推理任务中的结果如下。}}`
  const actual = applyTranslations(source, [{ ...row, zhLatex: caption }])
  assert.ok(actual.endsWith(tex`\mbox{结果如下。}}}`))
  const partial = caption.replace('各种', '各种{视觉}与')
  assert.equal(applyTranslations(source, [{ ...row, zhLatex: partial }]), partial)
})
