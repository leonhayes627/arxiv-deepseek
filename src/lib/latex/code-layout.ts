import { plainVerbatim } from './lex'

/** Render minted without executing Python or requiring a Pygments cache.
 * Only forward presentation keys, never escapes from code back to TeX. */
export const codeLayout = String.raw`\ifdefined\ArxivZhCodeKeys\else
\RequirePackage{fvextra}
\RequirePackage{newfloat}
\ifdefined\listing\else
  \DeclareFloatingEnvironment[fileext=lol,name=代码清单,placement=tbp]{listing}
\fi
\ExplSyntaxOn
\keys_define:nn { arxivzh/code }
  {
    fontsize .code:n = { \fvset{fontsize={#1}} },
    firstline .code:n = { \fvset{firstline={#1}} },
    lastline .code:n = { \fvset{lastline={#1}} },
    firstnumber .code:n = { \fvset{firstnumber={#1}} },
    tabsize .code:n = { \fvset{tabsize={#1}} },
    gobble .code:n = { \fvset{gobble={#1}} },
    numbersep .code:n = { \fvset{numbersep={#1}} },
    linenos .code:n = { \str_if_eq:nnTF {#1}{false} { \fvset{numbers=none} } { \fvset{numbers=left,xleftmargin=2em} } },
    linenos .default:n = true,
    unknown .code:n = {}
  }
\cs_new_protected:Npn \ArxivZhCodeKeys #1 { \keys_set:nn { arxivzh/code } {#1} }
\ExplSyntaxOff
\providecommand{\inputminted}[3][]{\begingroup\ArxivZhCodeKeys{#1}\VerbatimInput[breaklines,breakanywhere]{#3}\endgroup}
\newenvironment{minted}[2][]{\VerbatimEnvironment\ArxivZhCodeKeys{#1}\begin{Verbatim}[breaklines,breakanywhere]}{\end{Verbatim}}
\ProvideDocumentCommand{\mintinline}{O{} m v}{\texttt{#3}}
\ProvideDocumentCommand{\mint}{O{} m v}{\par\noindent\texttt{#3}\par}
\ProvideDocumentCommand{\setminted}{O{} m}{\ArxivZhCodeKeys{#2}}
\ProvideDocumentCommand{\setmintedinline}{O{} m}{}
\ProvideDocumentCommand{\usemintedstyle}{O{} m}{}
\fi`

/** Some appendices consist of hundreds of verbatim dataset names. Fit
 * minor overruns against the actual monospaced font at the local width.
 * Do not rewrap, edit or truncate identifiers. Respect preformatted code. */
export function fitIdentifierLists(source: string) {
  const out: string[] = []
  let offset = 0
  for (const { start, end } of plainVerbatim(source)) {
    const block = source.slice(start, end)
    if (!/^(?:[ \t]*\n|$)/.test(source.slice(end, end + 80)) ||
        !/(?:^|\n)[ \t]*$/.test(source.slice(Math.max(0, start - 80), start))) continue
    const lines = block.split('\n').slice(1, -1)
    if (lines.length < 3 || lines.some(s => !/^[ \t]*[\w.-]+\/[\w./-]+(?:, +[\w.-]+\/[\w./-]+)*,? *$/.test(s) || s.includes('\t'))) continue
    const longest = lines.reduce((max, line) => Math.max(max, line.trimEnd().length), 0)
    if (longest < 64 || longest > 220) continue
    // \dimexpr evaluates the product and division as one ratio. Keep at
    // least 90% of the original body size; report larger overflows.
    const measure = String.raw`\begingroup\normalfont\ttfamily\setbox0=\hbox{0}\dimen0=${longest}\wd0\relax\ifdim\dimen0>\linewidth\dimen2=\csname f@size\endcsname pt\relax\dimen4=\dimexpr\dimen2*\number\dimexpr\linewidth-1pt\relax/\number\dimen0\relax\ifdim\dimen4<.9\dimen2\dimen4=.9\dimen2\fi\edef\ArxivListSize{\the\dimen4}\fontsize{\ArxivListSize}{\baselineskip}\selectfont\typeout{arxiv-zh-fit: list line \the\inputlineno}\fi`
    out.push(source.slice(offset, start), measure, block)
    const newline = source.indexOf('\n', end)
    if (newline >= 0) {
      out.push(source.slice(end, newline + 1), '\\endgroup{}')
      offset = newline + 1
    } else {
      out.push('\n\\endgroup{}')
      offset = end
    }
  }
  return out.length ? out.join('') + source.slice(offset) : source
}
