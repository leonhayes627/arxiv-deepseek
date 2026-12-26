import test from 'node:test'
import assert from 'node:assert/strict'
import { collectMacroSpecs, scanLatex } from '../src/lib/latex/scan'
import { explicitDisplays } from '../src/lib/latex/math-alias'
import { prepareSegments } from '../src/lib/latex/segments'
import { readerDisplays } from '../src/lib/reader'
import { restorePayload, toReadable } from '../src/lib/latex/restore'
import { interruptedPass, refreshReferences } from '../src/lib/latex/compile'

const raw = String.raw
const header = raw`\documentclass{article}
\newcommand{\EE}{\begin{equation}}
\newcommand{\Ee}{\end{equation}}
\newcommand{\f}[1]{\mbox{$ #1 $}}
\begin{document}\input{body}\end{document}`
const macros = collectMacroSpecs([header])

test('文件外声明的显示公式别名保护完整正文、标签与环境内批注', () => {
  const paper = raw`The first explanation.
\EE
\delta\mathcal P_{\rm ext}=D_{\rm int} % \Ee
\label{energy}
\Ee
The assumption is essential.`
  const files = new Map([['main.tex', header], ['body.tex', paper]])
  const rows = prepareSegments(files, [], { id: 'test' }, 'main.tex').get('body.tex')!
  assert.deepEqual(rows.map(row => row.payload), ['The first explanation.', 'The assumption is essential.'])
  const [equation] = readerDisplays(files, rows)
  assert.deepEqual(equation.equationLabels, ['energy'])
  assert.equal(equation.tokens[0].raw, raw`\[\delta\mathcal P_{\rm ext}=D_{\rm int}\]`)
  assert.equal(explicitDisplays(header, macros), header)
  const built = paper.replace('\\EE', '\\begin{equation}').replace('\n\\Ee', '\n\\end{equation}')
  assert.equal(explicitDisplays(paper, macros), built)
  assert.equal(explicitDisplays(built, macros), built)
})

test('纯别名子文件、直接结束命令和星号环境保留换行及所有公式', () => {
  const definitions = raw`\def\BA{\begin{align*}}
\newcommand*\EA[0]{\end{align*}}
\newcommand{\op}{\[}\def\cl{\]}`
  const aliases = collectMacroSpecs([definitions])
  const clean = raw`\BA x &= y \\ u &= v \EA
\op a+b=c \cl`
  const mixed = raw`\begin{align*} a&=b \EA
\BA c&=d \end{align*}`
  const files = new Map([['main.tex', definitions], ['a.tex', clean], ['b.tex', mixed]])
  const displays = readerDisplays(files, [])
  assert.equal(displays.length, 4)
  assert.equal(displays[0].tokens[0].raw, raw`\[\begin{aligned}x &= y \\ u &= v\end{aligned}\]`)
  assert.equal(displays[1].tokens[0].raw, raw`\[a+b=c\]`)
  assert.equal(explicitDisplays(mixed, aliases), mixed.replace('\\BA', '\\begin{align*}').replace('\\EA', '\\end{align*}'))
  assert.equal(explicitDisplays(clean, aliases), raw`\begin{align*} x &= y \\ u &= v \end{align*}
\[ a+b=c \]`)
})

test('注释、代码、未配对定义和重定义不吞掉后续正文', () => {
  for (const text of [raw`\EE unfinished text. % \Ee
This must remain.`, raw`\EE Invalid.
\section{After}
This must remain. \Ee`, raw`\verb|\EE| This must remain. \Ee`]) {
    assert.equal(explicitDisplays(text, macros), text)
    assert.ok(scanLatex(text, false, undefined, macros).segments.some(r => r.payload.includes('must remain.')))
  }
  const line = raw`\EE This must remain. \Ee`
  for (const mutation of [raw`\renewcommand{\EE}{\relax}`, raw`\def\EE#1{X}`, raw`\let\EE\abc`]) {
    const conflict = collectMacroSpecs([header, mutation])
    assert.equal(explicitDisplays(line, conflict), line)
    assert.ok(scanLatex(line, false, undefined, conflict).segments.some(row => row.payload.includes('must remain.')))
  }
})

test('行内公式简写在译文中保持原始调用，在阅读器中带数学分隔符且不重复', () => {
  const sentence = raw`\f{\{x_j\}} is derived from \f{y=\frac{a}{b}}.`
  const result = scanLatex(sentence, false, undefined, macros).segments[0]
  assert.equal(result.payload, '⟦0⟧ is derived from ⟦1⟧.')
  assert.equal(toReadable(result.payload, result.tokens, 'en'), raw`\(\{x_j\}\) is derived from \(y=\frac{a}{b}\).`)
  assert.equal(restorePayload('⟦0⟧来自⟦1⟧。', result.tokens).latex, raw`\f{\{x_j\}}来自\f{y=\frac{a}{b}}。`)
  const sources = new Map([['main.tex', header], ['body.tex', sentence]])
  const rows = prepareSegments(sources, [], { id: 'test' }, 'main.tex')
  assert.equal(readerDisplays(sources, [...rows.values()].flat()).length, 0)
})

test('测宽失败后仅在需要重建交叉引用时追加一次编译', () => {
  for (const warning of ['LaTeX Warning: There were undefined references.',
    'Package natbib Warning: There were undefined citations.', 'LaTeX Warning: Reference \`figure2\' on page 3 undefined.']) {
    assert.ok(refreshReferences(warning, true, false))
    assert.equal(refreshReferences(warning, false, false), false)
  }
  assert.equal(refreshReferences('LaTeX Warning: Label(s) may have changed.', false, true), true)
  assert.equal(refreshReferences('LaTeX Warning: There were multiply-defined labels.', true, false), false)
})

test('排版引擎突然中断且没有 TeX 错误时保留测宽结果，超时和真实错误不延长等待', () => {
  const log = 'AZP:50:39158276:55380990:6996226:9274879\nAZM:25165824:36831232:25165824:655360\n[51'
  const exit = { code: 1, timedOut: false, stdout: '' }
  assert.equal(interruptedPass(exit, log), true)
  for (const suffix of ['! Missing $ inserted.', './main.tex:45: Missing } inserted.', 'Emergency stop.',
    'Here is how much of TeX’s memory you used:', 'Output written on main.pdf.']) {
    assert.equal(interruptedPass(exit, log + '\n' + suffix), false)
  }
  for (const other of [{ code: 0 }, { code: -1 }, { timedOut: true }, { stdout: 'No space left on device' }]) {
    assert.equal(interruptedPass({ ...exit, ...other }, log), false)
  }
  assert.equal(interruptedPass(exit, 'failed without proof of progress'), false)
})
