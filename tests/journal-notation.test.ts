import test from 'node:test'
import assert from 'node:assert/strict'
import { injectChinese, localizeStyle, sanitizePreamble } from '../src/lib/latex/preamble'
import { decodeTex } from '../src/lib/latex/source'
import { mathNotation } from '../src/lib/latex/reader-math'
import { renderFormula } from '../src/lib/latex/render-math'
import { collectMacroSpecs, scanLatex } from '../src/lib/latex/scan'

const tex = String.raw
test('按声明还原向量、直立希腊字母、左右括号与行分隔宏', () => {
  const expand = mathNotation([tex`\usepackage{amsmath,upgreek}
    \newcommand{\tensorA}{\mbox{\boldmath $\sigma$}}
    \newcommand{\tensorB}{\mbox{\boldmath $\varepsilon $}}
    \newcommand{\brow}{\\}
    \newcommand{\opn}{\left(}
    \newcommand{\cls}{\right)}`])
  const actual = expand(tex`\begin{split}
  &\opn\tensorA-\tensorB\cls\brow
  &= 1\,\upmu
  \end{split}`)
  assert.ok(actual.includes(tex`\boldsymbol{\sigma}`) && actual.includes(tex`\boldsymbol{\varepsilon}`))
  assert.ok(actual.includes(tex`\mathrm{\mu}`))
  assert.ok(!actual.includes(tex`{\left(}`) && !actual.includes(tex`{\\}`))
  assert.doesNotThrow(() => renderFormula(actual, true))
  assert.equal(mathNotation([])(tex`\upmu`), tex`\upmu`)
  assert.equal(mathNotation([tex`\newcommand{\bad}{\mbox{\boldmath $\input{a}$}}`])(tex`\bad`), tex`\bad`)
})

test('外部定义的修订颜色不再遮住标题和副标题，不翻译宏内的资源名', () => {
  const macros = collectMacroSpecs([tex`\newcommand\edited[1]{\textcolor{black}{#1}}
    \newcommand\ink{\textcolor{blue}}
    \newcommand{\focus}[1]{{\color{red}{#1}}}
    \newcommand\image[1]{\textcolor{black}{\includegraphics{#1}}}`])
  const body = tex`\title [Short] {\edited{A new finding}% Private draft note
    }
    \subtitle{\ink{An extensive investigation}}
    \focus{The same result applies to the other samples.}
    \image{private path to a drawing}`
  const result = scanLatex(body, false, undefined, macros)
  assert.equal(result.title, 'A new finding')
  assert.deepEqual(result.segments.map(s => [s.kind, s.payload]), [
    ['title', '⟦0⟧A new finding⟦1⟧'],
    ['heading', '⟦0⟧An extensive investigation⟦1⟧'],
    ['para', '⟦0⟧The same result applies to the other samples.⟦1⟧ ⟦2⟧'],
  ])
  assert.equal(result.segments.at(-1)?.tokens[2].raw, tex`\image{private path to a drawing}`)
})

test('关键词正文可以翻译，PACS 和 MSC 分类编号整行保留', () => {
  const paper = tex`\begin{keyword}
    Collective particle transport in narrow tubes

    \MSC[2010] 82C20, 82C80\\
 PACs: 05.10Ln, 05.90.+m, 63.90+t
    \end{keyword}
    MSC 2020: 35Q30; 76D05.
    This paragraph discusses the PACS index.`
  assert.deepEqual(scanLatex(paper).segments.map(s => s.payload), [
    'Collective particle transport in narrow tubes', 'This paragraph discusses the PACS index.',
  ])
  assert.ok(scanLatex('PACS: a descriptive paragraph about the classification.').segments.length > 0)
})

test('旧版 subfig 选项使用明确的字体键，不改其它宏包和作者已有字体配置', () => {
  const paper = tex`\documentclass{article}
\usepackage[caption=false,footnotesize]{subfig}
\usepackage[footnotesize]{example}
\usepackage[font=small,footnotesize]{subfig}
\begin{document}
\end{document}`
  const result = sanitizePreamble(paper)
  assert.equal(result.tex, paper.replace('false,footnotesize', 'false,font=footnotesize'))
  assert.equal(sanitizePreamble(result.tex).tex, result.tex)
})

test('旧版 elsarticle 的硬编码标签可本地化，保留注释和普通英文', () => {
  const style = tex`\ProvidesClass{elsarticle}
\noindent\unskip\textbf{Abstract}
\noindent\textit{Keywords: }
% \noindent\unskip\textbf{Abstract}
\textbf{Abstract} methods`
  const translated = style.replace('Abstract', '摘要').replace('Keywords:', '关键词：')
  assert.equal(localizeStyle(style), translated)
  assert.equal(localizeStyle(translated), translated)
  const old = tex`\def\RCSfile{elsarticle}%
\def\@shortjid{elsarticle}
\ProvidesClass{\@shortjid}`
  assert.equal(localizeStyle(style.replace(tex`\ProvidesClass{elsarticle}`, old)),
    translated.replace(tex`\ProvidesClass{elsarticle}`, old))
  const other = style.replace('elsarticle', 'other')
  assert.equal(localizeStyle(other), other)
})

test('只恢复被重复编码为 C1 控制符的英文引号和破折号', () => {
  const pair = '“strong”–‘weak’'
  const artifact = Buffer.from(pair).toString('latin1')
  const preserved = '\ufeff保留â、ã和汉字，x\u0080\u009d / \u00e2\u0080\u00a0'
  assert.equal(decodeTex(Buffer.from(preserved + artifact)), preserved + pair)
  assert.equal(decodeTex(Buffer.from(preserved + pair)), preserved + pair)
})

test('双面页眉只从可用间距借高度，保持正文起点和行数', () => {
  const style = tex`\setlength{\headheight}{4pt}
\setlength{\headsep}{16pt}
\def\@oddhead{Title}
\def\@evenhead{Author}`
  for (const input of [style, style.replaceAll('\n', '\r\n')]) {
    const expected = input.replace('4pt', '8pt').replace('16pt', '12pt')
    assert.equal(localizeStyle(input), expected)
    assert.equal(localizeStyle(expected), expected)
  }
  for (const unchanged of [style.replace('4pt', '0pt'), style.replace('16pt', '9pt'), style.replace('evenhead', 'footer'),
    style.replace('\\setlength', '%\\setlength'), '\\iffalse\n' + style + '\n\\fi', style + '\n\\setlength{\\headsep}{0pt}']) {
    assert.equal(localizeStyle(unchanged), unchanged)
  }
})

test('仅在 REVTeX 和 AASTeX 模板与新 array 共存时延迟展开段落列的闭合', () => {
  const paper = (cls: string) => injectChinese('\\documentclass{' + cls + '}\n\\usepackage{tabularx}\n\\begin{document}Test\\end{document}').tex
  const patch = tex`\ifdefined\insert@pcolumn\ifdefined\@mkpream@relax\g@addto@macro\@mkpream@relax{\let\@endpbox\relax}\fi\fi`
  for (const name of ['aastex631', 'revtex4-2', 'revtex4-1']) assert.ok(paper(name).includes(patch))
  for (const name of ['article', 'aa', 'IEEEtran']) assert.ok(!paper(name).includes(patch))
})

test('题名内元素首字母、强制小写和电离级别应一并保护，旧版缓存可复用', async () => {
  const { prepareSegments } = await import('../src/lib/latex/segments')
  const { fillLayoutSample } = await import('../src/lib/latex/sample')
  const source = tex`\title{Measurement of rates from C\lowercase{r}~XVII to Z\lowercase{n}~XXIII}`
  const docs = new Map([['main.tex', source]])
  const rows = prepareSegments(docs, [], { id: 'test' }, 'main.tex').get('main.tex')!
  const row = rows[0]
  assert.equal(row.payload, 'Measurement of rates from ⟦0⟧ to ⟦1⟧')
  assert.equal(row.enText, 'Measurement of rates from Cr XVII to Zn XXIII')
  fillLayoutSample(rows, 'long')
  assert.ok(row.zhLatex?.includes(tex`C\lowercase{r}~XVII`))
  assert.ok(row.zhLatex?.includes(tex`Z\lowercase{n}~XXIII`))
  const legacy = { ...row, payload: 'Measurement of rates from C⟦0⟧r⟦1⟧~XVII to Z⟦2⟧n⟦3⟧~XXIII',
    zhPayload: '从 C⟦0⟧r⟦1⟧~XVII 到 Z⟦2⟧n⟦3⟧~XXIII 的速率测量',
    tokens: Array.from([tex`\lowercase{`, '}', tex`\lowercase{`, '}'], raw => ({ raw, kind: 'cmd' as const, display: '' })) }
  const reused = prepareSegments(docs, [legacy], { id: 'test' }, 'main.tex').get('main.tex')![0]
  assert.equal(reused.zhPayload, legacy.zhPayload)
  assert.ok(reused.zhLatex?.includes(tex`C\lowercase{r}~XVII`))
})
