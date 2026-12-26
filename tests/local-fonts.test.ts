import assert from 'node:assert/strict'
import { test } from 'node:test'
import { localFonts } from '../src/lib/latex/local-fonts'
import { parseLog, missingDependency } from '../src/lib/latex/compile'
import { validateDocument } from '../src/lib/latex/validate'

const pair = (base: string, ext = 'ttf') =>
  ['Regular', 'Bold'].map(weight => base + 'Manrope-' + weight + '.' + ext)
const font = String.raw`\setsansfont{Manrope}`

test('fontspec can load an unambiguous local pair relative to the main TeX file', () => {
  const dir = 'book/hfstyle/manrope/'
  const rewrite = localFonts([...pair(dir), dir + 'Manrope-Italic.ttf'], 'book/main.tex')
  const expected = String.raw`\setsansfont[Path=hfstyle/manrope/,Extension=.ttf,UprightFont=*-Regular,BoldFont=*-Bold,ItalicFont=*-Italic]{Manrope}`
  assert.equal(rewrite(font), expected)
  assert.equal(rewrite(expected), expected)
  const root = localFonts(pair('', 'otf'), 'main.tex')
  assert.match(root(String.raw`\setmainfont{Manrope}`), /Path=\.\/,Extension=\.otf,/)
})

test('font repair leaves examples, existing font options and ambiguous paths alone', () => {
  const text = String.raw`% \setsansfont{Manrope}
\begin{verbatim}\setsansfont{Manrope}\end{verbatim}
\verb|\setsansfont{Manrope}|
\setsansfont[Path=custom/]{Manrope}
\setsansfont{Manrope} [Path=custom/]
\setsansfont{Manrope}% keep options
  [Scale=0.9]
\setsansfont{Another}
\\setsansfont{Manrope}`
  const rewrite = localFonts(pair('fonts/'), 'main.tex')
  assert.equal(rewrite(text), text)
  for (const files of [
    pair('book/fonts/').slice(0, 1), pair('other/fonts/'), pair('book/../book/'),
    pair('/book/fonts/'), pair('book/f&/'), pair('book/./'), pair('book/f\\'),
    [...pair('book/f/'), ...pair('book/f2/', 'otf')],
  ]) assert.equal(localFonts(files, 'book/main.tex')(font), font)
  assert.equal(localFonts(pair('book/'), '../book/main.tex')(font), font)
})

test('package diagnostics survive wrapped Windows file-line markers and secondary fatal stops', () => {
  const error = "Package babel Error: Unknown option 'latin'."
  for (const marker of ['4\n320', '43\r\n20', '\n4320', '4320']) {
    const errors = parseLog('C:/Program Files/TeX/tex/babel.sty:' + marker + ': ' + error + '\nmain.tex:9: Emergency stop.')
    assert.equal(errors[0].line, 4320)
    assert.equal(missingDependency(errors), 'babel-latin')
  }
  assert.equal(missingDependency(parseLog("! LaTeX Error: File 'epigraph.sty' not found.\n./main.tex:10: Emergency stop.")), 'epigraph.sty')
  assert.equal(missingDependency(parseLog("! LaTeX Error: File '../other.sty' not found.")), undefined)
  assert.equal(missingDependency(parseLog('main.tex:21: Undefined control sequence.\nmain.tex:23: Emergency stop.')), undefined)
  assert.equal(missingDependency(parseLog("main.tex:12: Package option Error: Unknown option 'latin'.")), undefined)
})

test('macro alternatives and code samples do not create phantom unclosed environments', () => {
  const original = String.raw`\newcommand{\squishlist}{\begin{list}{}{}}%
\newcommand*{\squishlisttwo}[1][x]{\begin{list}{#1}{}}%
\newcommand{\squishend}{\end{list}}
\def\start#1{\begin{center}#1}
\newenvironment{custom}{\begin{quote}}{\end{quote}}
\begin{document}
\verb|\begin{figure}%| \iffalse\begin{table}\fi
\begin{custom}\squishlist\item Body\squishend\end{custom}
\end{document}`
  assert.deepEqual(validateDocument(original), [])
  assert.deepEqual(validateDocument(original + '\r\n\\begin{figure}').map(x => [x.kind, x.line]), [['env', 10]])
  assert.equal(validateDocument(original + '\n\\newcommand{\\bad}{oops')[0]?.kind, 'brace')
  assert.equal(validateDocument(original + '\n\\begin{figure}\\end{table}')[0]?.kind, 'env')
})
