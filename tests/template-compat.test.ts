import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { findMainTex, shouldTranslateFile } from '../src/lib/arxiv'
import { fitBibliographyPaths, needsBibtex, parseLog } from '../src/lib/latex/compile'
import { documentOrder } from '../src/lib/latex/document'
import { collectInputs, collectMacroSpecs, scanLatex } from '../src/lib/latex/scan'
import { prepareSegments } from '../src/lib/latex/segments'
import { injectChinese, localizeStyle, sanitizePreamble } from '../src/lib/latex/preamble'
import { visibleSource } from '../src/lib/latex/lex'
import { canOmitNiceMatrix, niceMatrixVersionError, omitNiceMatrixDeclaration } from '../src/lib/latex/optional-package'

const tex = String.raw

test('输入命令与未执行的静态分支不送译，活动句子不跨入结构标记', () => {
  const text = tex`Main paragraph.
\input parts/main.tex
After the first input.
\input "sections/space name.tex"
\import{sections/}{other.tex}
\subincludefrom{sections/}{notes}
\iftrue
Visible after import.
\else Hidden alternative. \fi
\iffalse Hidden placeholder. \else Active statement. \fi
\endinput
Unused content.`
  const rows = scanLatex(text).segments
  assert.deepEqual(rows.map(s => s.payload), ['Main paragraph.', 'After the first input.', 'Visible after import.', 'Active statement.'])
  for (const row of rows) {
    assert.doesNotMatch(text.slice(row.start, row.end), /\\(?:input|if|else|fi|endinput|import)\b|\.tex|Hidden|Unused/)
  }
  assert.deepEqual(collectInputs(text), ['parts/main.tex', 'sections/space name.tex', 'sections/other.tex', 'sections/notes.tex'])
  const commands = tex`\includegraphics{image.pdf}\inputminted{py}{a.py}\includeonly{something}\newcommand{\wrong}{\input{foo}}`
  assert.deepEqual(collectInputs(commands), [])
})

test('文件存在性可以在本地确认时仅翻译选中的条件分支', () => {
  const source = tex`\IfFileExists{yes.tex}{Included prose.}{Unseen text.}
\InputIfFileExists{no.tex}{Missing file prose.}{Fallback text.}`
  const rows = scanLatex(source, false, undefined, undefined, 0, file => file === 'yes.tex').segments
  assert.deepEqual(rows.map(s => s.payload), ['Included prose.', 'Fallback text.'])
})

test('导言区内实际排印的摘要参与翻译，不翻译摘要后的宏包和作者元数据', () => {
  const source = tex`\documentclass{custom}
\begin{abstract}
We introduce a method using $x$ and \cite{paper}.

The main results are encouraging.
\end{abstract}
\usepackage{graphicx}
\author{First Author}
\begin{document}
We describe our experiments.
\end{document}`
  const result = scanLatex(source)
  assert.deepEqual(result.segments.map(s => s.kind), ['abstract', 'abstract', 'para'])
  assert.deepEqual(result.segments[0].tokens.map(t => t.raw), ['$x$', '\\cite{paper}'])
  assert.match(result.abstract ?? '', /introduce a method/)
  const heading = tex`\centerline{\fontsize{15pt}{14pt}\selectfont\textbf{Abstract}}`
  assert.equal(localizeStyle(heading), heading.replace('Abstract', '摘要'))
  assert.equal(localizeStyle('% ' + heading), '% ' + heading)
})

test('贡献名单中的连续人名原样保留，职责标题、说明和正常正文继续翻译', () => {
  const names = tex`\color{team} First Name \\
\color{team} H. Zhang \\
\color{team} W.L. Xiao* \\
\color{team} A. B. Smith \\`
  const text = tex`\section{Contributions and Acknowledgments}
\begin{multicols}{2}
\textbf{\color{team} Research \& Engineering} \\
` + names + tex`
\end{multicols}
The list follows alphabetical order.`
  const rows = scanLatex(text).segments
  assert.equal(rows.length, 3)
  assert.match(rows[1].payload, /Research .* Engineering/)
  assert.match(rows[2].payload, /alphabetical order/)
  const regular = scanLatex(text.replace('Contributions and Acknowledgments', 'Results')).segments
  assert.ok(regular.some(s => s.payload.includes('Zhang')))
})

test('保留盒子里的 HTML 示例和属性，含标签的普通解释仍可翻译', () => {
  const source = tex`Below is our structured format.
\begin{tcolorbox}[title=Example]
<html><body> \\
<p data-bbox="\textcolor{red}{x1 y1 x2 y2}">Some content</p> \\
</html></body>
\end{tcolorbox}
\begin{tcolorbox}
The HTML specification uses the <body> element.
\end{tcolorbox}
More prose follows.`
  const rows = scanLatex(source).segments
  assert.equal(rows.length, 3)
  assert.match(rows[1].payload, /specification/)
  assert.doesNotMatch(rows.map(r => r.payload).join(' '), /data-bbox|Some content/)
})

test('只略过有多条带年份文献的手写文献表，下一节和普通讨论继续翻译', () => {
  const source = tex`We now discuss the previous section. \section* {References}

    \ \ \  [A] A. Author, A paper title. Journal 30 (1997), 49-82.
    \par
    [B-Em] B. Author and C. Author, Another title. 1985. \par [3] More authors, 2005.
    \appendix
    \section %
      [More] {Additional evidence}
    The appendix has more experiments.`
  const rows = scanLatex(source).segments
  assert.deepEqual(rows.map(row => row.payload), [
    'We now discuss the previous section.', 'References', 'Additional evidence', 'The appendix has more experiments.',
  ])
  const prose = tex`\section*{References}
The references in the training corpus may be noisy. [1] and [2] were published in 2016 and 2017.`
  assert.ok(scanLatex(prose).segments.some(row => row.payload.includes('training corpus')))
  const numbers = tex`\section*{Bibliography}
[1] This is the first example.
[2] This is the second example.`
  assert.ok(scanLatex(numbers).segments.some(row => row.payload.includes('second example')))
})

test('只有日志明确指出的书目裸网址才增加可选断点，URL 内容和链接参数保留', () => {
  const path = 'assets/researchcovers/languageunsupervised/language'
  const log = tex`Overfull \hbox (23.24388pt too wide) in paragraph at lines 154--159
\TU/lmr/m/it/10 assets/researchcovers/languageunsupervised/language
 []`
  const raw = '\\emph{URL https://example.org/' + path + ' understanding paper. pdf}'
  const other = '\\url{https://example.org/' + path + '}\n% ' + raw
  const fit = fitBibliographyPaths(raw + '\n' + other, log)
  assert.ok(fit.includes('/\\allowbreak{}'))
  assert.equal(fit.replaceAll('\\allowbreak{}', ''), raw + '\n' + other)
  assert.ok(fit.endsWith(other))
  assert.equal(fitBibliographyPaths(raw, ''), raw)
  assert.equal(fitBibliographyPaths(raw.replace('assets', 'other'), log), raw.replace('assets', 'other'))
  assert.equal(parseLog("! LaTeX Error: File `grffile.sty' not found.\n./main.tex:18: Emergency stop.")[0].kind, 'missing-package')
})

test('字号命令修饰的子图图注和说明文字可翻译，图片标识符不进入译文', () => {
  const defs = tex`\newcommand{\card}[2]{\begin{subfigure}[t]{.24\textwidth}
\includegraphics[width=\linewidth]{figs/#1.jpg}\caption*{\tiny #2}\end{subfigure}}
\newcommand{\note}[2]{\begin{subfigure}[t]{.24\textwidth}
\begin{minipage}{\linewidth}{\fontsize{3}{3.6}\selectfont#2}\end{minipage}
\caption*{\tiny #1}\end{subfigure}}`
  const rows = scanLatex(tex`\card{picture_name}{Displayed panel.}\note{Setup}{Detailed description.}`,
    false, undefined, collectMacroSpecs([defs])).segments
  assert.deepEqual(rows.map(s => s.payload), ['Displayed panel.', 'Setup', 'Detailed description.'])
})

test('长表的负边距只在专用表格包装内归零，保留其他版面参数', () => {
  const source = tex`\newlength{\offsetpage}
\setlength{\offsetpage}{2.0cm}
\newenvironment{widepage}{\begin{adjustwidth}{-\offsetpage}{-\offsetpage}%
  \addtolength{\textwidth}{2\offsetpage}}%
{\end{adjustwidth}}
\begin{widepage}\centering
\begin{tabular}{ll}A & B\\\end{tabular}
\end{widepage}`
  const adjusted = sanitizePreamble(source).tex
  assert.ok(adjusted.includes(tex`\newenvironment{widepage}{\setlength{\offsetpage}{0pt}`))
  assert.ok(adjusted.includes(tex`\setlength{\offsetpage}{2.0cm}`))
  const other = source.replace('\\centering', 'Article spanning the margins.')
  assert.equal(sanitizePreamble(other).tex.includes(tex`\setlength{\offsetpage}{0pt}`), false)
})

test('大幅独立附表沿用作者的纸张尺寸，并在清页后恢复正文页', () => {
  const source = tex`\clearpage
\eject \pdfpagewidth=58cm \pdfpageheight=39cm
\thispagestyle{empty}
\begin{table}[!ht]
\centering
\begin{minipage}{0.85\pdfpagewidth}
\begin{tabular}{ll}Identifier & Metric\\\end{tabular}
\caption{Full results.}
\end{minipage}
\end{table}
\clearpage
\eject \pdfpagewidth=8.5in \pdfpageheight=11in
Regular references.`
  const output = sanitizePreamble(source).tex
  assert.ok(output.includes(tex`\paperwidth=\pdfpagewidth \paperheight=\pdfpageheight`))
  assert.ok(output.includes(tex`\textwidth=\dimexpr\paperwidth-2in\relax`))
  assert.ok(output.indexOf('\\endgroup') > output.indexOf('\\end{table}'))
  assert.ok(output.includes(tex`\global\@colht=\textheight`))
  assert.ok(output.endsWith('Regular references.'))
  for (const other of [source.replace('58cm', '210mm'), source.replace('\\clearpage', '\\newpage'),
    source.replace('0.85\\pdfpagewidth', '\\linewidth'), '\\twocolumn\n' + source]) {
    assert.equal(sanitizePreamble(other).tex.includes(tex`\paperwidth=\pdfpagewidth`), false)
  }
})

test('ACL 旧补丁只接受已满足相同效果的新内核，保留其他错误', () => {
  const old = tex`\patchcmd\@combinedblfloats{\box\@outputbox}{\unvbox\@outputbox}{}{\errmessage{\noexpand patch failed}}`
  const check = tex`\patchcmd\@combinedblfloats{\unvbox\@outputbox}{\unvbox\@outputbox}{}{\errmessage{\noexpand patch failed}}`
  const result = localizeStyle(old)
  assert.ok(result.includes(check))
  assert.equal(localizeStyle(result), result)
  for (const other of ['% ' + old, old.replace('patch failed', 'other error'), old.replace('@combinedblfloats', '@other')]) {
    assert.equal(localizeStyle(other), other)
  }
})

test('旧式罗马体声明不会把大写希腊数学字母映射成缺失的控制字符', () => {
  const formula = tex`$\rm{i}\Omega t-\Gamma(t)$`
  const input = tex`\documentclass{elsarticle}\begin{document}` + formula + tex`\end{document}`
  const result = injectChinese(input).tex
  assert.ok(result.includes(tex`\PassOptionsToPackage{no-math}{fontspec}`))
  assert.ok(result.includes(formula))
  assert.equal(injectChinese(input.replace('\\rm', '\\mathrm')).tex.includes('no-math'), false)
  for (const greek of [tex`\mathbf{\mathrm\Sigma}`, tex`\mathsf \Omega`, tex`\mathrm{\Gamma}`]) {
    const prepared = injectChinese(input.replace(formula, '$' + greek + '$')).tex
    assert.ok(prepared.includes('no-math'))
    assert.ok(prepared.includes(greek))
  }
})

test('只替换模板中独立排印的摘要标题，保留颜色、字体、注释、术语和代码', () => {
  const heading = tex`{\raggedright\large\sffamily\bfseries\color{hexaprimary}Abstract\par}`
  assert.equal(localizeStyle(heading), heading.replace('Abstract', '摘要'))
  for (const source of [tex`{\large\bf Abstract}`, '{\\large\\sc\nAbstract}', tex`\textsc{Abstract:}`,
    tex`\textbf{Abstract:}`, tex`\section*{ABSTRACT}`]) {
    assert.equal(localizeStyle(source), source.replace(/Abstract|ABSTRACT/, '摘要'))
  }
  const literal = tex`% {\large\bf Abstract}
\verb|\textbf{Abstract:}|
\begin{lstlisting}\section*{ABSTRACT}\end{lstlisting}
{\large\bf Abstract algebra}\textbf{Abstract: definitions and examples}
\newcommand{\AbstractType}{Abstract data type}
Abstract is a noun.`
  assert.equal(localizeStyle(literal), literal)
})

async function fixture(t: TestContext, files: Record<string, string>) {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-template-'))
  t.after(async () => {
    const real = await fs.realpath(dir)
    if (real === dir && path.dirname(real) === parent && path.basename(real).startsWith('arxiv-template-')) {
      await fs.rm(real, { recursive: true, force: true })
    }
  })
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, name)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, text, 'utf8')
  }
  return dir
}

test('只在 nicematrix 的内核或 array 版本冲突时尝试兼容处理', () => {
  assert.equal(niceMatrixVersionError(tex`C:\TeX\nicematrix.sty:39: Critical Package nicematrix Error: Your LaTeX release is too old.`), true)
  assert.equal(niceMatrixVersionError("Package nicematrix Error: Your version of 'array'\r\n(nicematrix)      is too old."), true)
  for (const log of [
    'Package nicematrix Error: Wrong number of columns.',
    'Package nicematrix Warning: Your LaTeX release is too old.',
    'Package array Error: Your LaTeX release is too old.',
    'LaTeX Error: File nicematrix.sty not found.',
  ]) assert.equal(niceMatrixVersionError(log), false)
})

test('HexaShell 同类多包声明只跳过未使用项，保持包顺序、注释、换行和示例', () => {
  const decl = tex`\RequirePackage{booktabs,multirow,nicematrix,adjustbox,diagbox,threeparttable,tabularray,setspace}`
  const literal = tex`% \usepackage{nicematrix}
\verb|\begin{NiceMatrix}|
\begin{lstlisting}
\usepackage{nicematrix}\begin{pNiceArray}\end{pNiceArray}
\end{lstlisting}`
  assert.equal(canOmitNiceMatrix([decl, literal]), true)
  assert.equal(omitNiceMatrixDeclaration(decl), decl.replace(',nicematrix', ''))
  assert.equal(omitNiceMatrixDeclaration(literal), literal)
  assert.equal(omitNiceMatrixDeclaration(tex`\usepackage{nicematrix}`), '')
  assert.equal(omitNiceMatrixDeclaration(tex`\usepackage{nicematrix,color,nicematrix}`), tex`\usepackage{color}`)
  const commented = '\\RequirePackage% keep\r\n{graphicx,% A, B\r\n nicematrix, booktabs} % details\r\n'
  const result = omitNiceMatrixDeclaration(commented)
  assert.equal(visibleSource(result).replace(/\s/g, ''), tex`\RequirePackage{graphicx,booktabs}`)
  assert.deepEqual(result.match(/%[^\r\n]*|\r\n/g), commented.match(/%[^\r\n]*|\r\n/g))
})

test('保护其他源文件及 filecontents 生成文件中的真实矩阵依赖，不重写带选项或指定版次的声明', () => {
  const decl = tex`\usepackage{nicematrix}`
  for (const use of [
    tex`\begin{NiceTabularX}{\linewidth}{ll}`, tex`\begin{bNiceMatrix}`, tex`\begin{NiceArrayWithDelims}`,
    tex`\begin{TabularNote}`, tex`\tabularnote{footnote}`, tex`\AutoNiceMatrix{2-3}{x}`,
    tex`\begin{filecontents*}{chapter.tex}\begin{NiceTabular}{ll}\end{NiceTabular}\end{filecontents*}`,
    tex`\newcommand{\custom}{\Block{1-2}{Title}}`, tex`\NiceMatrixOptions{create-extra-nodes}`,
  ]) assert.equal(canOmitNiceMatrix([decl, use]), false, use)
  for (const text of [
    tex`\usepackage[renew-dots]{nicematrix}`, tex`\RequirePackage{nicematrix}[2025/01/01]`,
    tex`\\usepackage{nicematrix}`, tex`\usepackage{notnicematrix}`, tex`\RequirePackage{graphicx}`,
  ]) {
    assert.equal(omitNiceMatrixDeclaration(text), text)
    assert.equal(canOmitNiceMatrix([text]), false)
  }
})

test('遵循 arXiv 声明的首个有效主文件，忽略不存在或越界的名称，不执行清单中的指令', async t => {
  const dir = await fixture(t, {
    '00README.json': '\uFEFF' + JSON.stringify({
      sources: [
        { usage: 'toplevel', filename: '../missing.tex' },
        { usage: 'toplevel', filename: 'not-a-root.tex' },
        { usage: 'toplevel', filename: './source/article-v2.tex' },
        { usage: 'toplevel', filename: 'main.tex' },
      ],
    }),
    'main.tex': tex`\documentclass{article}\begin{document}` + 'A'.repeat(20000),
    'not-a-root.tex': tex`\begin{verbatim}\documentclass{book}\end{verbatim}`,
    'source/article-v2.tex': tex`\documentclass[twocolumn]{myjournal}\begin {document}\input{abstract}\end{document}`,
  })
  assert.deepEqual(await findMainTex(dir), { rel: 'source/article-v2.tex', docClass: 'myjournal' })
})

test('真实稿保留期刊模板名且另附独立补充稿时，优先处理含摘要和正文的入口', async t => {
  const article = tex`\documentclass[journal]{IEEEtran}
\title{A Survey of Learning}
\begin{document}\maketitle
\begin{abstract}We provide a survey of methods.\end{abstract}
\input{content.tex}\input{supplemental.tex}
\end{document}`
  const supplement = tex`\documentclass[journal,onecolumn]{IEEEtran}
\title{Supplementary Materials to A Survey of Learning}
\begin{document}\maketitle
% \begin{abstract}Disabled.\end{abstract}
\input{supplemental.tex}\end{document}`
  for (const file of ['sup_full.tex', 'suppL.tex', 'main.tex']) {
    const dir = await fixture(t, {
      'journal_template.tex': article, [file]: supplement + ' '.repeat(1000),
      'content.tex': 'Body of the survey.', 'supplemental.tex': 'List of experiments.',
    })
    assert.equal((await findMainTex(dir)).rel, 'journal_template.tex')
    await fs.writeFile(path.join(dir, '00README.json'), JSON.stringify({ sources: [{ usage: 'toplevel', filename: file }] }))
    assert.equal((await findMainTex(dir)).rel, file)
  }
})

test('清单破损时优先选择短小正文，避免超长附录、独立图形和被包含的子文档', async t => {
  const dir = await fixture(t, {
    '00README.json': '{invalid',
    'paper-v2.tex': tex`\documentclass{article}\begin {document}\input{long}\end{document}`,
    'supplementary_main.tex': tex`\documentclass{article}\begin{document}\maketitle` + 'B'.repeat(30000),
    'long.tex': tex`\documentclass{book}\begin{document}` + 'C'.repeat(50000),
    'figure.tex': tex`\documentclass{standalone}\begin{document}` + 'D'.repeat(90000),
  })
  assert.equal((await findMainTex(dir)).rel, 'paper-v2.tex')
  await fs.writeFile(path.join(dir, '00README.json'), JSON.stringify({
    sources: [{ usage: 'ignore', filename: 'paper-v2.tex' }],
  }))
  assert.equal((await findMainTex(dir)).rel, 'supplementary_main.tex')
})

test('主文件及章节支持 tex、ltx、latex 和大小写混排，保持输入次序并拒绝越界路径', async t => {
  const source = tex`\documentclass{article}
\begin{document}
Opening remarks.
\input{parts/a.LATEX}
\input{parts/b.ltx}
\input{parts/c}
% \input{not-a-source.tex}
\end{document}`
  const files = {
    'root.LTX': source, 'parts/a.LATEX': 'Chapter A.', 'parts/b.ltx': 'Chapter B.', 'parts/c.tex': 'Chapter C.',
  }
  const folder = await fixture(t, files)
  const main = await findMainTex(folder)
  assert.equal(main.rel, 'root.LTX')
  for (const file of Object.keys(files)) assert.equal(shouldTranslateFile(file), true)
  for (const file of ['../main.ltx', 'part/../../bad.latex', '/root.tex', 'C:\\foo.tex', 'a.tex.pdf', 'main.sty']) {
    assert.equal(shouldTranslateFile(file), false, file)
  }
  assert.deepEqual(collectInputs(source), ['parts/a.LATEX', 'parts/b.ltx', 'parts/c.tex'])
  const sources = new Map(Object.entries(files))
  const byFile = prepareSegments(sources, [], { id: 'test' }, main.rel)
  const rows = documentOrder(main.rel, sources, [...byFile.values()].reverse().flat())
  assert.deepEqual(rows.map(row => row.file), Object.keys(files))
  assert.equal(parseLog('parts/a.LATEX:3: Missing } inserted.')[0].line, 3)
})

test('图形宏可跨文件多层拼接路径，保护编号、裁剪坐标和图片名，提取实际图注', () => {
  const defs = tex`\newcommand{\row}[7]{\parbox{2cm}{#1\\#2}\framepiece{#3}{#4}{#5}{#6}{#7}}
\newcommand{\panel}[4]{\row{#1}{#2}{#3}{0}{10}{20}{40}\caption[Brief]{\textbf{#4}}}
\newcommand{\direct}[5]{\foreach \k in {0,1}{\includegraphics[width=#5]{images/#4}}}
\newcommand{\mixed}[3]{\includegraphics{images/#2.png}\captionof{figure}{Panel: #3}\label{#1}}
\newcommand{\same}[3]{\includegraphics{images/#3.png}\caption{#3}}`
  const child = tex`\newcommand{\framepiece}[5]{\includegraphics[viewport={#2} {#3} {#4} {#5}, clip]{images/real_#1.jpg}}`
  const source = tex`\begin{figure}
\direct{Robot}{demo}{8/10}{real_pusht.jpg}{.3\linewidth}
\row{Shuffle blocks}{10/10}{shuffle}{2}{200}{40}{420}
\panel{task}{score}{hidden_path}{Frame sequence for the user.}
\mixed{labelkey}{folder}{Visible explanation.}
\same{unused}{extra}{identifier}
\end{figure}
Normal text after the figure.`
  const specs = collectMacroSpecs([defs, child])
  const rows = scanLatex(source, false, undefined, specs).segments
  assert.deepEqual(rows.map(row => row.payload.trim()), [
    'Frame sequence for the user.', 'Visible explanation.', 'Normal text after the figure.',
  ])
  assert.deepEqual(rows.map(row => row.kind), ['caption', 'caption', 'para'])
  for (const row of rows) assert.equal(source.slice(row.start, row.end), row.payload)
})

test('真实首轮 aux 决定是否补跑 BibTeX，保留主书目，独立附录的 bbl 不干扰正文', async t => {
  const dir = await fixture(t, {
    'main.aux': tex`\relax
\citation{demo}
\bibstyle{plain}
\bibdata{refs}`,
    'supplement.bbl': 'Supplement bibliography.',
    'chapters.aux': tex`\bibstyle{plain}
\@input{parts/refs.aux}`,
    'parts/refs.aux': tex`\bibdata{data/refs,more}
\@input{chapters.aux}`,
    'biber.aux': tex`\abx@aux@cite{0}{ref}`,
    'outside.aux': tex`\bibstyle{plain}
\bibdata{../private}`,
    'other.aux': tex`\bibstyle{plain}
\bibdata{refs}
\@input{../secret.aux}`,
  })
  assert.equal(await needsBibtex(dir, 'main'), true)
  assert.equal(await needsBibtex(dir, 'chapters'), true)
  for (const name of ['missing', 'biber', 'outside', 'other', '../untrusted']) {
    assert.equal(await needsBibtex(dir, name), false, name)
  }
  await fs.writeFile(path.join(dir, 'main.bbl'), 'Complete author-supplied bibliography.')
  assert.equal(await needsBibtex(dir, 'main'), false)
})

test('旧式引用排序和图片更新只在明确的包声明和参数上启用兼容', () => {
  const source = tex`\usepackage{citesort}
\usepackage[keeplastbox,checkfootnote]{flushend}
\usepackage{epstopdf}
\epstopdfsetup{update}
% \epstopdfsetup{update}
\cite[Sec.~2]{second,first}`
  const out = sanitizePreamble(source).tex
  assert.ok(out.includes(tex`\IfFileExists{citesort.sty}{\usepackage{citesort}}{\usepackage{cite}}`))
  assert.ok(out.includes(tex`\usepackage[checkfootnote]{flushend}`))
  assert.ok(out.includes(tex`\cite[Sec.~2]{second,first}`))
  assert.equal(out.split('\n').length, source.split('\n').length)
  assert.ok(out.includes('% ' + tex`\epstopdfsetup{update}`))
  assert.equal((out.match(/\\epstopdfsetup/g) || []).length, 1)
  for (const original of [
    tex`\usepackage[custom]{citesort}`, tex`\usepackage{citesort}[2022]`,
    tex`\usepackage{foo,citesort}`, tex`\usepackage[keeplastbox]{other}`,
    tex`\epstopdfsetup{outdir=foo}`, tex`% \usepackage{citesort}`,
  ]) assert.equal(sanitizePreamble(original).tex, original)
})

test('保留 IEEE 多文件论文的希腊字形与重音，并只翻译期刊固定标签', () => {
  const paper = tex`\documentclass[journal]{IEEEtran}\begin{document}\input{content.tex}\end{document}`
  assert.ok(injectChinese(paper).tex.includes(tex`\PassOptionsToPackage{no-math}{fontspec}`))
  const other = paper.replace('IEEEtran', 'article')
  assert.ok(!injectChinese(other).tex.includes('no-math'))
  assert.ok(injectChinese(other.replace('\\input{content.tex}', tex`$\mathbf{\Theta}$`)).tex.includes('no-math'))
  const style = tex`\newenvironment{keywords}{{\bf Keywords:}}{}
\def\@starteditor{\noindent \small {\bf Editor:~}}
% {\bf Editor:~}
The Keywords: and Editor: are fields.`
  assert.equal(localizeStyle(style), style.replace('Keywords:', '关键词:').replace('Editor:', '编辑:'))
})

test('旧 ACM 的西文字体切换同步中文标题字号，并尊重作者自己的字体定义', () => {
  const source = tex`\documentclass{sig-alternate-05-2015}
\def\subsecfnt{\itshape}
\begin{document}\maketitle\end{document}`
  const fixed = injectChinese(source).tex
  assert.ok(fixed.includes(tex`\let\az@sig@ttlfnt\ttlfnt`))
  assert.ok(fixed.includes(tex`\the\fontdimen6\font`))
  assert.ok(fixed.includes(tex`\heiti\az@sig@secfnt`))
  assert.ok(!fixed.includes(tex`\az@sig@subsecfnt`))
  assert.ok(!injectChinese(source.replace('sig-alternate-05-2015', 'acmart')).tex.includes('az@sig@'))
})

test('期刊关键词在导言区和正文中都能送译，保留分隔命令和无参数开关', () => {
  const input = tex`\documentclass{article}
\keywords{AdS-CFT Correspondence, Black Holes}
\hypersetup{pdfkeywords={Never change private metadata}}
\begin{document}
\keywords{Deep learning\and Time series \and Classification}
\keywords
\section{Main findings}
\end{document}`
  const rows = scanLatex(input).segments
  assert.deepEqual(rows.map(r => r.payload), [
    'AdS-CFT Correspondence, Black Holes',
    'Deep learning⟦0⟧ Time series ⟦1⟧ Classification',
    'Main findings',
  ])
  assert.deepEqual(rows[1].tokens.map(t => t.raw), ['\\and', '\\and'])
  assert.equal(input.slice(rows[0].start, rows[0].end), 'AdS-CFT Correspondence, Black Holes')
  const cls = tex`\def\keywords{\if@twocolumn
\section*{Keywords}
\fi}
% \section*{Keywords}
\section*{Keywords and indexing}`
  assert.equal(localizeStyle(cls), cls.replace('{Keywords}', '{关键词}'))
})
