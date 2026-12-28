import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scanLatex } from '../src/lib/latex/scan'
import { prepareSegments } from '../src/lib/latex/segments'
import { visibleSource } from '../src/lib/latex/lex'
import { restorePayload } from '../src/lib/latex/restore'
import { injectChinese, localizeStyle, sanitizePreamble } from '../src/lib/latex/preamble'
import { layoutSource, usesAmsMath } from '../src/lib/latex/layout-source'
import { graphicResolver } from '../src/lib/latex/graphics'
import { decodeTex } from '../src/lib/latex/source'
import { textOverlap } from '../src/lib/latex/pdf-audit'
import { inspectLog } from '../src/lib/latex/layout-log'
import { applyLayoutPlan, measureHeights, responsiveLayout } from '../src/lib/latex/responsive'

const tex = String.raw

test('A&A 旧模板仅在文末复读 aux 时切换 natbib，保留首次读取的重复文献检查', () => {
  const input = tex`\documentclass[longauth]{aa}
% \begin{document}
\usepackage{natbib}
\begin{document}
Text \citep{First,Second}.
\end{document}`
  for (const source of [input, input.replace('{natbib}', '{natbib}\n\\usepackage{ctex}')]) {
    const output = injectChinese(source).tex
    const start = output.indexOf(tex`\@ifclassloaded{aa}`)
    const before = output.slice(start, output.lastIndexOf(tex`\begin{document}`))
    assert.ok(start > output.indexOf(tex`\usepackage{natbib}`))
    assert.ok(before.includes(tex`\@ifpackageloaded{natbib}`))
    assert.ok(before.includes(tex`\@ifundefined{NAT@testdef}`))
    assert.ok(before.includes(tex`\ifpatchable{\enddocument}{\@enddocumenthook}`))
    assert.ok(before.includes(tex`\ifpatchable{\enddocument}{\input\jobname.aux}`))
    assert.ok(before.includes(tex`\let\@newl@bel\@testdef\let\bibcite\NAT@testdef`))
    assert.equal(output.split(tex`\let\bibcite\NAT@testdef`).length, 2)
    assert.ok(output.endsWith(tex`\begin{document}
Text \citep{First,Second}.
\end{document}`))
  }
  for (const cls of ['aa_local', 'aa-survey2']) {
    const output = injectChinese(input.replace('{aa}', '{' + cls + '}')).tex
    assert.ok(output.includes('\\@ifclassloaded{' + cls + '}'))
    assert.equal(output.split(tex`\let\bibcite\NAT@testdef`).length, 2)
  }
  for (const cls of ['aastex631', 'article', 'aaa', 'aa/else', 'aa_special.cls']) {
    assert.ok(!injectChinese(input.replace('{aa}', '{' + cls + '}')).tex.includes('AZAA-AUX'))
  }
})

test('PRIMEarxiv 样式中的摘要标题可本地化，但原稿示例和术语原样保留', () => {
  const style = tex`\renewenvironment{abstract}
{\centerline{\normalsize \bfseries Abstract}\vskip 0.1in\begin{quote}}{\end{quote}}
% {\normalsize \bfseries Abstract}
{\normalsize \bfseries Abstract syntax trees}`
  assert.equal(localizeStyle(style), style.replace('Abstract', '摘要'))
})

test('textpos 的锚点和带单位的坐标不进入正文，声明后仍能翻译链接说明', () => {
  const source = tex`\begin{textblock*}{.8\textwidth}[.5,0](0.53\textwidth, -.723\textwidth)
Code for the model: \url{https://example.org/code}
\end{textblock*}
\begin{textblock}{8}% ignored (
 [0,1]%
 (2,\dimexpr(4pt+1pt)\relax)
An additional description.
\end{textblock}`
  const rows = scanLatex(source).segments
  assert.equal(rows.length, 2)
  assert.match(rows[0].payload, /Code for the model/)
  assert.match(rows[1].payload, /additional description/)
  for (const row of rows) assert.doesNotMatch(source.slice(row.start, row.end), /textwidth|-.723|\.5,0|dimexpr|\[0,1\]/)
})

test('microtype 联合激活字宽调整时仅对 XeTeX 关闭扩展，保留字距和其他选项', () => {
  const input = tex`\usepackage[
    activate={true,nocompatibility},
    tracking=true % keep the setting
  ]{microtype}`
  const fixed = sanitizePreamble(input)
  const command = tex`\ifdefined\XeTeXversion\PassOptionsToPackage{expansion=false}{microtype}\fi`
  assert.equal(fixed.tex, tex`\PassOptionsToPackage{activate={true,nocompatibility},tracking=true}{microtype}` +
    command + tex`\usepackage{microtype}`)
  assert.equal(sanitizePreamble(fixed.tex).tex, fixed.tex)
  for (const line of [tex`\RequirePackage[expansion=true]{microtype}`, tex`\usepackage[activate]{microtype}`,
    tex`\PassOptionsToPackage{activate={true,nocompatibility}}{microtype}`]) {
    assert.ok(sanitizePreamble(line).tex.includes(command))
  }
  for (const line of [tex`\usepackage[activate=true,expansion=false]{microtype}`,
    tex`\usepackage[activate=false,tracking=true]{microtype}`, tex`\usepackage[activate=true]{other}`,
    tex`% \usepackage[expansion=true]{microtype}`, tex`\usepackage[expansion=\userChoice]{microtype}`]) {
    assert.equal(sanitizePreamble(line).tex, line)
  }
})

test('旧 CVPR 的 Times 字体避免 microtype 查询非原生字形，作者选项保留', () => {
  const cvpr = tex`\usepackage[final]{cvpr}
\usepackage{microtype}`
  const fix = sanitizePreamble(cvpr).tex
  assert.ok(fix.includes(tex`\PassOptionsToPackage{protrusion=false}{microtype}\usepackage{microtype}`))
  assert.equal(sanitizePreamble(fix).tex, fix)
  for (const source of ['% ' + cvpr, cvpr.replace('cvpr', 'booktabs'),
    cvpr.replace('{microtype}', '[protrusion=false]{microtype}')]) {
    assert.equal(sanitizePreamble(source).tex, source)
  }
})

test('并排图宽度略超一栏时按半栏适配，明确间距、另起一行与不同宽度不动', () => {
  const panel = tex`\begin{subfigure}[t]{.51\textwidth}\includegraphics[width=\textwidth]{test}\end{subfigure}`
  const pair = (gap: string, second = panel) => tex`\begin{figure}` + panel + gap + second + tex`\end{figure}`
  for (const join of ['', '%\n   ', '% comment\n ']) {
    const result = layoutSource(pair(join))
    assert.equal(result, pair(join).replaceAll(tex`.51\textwidth`, tex`.5\linewidth`))
    assert.equal(layoutSource(result), result)
  }
  for (const source of [pair('\n'), pair('\n\n'), pair(tex`\hspace{-.02\textwidth}`),
    pair(tex`\\`), pair('', panel.replace('.51', '.52')), pair('').replaceAll('.51', '.61')]) {
    assert.equal(layoutSource(source), source)
  }
})

test('保护裸尺寸、分隔参数宏、寄存器、换行的文件名和引文键', () => {
  const source = tex`\def\parse#1arXiv:#2 [#3]#4@{internal text #4}
\abstract{Long abstract with a protected $x^2$.}
\setbox\tablebox=\vbox{\halign{protected title #\cr}}
\vglue -10mm \openup .2em \vskip0.8em plus 1pt minus .1pt
\textheight 9in
\voffset -0.1in
\oddsidemargin 0.3in \linewidth .75\textwidth
\tblskip = 3mm Text before \citep[see {]}][item]% source comment
 {uniqueKey} and \includegraphics[width=.75\linewidth]%
 {folder/data-file.pdf} text after.`
  const rows = scanLatex(source).segments
  assert.equal(rows[0].kind, 'abstract')
  const row = rows.find(s => s.payload.includes('Text before'))!
  assert.ok(row.payload.includes('text after'))
  assert.doesNotMatch(rows.map(x => x.payload).join(' '), /protected title|internal|arXiv|uniqueKey|folder|mm|em plus|tblskip|source comment|9in|0\.1in|0\.3in|\.75/)
  const restored = restorePayload(row.payload, row.tokens)
  assert.ok(restored.ok && restored.latex?.includes('{uniqueKey}') && restored.latex.includes('folder/data-file.pdf'))
})

test('跨文件识别自定义多参公式、可见修订和图注，保持隐藏草稿及路径不变', () => {
  const defs = tex`\newcommand{\metric}[4][3cm]{\begin{equation}#2\mbox{#3}#4\end{equation}}
\newcommand{\revision}[2]{#2}
\newcommand{\picturegroup}[4]{\includegraphics[width=#4]{#1}\subcaption{#2}\caption{#3}\label{fig:#1}}
\newcommand{\shared}[3]{\caption{#2}\label{#2}\caption{#3}\label{#1}}`
  const chapter = tex`Text before.
\metric[2.5cm]{H_0=67.7}
 {lowE, lensing}{,\label{eq:one}}
Text after. \revision{discarded words}{Visible new explanation.}
\picturegroup{myImage}{Visible panel text}{Full figure description}{.5\linewidth}
\shared{keyA}{keyB}{Caption of these results.}`
  const sources = new Map([['main.tex', defs], ['part.tex', chapter]])
  const rows = prepareSegments(sources, [], { id: 'test' }, 'main.tex').get('part.tex')!
  const prose = rows.map(s => s.payload).join('\n')
  for (const term of ['Text before', 'Text after', 'Visible new explanation', 'Visible panel text', 'Full figure description']) {
    assert.ok(prose.includes(term), term)
  }
  assert.doesNotMatch(prose, /lowE|lensing|discarded|H_0|eq:one|myImage|linewidth|key[AB]/)
  assert.equal(rows.filter(s => s.kind === 'caption').length, 3)
  for (const [i, row] of rows.entries()) {
    assert.ok(row.start >= (rows[i - 1]?.end ?? 0))
    assert.equal(row.origLatex, chapter.slice(row.start, row.end))
    assert.ok(restorePayload(row.payload, row.tokens, row.origLatex).ok)
  }
})

test('多种图注保留字号命令、类型与短图注，标题和公式分开', () => {
  const source = tex`\captionof{table}[List of tables]{\small{A long table description}}
\caption*{\scriptsize{Subfigure comparison}} \caption{\small A regular figure description}
\parhead{Evaluation results}Body text continues.`
  const rows = scanLatex(source).segments
  assert.deepEqual(rows.map(x => x.kind), ['caption', 'caption', 'caption', 'heading', 'para'])
  for (const row of rows.slice(0, 3)) {
    assert.doesNotMatch(row.payload, /List of tables|caption|scriptsize|small/)
    assert.match(row.payload, /description|comparison/)
    const restored = restorePayload(row.payload, row.tokens)
    assert.ok(restored.ok && restored.latex === source.slice(row.start, row.end))
  }
})

test('代码里的特殊字符、伪指令与暂时缺少结束符的行不会影响后文', () => {
  const literal = tex`% \usepackage{minted}
\begin{minted}{tex}
\usepackage{minted} \makecell{Results}
\pdfminorversion=5
\begin{figure}[!ct]
\end{minted}
\verb|\begin{figure}[!ct]|
\mintinline[fontsize=\small]{python}{n % 3} \lstinline{a % b}
\inputminted[linenos]{python}%
 {examples/secret_file.py}`
  assert.equal(sanitizePreamble(literal).tex, literal)
  const source = literal + '\n' + tex`\verb|oops
The next paragraph. \mintinline{python}{n % 3} More prose.`
  const masked = visibleSource(source)
  assert.equal(masked.length, source.length)
  assert.equal(masked.indexOf('More prose'), source.indexOf('More prose'))
  const all = scanLatex(source).segments.map(s => s.payload).join(' ')
  assert.doesNotMatch(all, /secret|python|figure|minted|examples/)
  assert.match(all, /next paragraph/)
  assert.match(all, /More prose/)
  const adapted = sanitizePreamble(tex`\usepackage[frozencache]{minted}
\usepackage{subfigure,epsfig}`)
  assert.match(adapted.tex, /\\RequirePackage\{fvextra\}/)
  assert.match(adapted.tex, /\\usepackage\{subfigure,epsfig\}/)
  assert.doesNotMatch(adapted.tex, /write18|shell-escape/)
})

test('旧模板的版式调整保留类选项、独立子图包与行内其他间距', () => {
  const r = injectChinese(tex`\documentclass[twocolumn,letterpaper]{revtex4-1}
\begin{document}Test\end{document}`)
  assert.ok(r.injected)
  assert.ok(r.tex.includes(tex`\IfFileExists{revtex4-1.cls}`))
  assert.ok(r.tex.includes(tex`\documentclass[twocolumn,letterpaper]{revtex4-2}`))
  const lncs = injectChinese(tex`\documentclass{llncs}
\begin{document}Test\end{document}`).tex
  assert.ok(lncs.includes(tex`\PassOptionsToPackage{no-math}{fontspec}`))
  const style = tex`\ProvidesClass{sig-alternate-05-2015}
\csname #1mark\endcsname{#7}%
  \vskip -12pt % section head spacing
\pdfpagewidth=8.5in
\vskip -1pt`
  const changed = localizeStyle(style)
  assert.doesNotMatch(changed, /-12pt/)
  assert.match(changed, /\\ifdefined\\pdfpagewidth/)
  assert.ok(changed.endsWith(tex`\vskip -1pt`))
  assert.equal(localizeStyle(style.replace('sig-alternate', 'other')).includes('-12pt'), true)
  assert.equal(layoutSource(tex`\begin{figure*}[!ct] \begin{table}[c] \begin{table}[bh]`),
    tex`\begin{figure*}[!t] \begin{table}[htbp] \begin{table}[bh]`)
})

test('密集数据表按列实测，普通文字列保持自动换行', () => {
  const head = tex`\newcolumntype{Y}{>{\centering\arraybackslash}X}
\begin{tabularx}{\linewidth}{l|YYYYYYYY}`
  const row = tex`Data & 11.2 & 24 & 77 & 88 & 98.31 & 99.0 & 99.12 & 99.0\\`
  const table = head + row.repeat(5) + tex`\end{tabularx}`
  const fitted = layoutSource(table)
  assert.ok(fitted.includes(tex`\begin{tabular}{l|cccccccc}`))
  assert.ok(fitted.includes(row.repeat(5)))
  assert.equal(layoutSource(fitted), fitted)
  const prose = table.replace(/\d+/g, 'Text that must wrap')
  assert.equal(layoutSource(prose), prose)
  const saved = tex`\halign{\hbox to 1.2in{#\myLeader}& #\cr} $$\hss\copy\tablebox\hss$$`
  assert.ok(layoutSource(saved).includes(tex`\ArxivZhFitSaved{\tablebox}`))
  assert.ok(layoutSource(saved).includes(tex`\ArxivZhLeader{1.2in}{#}{\myLeader}`))
})

test('只转换结构明确的旧公式，保留重复别名、跨行编号、正文相邻的行内公式', () => {
  const eq = tex`\begin{eqnarray}
a &=& 1\label{a}\\[1pt]
b &\leq& 2\label{b}
\end{eqnarray}`
  assert.ok(usesAmsMath(tex`\usepackage{amsmath,graphicx}`))
  assert.ok(!usesAmsMath(tex`% \usepackage{amsmath}`))
  assert.equal(layoutSource(eq), eq)
  const aligned = layoutSource(eq, true)
  assert.ok(aligned.includes(tex`\begin{align}`) && aligned.includes(tex`\label{a}\\[1pt]`))
  assert.ok(aligned.includes(tex`b &\leq  2\label{b}`))
  for (const suffix of [tex`\nonumber`, tex`\label{alias}`, tex`\tag{v}`]) {
    const ambiguous = eq.replace(tex`\label{b}`, tex`\label{b}` + suffix)
    assert.equal(layoutSource(ambiguous, true), ambiguous)
  }
  const body = 'x=' + 'z+'.repeat(26) + 'a'
  const inline = '$x$$' + body + '$$y$'
  assert.equal(layoutSource(inline), inline)
  assert.equal(layoutSource('Some $$' + body + '$$ text'), 'Some \\[' + body + '\\] text')
  const special = '$$' + body + '\\eqno(1)$$'
  assert.equal(layoutSource(special), special)
})

test('高度调整只作用于有日志证据的标题、长表和拥挤栏内的指定图', () => {
  const overflow = tex`Overfull \vbox (2.92921pt too high) has occurred while \output is active []`
  const page = ['AZP:1:39158276:55380990:2770206:3687710', 'AZM:34310108:46202880:16761838:786432']
  const boxes = ['AZB:F:2435:34310108:19180160:0:2770206:32513120', 'AZB:F:2476:16761838:24593249:0:20318476:6740223']
  const log = [...page, overflow, ...page, ...boxes].join('\n')
  const measured = measureHeights(log)
  assert.deepEqual([...measured.floats!.keys()], ['2476:24593249'])
  assert.equal(inspectLog(log).issues.find(x => x.message.includes('高度'))?.page, 2)
  assert.equal(measureHeights([...page, ...boxes].join('\n')).floats?.size, 0)
  const tall = measureHeights([tex`LaTeX Warning: Optional argument of \twocolumn too tall on page 1.`,
    overflow, ...page, 'AZLONG:1', 'AZLONGEND', 'AZLONG:2', overflow, 'AZLONGEND'].join('\n'), measured)
  assert.equal(tall.title, true)
  assert.deepEqual([...tall.longTables], [2])
  const source = applyLayoutPlan(responsiveLayout, new Map(), new Set(), false, false, tall)
  assert.match(source, /azf:2476:24593249/)
  assert.match(source, /azl:2/)
  assert.doesNotMatch(source, /azl:1/)
  assert.equal(applyLayoutPlan(source, new Map()), responsiveLayout)
})

test('PDF 实际文字坐标能检出标题压正文，同时排除相邻栏和重复字形', () => {
  const word = (x: number, y: number, t = '评分结果讨论') =>
    `<word xMin="${x}" yMin="${y}" xMax="${x + 65}" yMax="${y + 10}">${t}</word>`
  const head = word(50, 60)
  assert.ok(textOverlap(head + word(53, 64, '全部样本的平均值')))
  assert.ok(!textOverlap(head + word(155, 62)))
  assert.ok(!textOverlap(head + word(50, 70)))
  assert.ok(!textOverlap(head + head))
})

test('图层坐标、图片路径、人物照片和姓名不会进入翻译正文', () => {
  const source = tex`\begin{figure}
\begin {overpic}[width=\columnwidth]{assets/view-north}
% \end{overpic}
\begin{overpic}{nested}\end{overpic}
\put (61,3) {\color{white}Overlay mark}
\end {overpic}
\begin{Overpic}{\includegraphics{assets/overview}}
\put (82.2,5) {Panel label}
\end{Overpic}
\caption{The illustration with measurements.}
\end{figure}
\begin{IEEEbiography}[{\includegraphics[width=1in,clip]{portrait.png}}]%
  {First Author}
The author received a degree.
\end{IEEEbiography}
\begin{IEEEbiographynophoto}{Second Author}
The other author writes about mathematics.
\end{IEEEbiographynophoto}`
  const rows = scanLatex(source).segments
  const prose = rows.map(s => s.payload).join(' ')
  assert.doesNotMatch(prose, /portrait|width|First Author|Second Author|Overlay|82\.2|view-north|Panel label/)
  assert.match(prose, /received a degree/)
  assert.match(prose, /writes about mathematics/)
  const caption = rows.find(s => s.kind === 'caption')!
  assert.equal(restorePayload(caption.payload, caption.tokens).latex, tex`\caption{The illustration with measurements.}`)
})

test('旧源码编码在编译和阅读时使用同一份字符偏移，合法 UTF-8 原样保留', () => {
  for (const s of ['\ufeff标题\r\n\\section{Title}', 'café', '保留原始 � 字符']) {
    assert.equal(decodeTex(Buffer.from(s)), s)
  }
  assert.equal(decodeTex(Buffer.from('S\xa1\xaf93-M\xa1\xaf96', 'latin1')), 'S’93-M’96')
  assert.equal(decodeTex(Buffer.from('\\usepackage[latin1]{inputenc}\nM\xfcller', 'latin1')),
    '\\usepackage[latin1]{inputenc}\nMüller')
  assert.equal(decodeTex(Buffer.from('\\usepackage[GBK]{inputenc}\n\xd6\xd0\xce\xc4', 'latin1')),
    '\\usepackage[GBK]{inputenc}\n中文')
})

test('旧 EPS 只在编译目录或声明的图片目录中存在同名 PDF 时改写', () => {
  const resolve = graphicResolver([
    'doc/main.tex', 'doc/img/one.pdf', 'doc/img/two-eps-converted-to.pdf',
    'doc/both.eps', 'doc/both.pdf', 'other/unknown.pdf', 'root.pdf', 'doc/c.pdf',
  ], 'doc/main.tex', tex`\graphicspath{{img/}{}}
% \graphicspath{{../other/}}`)
  const good = tex`\includegraphics*[width=.9\linewidth]{one.eps}
\includegraphics[0,0][10,20]{two.PS}
\includegraphics{ c.eps }`
  const keep = tex`\includegraphics{both.eps}\includegraphics{unknown.eps}
\includegraphics{root.eps}\includegraphics{../root.eps}\includegraphics{\name.eps}
% \includegraphics{one.eps}
\verb|\includegraphics{one.eps}|
\begin{verbatim}
\includegraphics{two.ps}
\end{verbatim}`
  const out = resolve(good + '\n' + keep)
  assert.equal(out.count, 3)
  assert.equal(out.text, good.replace('one.eps', 'one.pdf').replace('two.PS', 'two-eps-converted-to.pdf')
    .replace('c.eps', 'c.pdf') + '\n' + keep)
  assert.deepEqual(resolve(out.text), { text: out.text, count: 0 })
})

test('适配旧 MNRAS、Elsevier、IEEE 类时尊重作者已有设置', () => {
  const source = tex`\documentclass[usenatbib]{mn2e}
\newcommand{\ion}[2]{#1#2}
\usepackage[draft]{hyperref}
\voffset=-0.8cm
\begin{document}Test\end{document}`
  const mn = injectChinese(source).tex
  assert.ok(mn.includes(tex`\IfFileExists{mn2e.cls}{\documentclass[usenatbib]{mn2e}}`))
  assert.ok(mn.includes(tex`\PassOptionsToPackage{draft}{hyperref}\documentclass[usenatbib]{mnras}\let\ion\relax`))
  assert.ok(mn.includes(tex`\@ifclassloaded{mnras}{\ifdim\voffset<0pt`))
  assert.ok(mn.includes(tex`\footskip+8pt\relax<\paperheight`))
  const els = injectChinese(tex`\documentclass{elsarticle}
\abstracttitle{概要}\begin{document}Test\end{document}`).tex
  assert.ok(!els.includes(tex`\abstracttitle{摘要}`))
  assert.ok(els.includes(tex`\keywordtitle{关键词}`))
  const ieee = injectChinese(tex`\documentclass{IEEEtran}\begin{document}Test\end{document}`).tex
  assert.ok(ieee.includes(tex`\let\keywords\IEEEkeywords`))
  assert.ok(!ieee.includes('AZMNRAS'))
})

test('清除满栏旧式子图的额外空格，保留标签、注释、行号与较小的图', () => {
  const s = tex`\subfigure[Description]{
 \label{fig:example}
 \includegraphics[width=\linewidth]{panel}
}`
  const result = layoutSource(s)
  assert.equal(result.split('\n').length, s.split('\n').length)
  assert.ok(result.includes(tex`\label{fig:example}`))
  assert.match(result, /\{%\n\\label\{fig:example\}%\n\\includegraphics/)
  assert.equal(layoutSource(result), result)
  for (const k of [s.replace('width=', 'width=.7'), s.replace('panel}', 'panel}% comment')]) {
    assert.equal(layoutSource(k), k)
  }
})

test('仅首页确认双栏标题过高又独占一页时进一步收紧行距', () => {
  const tall = tex`LaTeX Warning: Optional argument of \twocolumn too tall on page 1.`
  const floatsOnly = 'LaTeX Warning: Text page 1 contains only floats.'
  const log = tall + '\n' + floatsOnly
  const first = measureHeights(log)
  assert.equal(first.title, true)
  assert.equal(first.compactAgain, false)
  assert.equal(measureHeights(tall).title, false)
  assert.equal(measureHeights(floatsOnly).title, false)
  assert.equal(measureHeights('AZP:1:2:3:4:5\n' + log).title, false)
  assert.equal(measureHeights('', first).compactAgain, false)
  const again = measureHeights(log, first)
  assert.equal(again.compactAgain, true)
  assert.ok(applyLayoutPlan(responsiveLayout, new Map(), new Set(), false, false, again)
    .includes(tex`\let\az@talltitle\@empty`))
  assert.equal(inspectLog(log).issues.find(i => i.kind === 'overflow')?.page, 1)
})

test('文档入口位于投稿格式条件分支时，排版钩子在分支之前加载且只加载一次', () => {
  const source = tex`\documentclass{article}
\usepackage{ifthen}
\ifthenelse{\boolean{journal}}{\input{style}
\begin{document}
}{}
\ifthenelse{\boolean{preprint}}{\begin{document}}{}
Body of the paper.
\end{document}`
  const result = injectChinese(source).tex
  assert.ok(result.indexOf('% arxiv-zh: float layout') > result.indexOf(tex`\usepackage{ifthen}`))
  assert.ok(result.indexOf('% arxiv-zh: float layout') < result.indexOf(tex`\ifthenelse{`))
  assert.ok(result.indexOf(tex`\AtBeginDocument{`) < result.indexOf(tex`\ifthenelse{`))
  assert.equal(result.split('% arxiv-zh: float layout').length, 2)
  assert.ok(result.endsWith(source.slice(source.indexOf(tex`\ifthenelse`))))
})

test('修订模式保留注释环境与显式选项，只扫描最终可见的增补及替换内容', () => {
  const head = tex`\usepackage{verbatim}
\usepackage[final]{changes}
\usepackage[colorinlistoftodos,textsize=tiny]{todonotes}`
  const patched = sanitizePreamble(head).tex
  assert.ok(patched.includes(tex`\PassOptionsToPackage{commandnameprefix=ifneeded}{changes}`))
  assert.ok(patched.includes(tex`\PassOptionsToPackage{colorinlistoftodos,textsize=tiny}{todonotes}`))
  assert.equal(sanitizePreamble(patched).tex, patched)
  const explicit = head.replace('[final]', '[final,commandnameprefix=always]')
  assert.ok(!sanitizePreamble(explicit).tex.includes('ifneeded'))
  const chapter = tex`\added[id=author]{An inserted paragraph with $x$ and \ref{old}.}

\caption{The \replaced[id=editor]{new diagram}{discarded draft} shows our results.}
\deleted[id=author]{A deleted sentence.}
Regular final sentence.`
  const sources = new Map([['article.tex', head], ['part.tex', chapter]])
  const rows = prepareSegments(sources, [], { id: 'example' }, 'article.tex').get('part.tex')!
  const body = rows.map(s => s.payload).join(' ')
  assert.match(body, /inserted paragraph/)
  assert.match(body, /new diagram/)
  assert.match(body, /Regular final sentence/)
  assert.doesNotMatch(body, /author|editor|discarded|deleted sentence/)
  const caption = rows.find(s => s.kind === 'caption')!
  assert.ok(caption.payload.includes('shows our results'))
  for (const s of rows) assert.equal(restorePayload(s.payload, s.tokens).latex, s.origLatex?.trim())
})

test('AASTeX 星表保留列格式、位置、目录编号和值，只扫描表题与注释', () => {
  const source = tex`\startlongtable
\begin{deluxetable*}{lrr}[htb!]
\tablecaption{Measured source properties.}
\tablehead{\colhead{Field} & \colhead{Units} & \colhead{Format}}
\startdata
Gaia EDR3 2000000000000000000 & arcsec & float32 \\
\enddata
\tablecomments{Uncertainties are shown in parentheses.}
\end{deluxetable*}
\section{Discussion}
\plotone
 {images/catalogue.png}
Ordinary text.`
  const rows = scanLatex(source).segments
  const text = rows.map(s => s.payload).join(' ')
  assert.equal(rows.filter(s => s.kind === 'caption').length, 2)
  assert.match(text, /Measured source properties/)
  assert.match(text, /Uncertainties are shown/)
  assert.match(text, /Ordinary text/)
  assert.doesNotMatch(text, /lrr|htb|Gaia|float32|200000|arcsec|Field|Units|Format|catalogue/)
  const layout = layoutSource(source)
  assert.ok(layout.includes(tex`\pagegoal-\pagetotal`))
  assert.equal(layoutSource(layout), layout)
  const short = source.replace(tex`\startlongtable`, '')
  assert.equal(layoutSource(short), short)
  const a = injectChinese(tex`\documentclass[twocolumn]{aastex631}
\newcommand{\jmp}[1]{#1}
\begin{document}\appendix ` + source + tex`\end{document}`).tex
  assert.ok(a.includes(tex`\let\jmp\relax`))
  assert.ok(a.includes(tex`\csname if@two@col@app\endcsname\else`))
  const jhep = injectChinese(tex`\documentclass{article}
\usepackage{jheppub}\begin{document}Sample.\end{document}`).tex
  assert.ok(jhep.includes(tex`\PassOptionsToPackage{no-math}{fontspec}`))
})

test('graphics preserve exact paths, repair unique case variants and leave conflicting images untouched', () => {
  const fix = graphicResolver([
    'doc/main.tex', 'doc/pics/Case-2-v4-small.pdf', 'doc/Plot.PNG',
    'doc/pics/SubDir/fig.png', 'doc/pics/Match.pdf', 'doc/folder/Match.pdf',
    'doc/one.pdf', 'doc/ONE.pdf', 'doc/img.jpg', 'doc/IMG.png',
    'outside/Elsewhere.pdf', 'doc/Bad#name.pdf',
  ], 'doc/main.tex', tex`\graphicspath{{pics/}{folder/}}`)
  const source = tex`\includegraphics[width=\linewidth]{pics/Case-2-V4-small.pdf}
\includegraphics{case-2-v4-SMALL.PDF}
\plotone{plot.png}
\includegraphics{Subdir/Fig}
\includegraphics{ picS/Case-2-v4-small.PDF }`
  const out = fix(source)
  assert.equal(out.count, 5)
  assert.equal(out.text, tex`\includegraphics[width=\linewidth]{pics/Case-2-v4-small.pdf}
\includegraphics{Case-2-v4-small.pdf}
\plotone{Plot.PNG}
\includegraphics{SubDir/fig.png}
\includegraphics{ pics/Case-2-v4-small.pdf }`)
  const keep = tex`\includegraphics{one.pdf}\includegraphics{One.pdf}
\includegraphics{MATCH.pdf}\includegraphics{Img}
\includegraphics{../outside/elsewhere.pdf}\includegraphics{elsewhere.pdf}
\includegraphics{bad#Name.pdf}\includegraphics{\name.PNG}
% \includegraphics{plot.png}
\verb|\includegraphics{plot.png}|`
  assert.deepEqual(fix(keep), { text: keep, count: 0 })
  assert.deepEqual(fix(out.text), { text: out.text, count: 0 })
})
