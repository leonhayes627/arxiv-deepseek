import assert from 'node:assert/strict'
import test from 'node:test'
import katex from 'katex'
import { mathNotation } from '../src/lib/latex/reader-math'
import { mathBoundary, splitMath } from '../src/lib/latex/math-delimiters'
import { toReadable } from '../src/lib/latex/restore'
import { scanLatex } from '../src/lib/latex/scan'
import { equationNumbers, mathReferences, readerDisplays } from '../src/lib/reader'
import { readReferences } from '../src/lib/latex/references'

function render(math: string) {
  const pieces = splitMath(math)
  assert.equal(pieces.length, 1, math)
  assert.equal(pieces[0].type, 'math', math)
  return katex.renderToString(pieces[0].value, {
    displayMode: pieces[0].display, strict: 'ignore', throwOnError: true, trust: false, maxSize: 40, output: 'html',
  })
}

test('天文期刊的角度、角秒和时分秒保留正负号及小数精度，其他定义不套用天文单位', () => {
  const convert = mathNotation([String.raw`\DeclareRobustCommand\timeform[1]{\@timeform\timeform{#1}}`])
  const samples = [
    ["0.76''", '0.76^{\\prime\\prime}'],
    ['17h37m08.88s', '17^{\\mathrm{h}}37^{\\mathrm{m}}08.88^{\\mathrm{s}}'],
    ["+72D27'20.86''", '+72^{\\circ}27^{\\prime}20.86^{\\prime\\prime}'],
    ['-06D', '-06^{\\circ}'],
  ]
  for (const [raw, value] of samples) {
    const out = convert('\\timeform{' + raw + '}')
    assert.equal(out, '{' + value + '}')
    assert.doesNotThrow(() => katex.renderToString(out))
  }
  for (const raw of ['-5D3h', "1''1D", 'n5', '\\input{x}', '22s4m', "22'''"]) {
    const command = '\\timeform{' + raw + '}'
    assert.equal(convert(command), command)
  }
  const input = '\\timeform{8h}'
  assert.equal(mathNotation([])(input), input)
  assert.equal(mathNotation(['\\newcommand{\\timeform}[1]{\\mathbf{#1}}'])(input), '{\\mathbf{8h}}')
})

test('数学表达式的文字上下标可渲染，未识别的复杂内容仍保持原样', () => {
  const convert = mathNotation([])
  for (const [src, result] of [
    ['n\\textsuperscript{th}', 'n{}^{\\text{th}}'],
    ['C\\textsubscript{12}', 'C{}_{\\text{12}}'],
  ]) {
    const out = convert(src)
    assert.equal(out, result)
    assert.doesNotThrow(() => katex.renderToString(out))
  }
  const unsafe = 'n\\textsuperscript{\\input{a}}'
  assert.equal(convert(unsafe), unsafe)
})

test('旧物理模板的粗体向量和可断行乘号在阅读器中保留数学含义', () => {
  const expand = mathNotation([String.raw`\newcommand{\vectorbox}[1]{\mbox{\boldmath$#1$\unboldmath}}`])
  const raw = expand(String.raw`$A \* \vectorbox{\sigma}_{n} + \star$`)
  assert.match(raw, /\\boldsymbol\{\\sigma\}/)
  assert.ok(!raw.includes('\\*'))
  assert.ok(raw.includes('\\star'))
  render(raw)
  assert.equal(expand(String.raw`x\\* y`), String.raw`x\\* y`)
})

test('矩阵关系符、旧版重音和多层 array 空白列命令保留公式运算与对齐', () => {
  const expand = mathNotation([String.raw`\newcommand{\psdA}{\succcurlyeq}\newcommand{\psdB}{\preccurlyeq}`])
  const raw = expand(String.raw`$\begin{array}{@{}c@{}r@{}c@{}}
    \Tilde{\textbf{A}} & \psdA & B \\
    C & \psdB & \begin{array}{@{}c}1\\2\end{array}\end{array}$`)
  assert.match(raw, /\\tilde\s*\{/)
  assert.match(raw, /\\succcurlyeq/)
  assert.match(raw, /\\preccurlyeq/)
  assert.ok(!raw.includes('@{}'))
  render(raw)
  for (const name of ['Hat', 'Check', 'Tilde', 'Acute', 'Grave', 'Dot', 'Ddot', 'Breve', 'Bar', 'Vec']) {
    render(expand('$\\' + name + '{a}$'))
  }
  const label = String.raw`\begin{array}{c@{+}c}a & b\end{array}`
  assert.equal(expand(label), label)
})

test('单格表中重复的数字层尺寸只接受短数字实参，任意命令不能借此展开', () => {
  const expand = mathNotation([String.raw`\newcommand{\layers}[2]{\tiny \begin{tabular}{c} \(\left[\begin{array}{c}
    \text{1$\times$1, #2}\\[-.1em] \text{3$\times$3, #2}\\ \text{1$\times$1, #1}\end{array}\right]\)\end{tabular}}`])
  const layers = expand(String.raw`$\layers{128}{32}$`)
  assert.ok(layers.includes('\\begin{array}'))
  assert.equal(layers.match(/32/g)?.length, 2)
  assert.equal(layers.match(/128/g)?.length, 1)
  render(layers)
  for (const item of [String.raw`\alpha`, '1e2', '900000001', '2'.repeat(1000)]) {
    const raw = '\\layers{' + item + '}{16}'
    assert.equal(expand(raw), raw)
  }
})

test('只反转义正文，公式内的集合括号、百分号、井号及对齐符号保留原样', () => {
  const raw = String.raw`$\left\{i \mid \text{A\&B \#2} = 40\% \right\}$`
  for (const lang of ['en', 'zh'] as const) {
    const value = toReadable('A\\&B  ⟦0⟧  20\\%', [{ kind: 'math', raw, display: '' }], lang)
    assert.equal(value, 'A&B ' + raw + ' 20%')
    assert.equal(splitMath(value)[1].value, raw.slice(1, -1))
  }
  assert.ok(render(raw).includes('katex'))
})

test('带嵌套美元符号的公式作为单个标记，行内、行间和导出使用相同边界', () => {
  const source = String.raw`$\left\{\begin{array}{ll} 1 & \mbox{if $u \le x$} \\ 0 & \mbox{else} \end{array}\right.$`
  const row = scanLatex('The rule is ' + source + ' for every input.').segments[0]
  assert.equal(row.tokens.length, 1)
  assert.equal(row.tokens[0].raw, source)
  assert.equal(mathBoundary(source, 0).end, source.length)
  render(mathNotation([])(source))
  const price = splitMath(String.raw`The price is \$2, and $x = 3$ is fixed.`)
  assert.equal(price[0].value, 'The price is $2, and ')
  assert.equal(price[1].value, 'x = 3')
  assert.equal(mathBoundary('$oops\n\nNext $a$', 0).close, -1)
  assert.equal(splitMath(String.raw`\(a % \) ignored
 + b\) and \[ c
${' '.repeat(5)}
 + d \]`).filter(p => p.type === 'math').length, 2)
})

test('无参数、单参、双参和重命名的数学简写可读取，保留下标和希腊字母', () => {
  const expand = mathNotation([String.raw`
    \newcommand\nc{\newcommand}
    \nc{\Xmat}[0]{{{\bf X}}}
    \nc{\ol}{\overline}
    \newcommand{\ve}[1]{\mathbf{#1}}
    \newcommand{\thetav}{\boldsymbol{\theta}}
    \def\Tens#1{\ensuremath{\mathsf{#1}}}
    \newcommand{\dist}[2]{D_{\rm x}\!\left(#1 \| #2\right)}
    \DeclareMathOperator{\obs}{obs}
    \DeclarePairedDelimiter\magnitude{\lvert}{\rvert}
  `])
  const raw = String.raw`$\dist{\ve{x}}{\Tens y}+\ol{\Xmat}_i+\magnitude*{\thetav}+\obs(z)$`
  const result = expand(raw)
  assert.doesNotMatch(result, /\\(?:Xmat|ol|ve|thetav|Tens|dist|magnitude|obs)\b/)
  for (const part of ['\\mathbf{x}', '\\mathsf{y}', '\\overline', '\\bf X', '\\boldsymbol{\\theta}', '\\lvert', '\\rvert', '\\operatorname{obs}']) {
    assert.ok(result.includes(part), part)
  }
  render(result)
})

test('阅读器和文本导出使用实际辅助文件及明确指定的公式号，未知或冲突编号不猜测', () => {
  const aux = String.raw`\newlabel{eq:a}{{2a}{5}}
\newlabel{eq:b}{{2b}{5}}
\newlabel{dup}{{8}{2}}
\newlabel{dup}{{9}{9}}
\newlabel{styled}{{\textbf{X}}{3}}`
  const tex = String.raw`
    \begin{align}
    x &= y \label{eq:a}\\
    u &= v \label{eq:b} % \label{ignored}
    \end{align}
    \begin{equation}p=q\tag{A.3}\label{custom}\end{equation}
    \begin{equation}x+y=7\tag*{*}\end{equation}
    \begin{equation}x=y\label{missing}\end{equation}`
  const rows = readerDisplays(new Map([['article.tex', tex]]), [])
  const { numberOf } = readReferences(aux)
  assert.deepEqual(rows.map(row => equationNumbers(row, numberOf)), ['(2a)  (2b)', '(A.3)', '*', undefined])
  assert.equal(numberOf('dup'), undefined)
  assert.equal(numberOf('styled'), undefined)
  for (const row of rows) render(row.tokens[0].raw)
  const raw = String.raw`$x=\eqref{eq:a} + \ref{eq:b}$`
  assert.equal(mathReferences(raw, numberOf), String.raw`$x=\text{(2a)} + \text{2b}$`)
  assert.equal(mathReferences('\\eqref{no}', numberOf), '\\eqref{no}')
  render(mathReferences(raw, numberOf))
})

test('仅还原按正比例缩放的单一数学符号，不改变镜像、隐藏或包含其他内容的定义', () => {
  const expand = mathNotation([String.raw`
    \newcommand{\smallnabla}{\scalebox{0.75}{$\nabla$}}
    \newcommand{\reverse}{\scalebox{-1}{$\nabla$}}
    \newcommand{\hidden}{\scalebox{0}{$\nabla$}}
    \newcommand{\mixed}{\scalebox{.75}{$\nabla$ value}}
  `])
  const raw = String.raw`$\smallnabla x$`
  assert.equal(expand(raw), '$' + '{\\nabla} x$')
  render(expand(raw))
  for (const name of ['reverse', 'hidden', 'mixed']) assert.equal(expand('\\' + name), '\\' + name)
})

test('循环、丢参、复制参数、不可执行命令和注释中的定义都不展开', () => {
  const expand = mathNotation([String.raw`
    \def\first{\second}
    \def\second{\first}
    \def\self{\self}
    \newcommand{\skiparg}[1]{x}
    \newcommand{\dup}[1]{#1#1}
    \newcommand{\unknownout}{\input{unrelated}}
    \newcommand{\withlink}[1]{\href{https://example.org}{#1}}
    % \newcommand{\sample}{x}
    \begin{verbatim}
    \def\ignored{y}
    \end{verbatim}
  `])
  const source = String.raw`$\first+\self+\skiparg{x}+\dup{x}+\unknownout+\withlink{z}+\sample+\ignored$`
  assert.equal(expand(source), source)
  const depth = mathNotation([String.raw`\def\a{\b\b}\def\b{\c\c}\def\c{\d\d}\def\d{\e\e}\def\e{\f\f}\def\f{\g\g}\def\g{M}`])
  assert.ok(depth('\\a'.repeat(600)).length <= 1200 + 32768)
})

test('跨行推导、矩阵列简写和公式尾部注释不会吞掉后续公式', () => {
  const tex = String.raw`\begin{equation}
  \arraycolsep=1.0pt\def\arraystretch{1.5}
  \begin{array}{*{2}{c}}
  a & b \\

  c & d
  \end{array}\vspace{-0.4em} % do not render
  \end{equation}
  \begin{equation}x + y,\ \ \end{equation}
  \begin{equation}\pmb{$\Delta$} + 2 \quad % comment
  \end{equation}`
  const displays = readerDisplays(new Map([['a.tex', tex]]), [])
  assert.equal(displays.length, 3)
  const expand = mathNotation([])
  for (const row of displays) {
    const math = expand(row.tokens[0].raw)
    assert.doesNotMatch(math, /vspace|arraystretch|arraycolsep|comment|do not render/)
    render(math)
  }
})

test('纯公式算法步骤可阅读，正文内的同一公式、普通表格和注释不重复插入', () => {
  const tex = String.raw`\begin{algorithmic}
  \STATE $z \leftarrow x + y$
  \end{algorithmic}

  The rule is $x = y$ for the pair.

  \begin{tabular}{c}$x=1$\end{tabular}
  % $x=2$`
  const source = new Map([['a.tex', tex]])
  const segments = scanLatex(tex).segments.map((r, id) => ({ ...r, id, file: 'a.tex', status: 'done' as const, attempts: 0 }))
  const displays = readerDisplays(source, segments)
  assert.equal(displays.length, 1)
  assert.match(displays[0].tokens[0].raw, /\\leftarrow/)
  render(displays[0].tokens[0].raw)
})

test('天文单位简写只在相应文档类中生效，局部定义优先', () => {
  const source = String.raw`$3\arcsec,\quad M\ga 2$`
  assert.equal(mathNotation(['\\documentclass{article}'])(source), source)
  const result = mathNotation(['\\documentclass[letters]{aastex631}'])(source)
  assert.match(result, /\\prime\\prime/)
  assert.match(result, /\\gtrsim/)
  render(result)
  assert.equal(mathNotation(['\\documentclass{aa}\\def\\ga{q}'])('\\ga'), '{q}')
})

test('阅读器兼容矩阵省略号、指示函数和文内分式，保留原作者自己的定义', () => {
  const expand = mathNotation([])
  const source = String.raw`\[\begin{bmatrix}a&\hdots&b\end{bmatrix} \vmathbb{1}_{i}=\nicefrac{x+1}{2} \quad \textsc{mask}\]`
  const formula = expand(source)
  for (const part of ['\\cdots', '\\mathbb{1}_{i}', '\\tfrac{x+1}{2}', '\\text{mask}']) assert.ok(formula.includes(part))
  assert.equal(expand('\\vmathbb{v}'), '\\vmathbb{v}')
  assert.equal(mathNotation(['\\newcommand{\\vmathbb}[1]{\\mathbf{#1}}'])('\\vmathbb{1}'), '{\\mathbf{1}}')
  render(formula)
})

test('多参数成对定界符保留参数与分隔线，拒绝丢失、复制参数和未知定义', () => {
  const expand = mathNotation([String.raw`
    \DeclarePairedDelimiterX{\divergence}[2]{(}{)}{%
      #1\;\delimsize\|\;#2%
    }
    \DeclarePairedDelimiterX{\dupe}[1]{(}{)}{#1\mid #1}
    \DeclarePairedDelimiterX{\unsafe}[2]{(}{)}{#1\input{#2}}
  `])
  for (const size of ['', '*', '[\\Big]']) {
    const value = expand('$D\\divergence' + size + '{P_{x}}{Q}$')
    assert.ok(value.includes('P_{x}') && value.includes('Q') && value.includes('\\middle\\|'))
    render(value)
  }
  for (const raw of [String.raw`\dupe{x}`, String.raw`\unsafe{x}{y}`, String.raw`\divergence{x}`]) {
    assert.equal(expand(raw), raw)
  }
})
