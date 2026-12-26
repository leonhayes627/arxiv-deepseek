import assert from 'node:assert/strict'
import test from 'node:test'
import { layoutSource } from '../src/lib/latex/layout-source'
import { injectChinese, localizeStyle, sanitizePreamble } from '../src/lib/latex/preamble'
import { renderFormula } from '../src/lib/latex/render-math'
import { mathNotation } from '../src/lib/latex/reader-math'
import { scanLatex } from '../src/lib/latex/scan'
import { prepareSegments } from '../src/lib/latex/segments'
import { restorePayload } from '../src/lib/latex/restore'

const tex = String.raw

test('跨类别引用使用中文连接词，保留标签顺序和原始命令', () => {
  const source = tex`\documentclass{article}
  \usepackage{cleveref}
  \begin{document}
  见\cref{appendix:task,table:rule,fig:demo}。
  \end{document}`
  const out = injectChinese(source).tex
  for (const part of [tex`\def\crefpairgroupconjunction{和}`, tex`\def\crefmiddlegroupconjunction{、}`,
    tex`\def\creflastgroupconjunction{和}`, tex`\cref{appendix:task,table:rule,fig:demo}`]) {
    assert.ok(out.includes(part))
  }
})

test('天文跨页表仅给自然宽度长表调整外侧间距，保留手工设置、单栏和固定表宽', () => {
  const table = tex`\documentclass[preprint2]{aastex6}
  \begin{deluxetable*}{ll}
  \tablewidth{0pt}
  \startdata
  A&B\\
  \enddata
  \end{deluxetable*}`
  const local = layoutSource(table)
  assert.match(local, /\\ifdefined\\longdeluxetable/)
  assert.match(local, /\\setlength\{\\LTpre\}/)
  assert.equal(layoutSource(local), local)
  for (const other of [table.replace('0pt', '40pt'), table.replace('aastex6', 'article'),
      table.replaceAll('deluxetable*', 'deluxetable'), table.replace('\\startdata', '\\LTpost=5pt\\startdata')])
    assert.equal(layoutSource(other), other)
})

test('只为含宽栏推导的旧 REVTeX 双栏图留下浮动页，保护显式间距与排版代码', () => {
  const source = tex`\documentclass[english,twocolumn,aps]{revtex4}
\begin{document}
\tableofcontents{}
\begin{figure}[!ht]\includegraphics{a}\end{figure}
\begin{figure}[htb]\includegraphics{b}\end{figure}
% \begin{figure}[ht]
\begin{widetext}
\begin{equation} x=y \end{equation}
\end{widetext}
\begin{widetext}\setlength{\abovedisplayskip}{8pt}x\end{widetext}
\end{document}`
  const result = layoutSource(source)
  assert.equal(layoutSource(result), result)
  assert.match(result, /\\begin\{figure\}\[!tbp\]/)
  assert.match(result, /\\begin\{figure\}\[htb\]/)
  assert.match(result, /% \\begin\{figure\}\[ht\]/)
  assert.equal(result.match(/\\belowdisplayskip/g)?.length, 1)
  assert.ok(injectChinese(source).tex.includes('tocmax@pagenum'))
  for (const s of [source.replace('twocolumn', 'onecolumn'), source.replace('revtex4', 'revtex4-2'),
    source.replaceAll('widetext', 'center')]) assert.equal(layoutSource(s), s)
})

test('AASTeX 连续尾图与长表只清一次浮动体，不跨过有正文的页面', () => {
  const s = tex`\documentclass[preprint2]{aastex6}
  \begin{document}
  \begin{figure*}\plotone{first.eps}\end{figure*}
  \clearpage
  \begin{figure*}[h]\plotone{second.eps}\caption{Plot.}\end{figure*}
  \clearpage
  \begin{deluxetable*}{ll}\end{deluxetable*}\end{document}`
  assert.equal(layoutSource(s), s.replace('\\clearpage', '\\relax'))
  for (const raw of [s.replace('aastex6', 'article'), s.replace('\\clearpage', 'Text.\\clearpage'),
    s.replace('deluxetable*', 'quotation'), s.replace('[h]', '[t]')]) assert.equal(layoutSource(raw), raw)
})

test('同一行的半宽 minipage 去掉多余波浪空格，其他指定间距保留', () => {
  const box = tex`\begin{minipage}[t]{0.5\linewidth}A\end{minipage}`
  const s = '\\begin{figure*}' + box + '%\n~~~~' + box + '\\end{figure*}'
  const fixed = layoutSource(s)
  assert.doesNotMatch(fixed, /~~~~/)
  assert.equal(fixed.split('\n').length, s.split('\n').length)
  for (const source of [s.replace('0.5', '0.4'), s.replace('~~~~', '\\\\~~~~'),
    s.replace('%\n', '% original\n'), s.replace('~~~~', '\\hspace{1em}')]) {
    assert.equal(layoutSource(source), source)
  }
})

test('数学环境可选标题只取可见标题，保持证明引用和共享计数器', () => {
  const s = tex`\documentclass{article}
  \usepackage{theorem}
  \newtheorem{theorem}{Theorem}[section]
  \newtheorem{lemma}[theorem]{Lemma}
  % \newtheorem{problem}{Problem}
  \begin{document}
  \begin{theorem}[Connectivity of random $k$-nearest graphs~\citep{first,second}]\label{th:connect}
  The main statement follows.
  \end{theorem}
  \begin{lemma}[\citet{third}]Another statement.\end{lemma}
  \begin{theorem}[name=short]This is a statement.\end{theorem}
  \end{document}`
  const rows = scanLatex(s).segments
  assert.equal(rows.filter(r => r.optionalCaption).length, 1)
  assert.equal(rows[0].kind, 'heading')
  assert.match(rows[0].payload, /Connectivity/)
  assert.deepEqual(rows[0].tokens.map(t => t.raw), ['$k$', '\\citep{first,second}'])
  assert.doesNotMatch(rows.map(r => r.payload).join(' '), /third|short|th:connect/)
  const result = injectChinese(s).tex
  assert.ok(result.includes(tex`\newtheorem{theorem}{定理}[section]`))
  assert.ok(result.includes(tex`\newtheorem{lemma}[theorem]{引理}`))
  assert.ok(result.includes(tex`% \newtheorem{problem}{Problem}`))
  assert.ok(result.includes('\\az@thnote'))
  assert.ok(!injectChinese(s.replace('{theorem}\n  \\newtheorem', '{amsthm}\n  \\newtheorem')).tex.includes('\\az@thnote'))
})

test('只有装载图片的传统子图盒子才参与同行测量', () => {
  const row = tex`\mbox{ \subfigure[]{\scalebox{0.4}{\includegraphics{left.pdf}}}
    \subfigure[]{\includegraphics{right.pdf}} }`
  assert.equal(layoutSource(row), row.replace('\\mbox', '\\ArxivZhGraphicBox'))
  const plain = tex`\mbox{ \subfigure[]{Short text} }`
  assert.equal(sanitizePreamble(plain).tex, plain)
})

test('AASTeX 6 老版类名允许 REVTeX 兼容分支，限制宽表标题并保留跨页', () => {
  const cls = tex`\ProvidesClass{aastex}%
  \IfFileExists{revtex4-1.cls}{\def\@revtex@cls{revtex4-1}}{\typeout{missing}\stop}
  \def\@revtex@cls{revtex4-1}
  \global\setbox\longtablebox=\hbox{\currtabletypesize
  \tabcolsep=3pt
  \begin{tabular}{#1}\pt@head
  ##1\end{tabular}}
  %%%
  \bgroup\centering
  \def\table@hook{\currtabletypesize}
  \LTcapwidth=\wd\longtablebox
  \begin{longtable}{#1}`
  const fitted = localizeStyle(cls)
  assert.ok(fitted.includes('AZREV42'))
  assert.ok(fitted.includes('\\ifdim\\wd\\longtablebox>\\columnwidth'))
  assert.ok(fitted.endsWith('\\begin{longtable}{#1}'))
  assert.equal(localizeStyle(fitted), fitted)
  const unrelated = cls.replace('{aastex}', '{unrelated}')
  assert.equal(localizeStyle(unrelated), unrelated)
})

test('旧版方程数组中的纯空行不产生段落，保留嵌套、行号和代码例子', () => {
  const before = tex`\begin{equation}\label{density}
\begin{array}{l}

x = \left\{\begin{array}{ll}
u & x>0 \\ \\

v & x\leq 0\end{array}\right. \\
% Original note
y = 1
\end{array}
\end{equation}`
  const result = layoutSource(before)
  assert.equal(result, before.replaceAll('\n\n', '\n%\n'))
  assert.equal(layoutSource(result), result)
  for (const source of [tex`\begin{verbatim}` + before + tex`\end{verbatim}`,
    before.replace('x =', '\\parbox{2cm}{two\n\nlines} x ='), before.replace('\\end{equation}', '')]) {
    assert.equal(layoutSource(source), source)
  }
})

test('为摘要之后紧挨带脚注的通栏首图留出脚注空间，保留尺寸较小的图和其他图', () => {
  const s = tex`\begin{abstract}An abstract.\end{abstract}
    \addtocounter{footnote}{-1}
    \begin{figure*} [h] \centering
    \includegraphics[width=\textwidth]{figure.pdf}
    \caption{An overview\protect\footnotemark.}
    \label{f:plot}
    \end{figure*}
    \footnotetext{A note about this figure.}`
  const expected = s.replace('width=', 'width=0.90')
  assert.equal(layoutSource(s), expected)
  assert.equal(layoutSource(expected), expected)
  for (const before of [s.replace('[h]', '[t]'), s.replace('footnotetext', 'other'),
      s.replace('footnotemark', 'other'), s.replace('width=', 'width=0.72'),
      s.replace('width=', 'height=4cm,width='), s.replace('figure.pdf}', 'figure.pdf}\\includegraphics{extra}')]) {
    assert.equal(layoutSource(before), before)
  }
})

test('文末连续强制通栏表仅收紧表间距，保留全部数据与作者手工间距', () => {
  const t = tex`\begin{table*}[tbh!]
  \begin{tabular}{cc}A & B \\ 1 & 2 \end{tabular}
  \caption{A complete table.}
  \end{table*}
  `
  const body = t.repeat(5)
  const s = body + '\\end{document}'
  const revised = layoutSource(s)
  assert.ok(revised.endsWith(s))
  assert.match(revised, /\\setlength\{\\dblfloatsep\}/)
  assert.equal(layoutSource(revised), revised)
  for (const raw of [body, body + 'And more.\\end{document}', t.repeat(3) + '\\end{document}',
    s.replaceAll('[tbh!]', '[t]'), '\\setlength{\\dblfloatsep}{4pt}\n' + s]) {
    assert.equal(layoutSource(raw), raw)
  }
})

test('数学修订颜色宏仅展开原有参数，保留句点和操作数', () => {
  const expand = mathNotation([tex`\def\pj#1{{\color{red} #1}}
    \newcommand{\ink}[1]{\textcolor{Blue}{#1}}
    \def\bad#1{{\color{red} #1\input{other}}}`])
  const eq = expand(tex`\langle x|M\rangle\pj{.}+\ink{x_1}`)
  assert.match(eq, /\\rangle\{\.\}/)
  assert.match(eq, /x_1/)
  assert.doesNotMatch(eq, /\\(?:pj|ink|color|textcolor)/)
  assert.match(renderFormula(eq), /katex/)
  assert.equal(expand(tex`\bad{y}`), tex`\bad{y}`)
})

test('无辅助文件时数学引用保留可读标签，不能用标签伪造编号或注入命令', () => {
  const math = tex`\begin{aligned}u &\leq v \\\text{Assumption \ref{assn:mse}} \qquad (\ref{mod1-2}) & \eqref{eq:t_2}\end{aligned}`
  const html = renderFormula(math, true)
  assert.match(html, /assn:mse/)
  assert.match(html, /mod1-2/)
  assert.match(html, /eq:t_2/)
  assert.throws(() => renderFormula(tex`\ref{a\input{fake}}`))
})

test('别名表题、脚注、字号组中只取说明，不读取配色、图像路径和框内的提示词', () => {
  const s = tex`\newcommand{\tabcaption}{\def\@captype{table}\caption}
  \begin{document}
  \tabcaption{An explicit table caption.}
  \tablenotetext{a}{Measured on a single device.}
  \rowcolors{1} {white} {lightgray}
  \footnotesize{\begin{table}
    \rowcolors{2}{lightgray}{white}
    \begin{tabular}{lc} Names & Values \end{tabular}
    \caption{Performance of the model.}
    \end{table}}
  \framebox{\begin{minipage}{.9\textwidth}\ttfamily
     You are a robotics assistant. Return the function name.
     \end{minipage}}
  \end{document}`
  const rows = scanLatex(s).segments
  assert.equal(rows.length, 3)
  assert.ok(rows.every(r => r.kind === 'caption'))
  assert.match(rows[2].payload, /Performance/)
  assert.doesNotMatch(rows.map(r => r.payload).join(' '), /lightgray|white|robotics|Names/)
})

test('显式字体别名中的图题可译，已缓存的单个标记与本地校对结果可继续复用', () => {
  const decl = tex`\newcommand{\task}[1]{\textit{#1}}
  \newcommand{\BF}[1]{\textbf{#1}}
  \newcommand{\opaque}[1]{\textbf{#1}\label{#1}}`
  const src = tex`\caption{\BF{An overview of the method.}}
  \caption{The \task{red ball} task.}
  \caption{Comparison \opaque{keep-hidden}.}`
  const a = scanLatex(src).segments
  const b = scanLatex(decl + '\n' + src).segments
  assert.equal(b.length, 3)
  assert.match(b[0].payload, /An overview/)
  assert.match(b[1].payload, /red ball/)
  assert.doesNotMatch(b[2].payload, /keep-hidden/)
  const old = { ...a[0], file: 'body.tex', id: 1, origLatex: src.slice(a[0].start, a[0].end), attempts: 1,
    status: 'done' as const, reviewed: true, zhPayload: a[0].payload.replace('The ', '这个').replace(' task.', '任务。') }
  assert.ok(restorePayload(old.zhPayload, old.tokens, old.origLatex).ok)
  const scanned = prepareSegments(new Map([['root.tex', decl], ['body.tex', src]]), [old], { id: 'test' }, 'root.tex')
  const reused = scanned.get('body.tex')!.find(t => t.start === old.start)!
  assert.equal(reused.zhPayload, old.zhPayload)
  assert.ok(reused.reviewed)
  assert.match(reused.zhLatex!, /\\task\{red ball\}/)
})

test('图表移到次页时，外侧的负间距不能留下来拉高脚注', () => {
  const block = tex`\vspace{-1em} % above
\begin{table}[h]
\vspace{-2mm}
\caption{Long table}
\end{table}
  \vspace*{-.75em}`
  const sample = tex`Text\footnote{note}.

${block}

More text.`
  const fixed = layoutSource(sample)
  assert.equal(fixed, sample.replace(tex`\vspace{-1em}`, tex`\relax`).replace(tex`\vspace*{-.75em}`, tex`\relax`))
  assert.equal(layoutSource(fixed), fixed)
  assert.equal(fixed.split('\n').length, sample.split('\n').length)
  const protectedText = tex`\newcommand{\testfigure}{
${block}
}
\iffalse
${block}
\fi
\begin{verbatim}
${block}
\end{verbatim}
${block.replace('[h]', '[H]')}
${block.replace('{-1em}', '{1em}').replace('{-.75em}', '{0pt}')}`
  assert.equal(layoutSource(protectedText), protectedText)
})

test('ACM 末页栏高只在实际需要且不超版心时补足末行深度', () => {
  const source = tex`\documentclass[sigconf]{acmart}
\begin{document}Text\end{document}`
  const acm = injectChinese(source).tex
  assert.ok(acm.includes(tex`\AddToHook{begindocument/end}`))
  assert.ok(acm.includes(tex`\@ifpackageloaded{balance}`))
  assert.ok(acm.includes(tex`\ifdim\ht\az@balanceprobe<\@colht`))
  assert.ok(!injectChinese(source.replace('acmart', 'article')).tex.includes('az@balanceprobe'))
  assert.ok(!injectChinese(source.replace('Text', tex`\def\@BAlancecol{}`)).tex.includes('az@balanceprobe'))
})
