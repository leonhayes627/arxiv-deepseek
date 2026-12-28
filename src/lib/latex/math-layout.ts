/** Activate local AMS display fitting only after TeX has measured overflow.
 * The content, labels and numbering remain under amsmath's control. */
export const displayLayout = String.raw`\makeatletter
\@ifpackageloaded{amsmath}{\@ifpackageloaded{resizegather}{}{%
% Select math by environment, not by line number (subfiles share lines).
\newcount\az@eqserial
\def\az@eqbegin#1{%
  \let\az@inmath\@empty
  \global\advance\az@eqserial\@ne
  \typeout{AZEQ:\the\az@eqserial}%
  \ifcsname azm:\the\az@eqserial\endcsname
    #1%
  \fi}
\def\az@eqhooks#1#2{%
  \AddToHook{env/#1/begin}{\az@eqbegin{#2}}%
  \AddToHook{env/#1/after}{\typeout{AZEQEND}}}
\def\az@fitgather{%
  \let\gmeasure@\az@measuredgather
  \let\calc@shift@gather\az@fittedshift}
\def\az@fitalign{\let\measure@\az@measuredalign}
\def\az@fitequation{\az@fitgather\let\equation\gather\let\endequation\endgather}
% A displaymath or author-defined environment can hide the closing
% bracket in its end macro. Do not collect the source up to a literal
% \]. Box the measured row inside the native equation* instead, so the
% same start/end pair handles brackets, aliases and explicit tags.
\newbox\az@starbox
\def\az@fitstar{%
  \expandafter\let\expandafter\az@staropen\csname equation*\endcsname
  \expandafter\let\expandafter\az@starclose\csname endequation*\endcsname
  \expandafter\def\csname equation*\endcsname{\az@staropen
    \setbox\az@starbox\hbox\bgroup$\m@th\displaystyle}%
  \expandafter\def\csname endequation*\endcsname{$\egroup
    \az@fitbox\az@starbox\box\az@starbox\az@starclose}}
% An eqnarray has two pairs of arraycolsep around the relation. Start
% with its natural spacing. Only compact an actual overfull alignment.
\def\az@compactrelation{\ifdim\arraycolsep>1pt\arraycolsep=1pt\relax\typeout{arxiv-zh-fit: relation line \the\inputlineno}\fi}
\az@eqhooks{eqnarray}{\az@compactrelation}
\az@eqhooks{eqnarray*}{\az@compactrelation}
\az@eqhooks{equation}{\az@fitequation}
\az@eqhooks{equation*}{\az@fitstar}
\az@eqhooks{gather}{\az@fitgather}
\az@eqhooks{gather*}{\az@fitgather}
\az@eqhooks{align}{\az@fitalign}
\az@eqhooks{align*}{\az@fitalign}
\az@eqhooks{alignat}{\az@fitalign}
\az@eqhooks{alignat*}{\az@fitalign}
% A full-width alignment with fleqn can start at the same position as
% its left equation number. Use the normal AMS tag clearance in that case.
\def\az@fitflalign{\iftagsleft@\@fleqnfalse\fi\az@fitalign}
\az@eqhooks{flalign}{\az@fitflalign}
\az@eqhooks{flalign*}{\az@fitalign}
% fleqn silently widens an overlong equation to the full column in
% these two AMS fallback paths. A live wrap still owns that space.
\if@fleqn\ifdefined\WF@fudgeparshape
  \def\az@wrapfallback{%
    \ifx\parshape\WF@fudgeparshape\ifnum\c@WF@wrappedlines>\@ne
      \ifdim\displaywidth<\columnwidth\typeout{AZWRAPMATH}\fi
    \fi\fi}
  \ifdefined\emdf@Ua\let\az@emdfUa\emdf@Ua
    \def\emdf@Ua{\az@wrapfallback\az@emdfUa}\fi
  \ifdefined\emdf@Ra\let\az@emdfRa\emdf@Ra
    \def\emdf@Ra{\az@wrapfallback\az@emdfRa}\fi
\fi\fi
\newdimen\az@mathwidth
\let\az@mathscale\scalebox
\let\az@mathresize\resizebox
\def\az@mathlimit{%
  \az@mathwidth=\displaywidth
  \if@fleqn\advance\az@mathwidth-\@mathmargin\fi
  \advance\az@mathwidth-.25pt}
\def\az@mathnote#1{%
  \typeout{arxiv-zh-fit: math line \the\inputlineno}%
  \ifdim\az@mathwidth<.68#1\relax
    \typeout{AZTINY:math:\the\inputlineno}%
  \fi}
\let\az@gmeasure\gmeasure@
\long\def\az@measuredgather#1{%
  \az@gmeasure{#1}%
  \ifdim\totwidth@>\displaywidth
    \totwidth@=\displaywidth
    \iftagsleft@\let\gdisplaywidth@\displaywidth\fi
  \fi}
\let\az@gshift\calc@shift@gather
\def\az@fitbox#1{\az@mathlimit\az@mathfitwidth#1}
\def\az@mathfitwidth#1{%
  \ifdim\az@mathwidth>1pt\ifdim\wd#1>\az@mathwidth
    \@tempdima=\wd#1%
    \az@mathnote{\@tempdima}%
    \setbox#1\hbox{\az@mathresize{\az@mathwidth}{!}{\box#1}}%
  \fi\fi}
\def\az@fittedshift{\az@fitbox\z@\az@gshift}
\let\az@measure\measure@
\let\az@field\set@field
\let\az@savefield\savefieldlength@
\def\az@scalefield{%
  \setbox\z@\hbox{\az@mathscale{\az@factor}{\box\z@}}}
\long\def\az@measuredalign#1{%
  % Keep one scale for all fields of an alignment, including its
  % measuring pass. Equation tags remain at the document font size.
  \az@measure{#1}%
  \ifdim\totwidth@>\displaywidth
    % Column separation is inserted by AMS outside the scaled fields.
    % Remove that fixed width from both sides before taking the ratio.
    \az@mathlimit
    \@tempdima=\totwidth@
    \if@fleqn\advance\@tempdima-\@mathmargin\fi
    \ifnum\xatlevel@>\z@
      \@tempcnta=\maxfields@
      \divide\@tempcnta by \tw@
      \advance\@tempcnta by \m@ne
      \ifnum\@tempcnta>\z@
        \@tempdimb=\minalignsep\relax
        \advance\az@mathwidth-\@tempcnta\@tempdimb
        \advance\@tempdima-\@tempcnta\@tempdimb
      \fi
    \fi
    \ifdim\az@mathwidth>1pt
    \az@mathnote{\@tempdima}%
    \Gscale@div\az@factor\az@mathwidth\@tempdima
    \def\savefieldlength@{\az@scalefield\az@savefield}%
    \def\set@field{\ifmeasuring@\else\az@scalefield\fi\az@field}%
    \az@measure{#1}%
    \fi
  \fi}
% multline has a single tag for the entire display. Let AMS measure
% the original tokens and place the tag. Only box the individual rows
% that actually need fitting. Keep explicit line breaks and row skips.
% Do not split nested alignments or third-party positioning commands.
\newbox\az@multibox
\def\az@multiboxed#1#2{%
  \setbox\az@multibox\hbox{$\m@th\displaystyle{}#2$}%
  \az@mathlimit
  \advance\az@mathwidth-#1%
  \az@mathfitwidth\az@multibox}
\def\az@multifield#1{\ifmeasuring@#1\else
  \begingroup\az@multiboxed{\multlinegap}{#1}\box\az@multibox\endgroup\fi}
% AMS shoves add glue for the gap or the number. Measure just that
% empty space. The first and last rows also have an outer margin.
% Keep the author's shove in the alignment, outside the scaled box.
\def\az@multishove#1#2{\begingroup
  \setbox\@tempboxa\hbox{$\m@th\displaystyle#1{}$}%
  \@tempdimb=\wd\@tempboxa
  \ifdefined\az@edgegap
    \advance\@tempdimb by \ifdim\@tempdimb<\multlinegap\multlinegap\else\@tempdimb\fi
  \fi
  \az@multiboxed{\@tempdimb}{#2}#1{\copy\az@multibox}\endgroup}
\def\az@edge#1{\begingroup\let\az@edgegap\@empty\az@positioned{#1}\endgroup}
\def\az@positioned#1{\ifmeasuring@#1\else
  \begingroup
  \let\az@left\shoveleft\let\az@right\shoveright
  \def\shoveleft{\az@multishove\az@left}%
  \def\shoveright{\az@multishove\az@right}%
  #1\endgroup\fi}
\def\az@shovesplit#1\\{%
  \@ifnextchar\az@multiend{\az@mathrow{#1}\@ne\@gobble}{\az@mathrow{#1}\z@\az@multibreak}}
\def\az@mathrow#1#2{%
  \in@{\shoveleft}{#1}\ifin@\else\in@{\shoveright}{#1}\fi
  \ifin@
    \ifnum#2=\@ne\let\az@innerrow\relax\fi
    \ifx\az@innerrow\@empty
      \toks@\expandafter{\the\toks@\az@positioned{#1}}%
    \else
      \toks@\expandafter{\the\toks@\az@edge{#1}}%
    \fi
  \else\toks@\expandafter{\the\toks@\az@multifield{#1}}\fi
  \let\az@innerrow\@empty}
% mathtools supports optional displacements. Only use the plain
% one-argument AMS commands with their standard positioning glue.
\def\az@checkshove{%
  \ifdefined\ifpatchable
    \@ifpackageloaded{mathtools}{}{%
      \ifpatchable{\shoveright}{\hfilneg}{%
        \if@fleqn
          \def\az@identity##1{##1}%
          \ifx\shoveleft\az@identity\let\az@multisplit\az@shovesplit\fi
        \else
          \ifpatchable{\shoveleft}{\hfilneg}{\let\az@multisplit\az@shovesplit}{}%
        \fi
      }{}}
  \fi
  \ifx\az@multisplit\az@shovesplit\in@false\else\in@true\fi}
\protected\def\az@multiend{}
\def\az@multisplit#1\\{%
  \toks@\expandafter{\the\toks@\az@multifield{#1}}%
  \@ifnextchar\az@multiend{\@gobble}{\az@multibreak}}
\def\az@multibreak{%
  \toks@\expandafter{\the\toks@\\}%
  \@ifstar{\toks@\expandafter{\the\toks@*}\az@multinew}{\az@multinew}}
\def\az@multinew{\@ifnextchar[{\az@multiskip}{\az@multisplit}}
\def\az@multiskip[#1]{\toks@\expandafter{\the\toks@[#1]}\az@multisplit}
\let\az@originalmulti\multline@
\def\az@multiline#1{%
  \begingroup
  \in@{\begin}{#1}%
  \ifin@\else
    \in@{\shoveleft}{#1}\ifin@\else\in@{\shoveright}{#1}\fi
    \ifin@\az@checkshove\fi
  \fi
  \ifin@\else\in@{\displaybreak}{#1}\fi
  \ifin@\else\in@{\cr}{#1}\fi
  \ifin@\else\in@{\intertext}{#1}\fi
  \ifin@\toks@{#1}\else
    \toks@{}\az@multisplit#1\\\az@multiend
  \fi
  \expandafter\endgroup\expandafter\az@originalmulti\expandafter{\the\toks@}}
\az@eqhooks{multline}{\let\multline@\az@multiline}
\az@eqhooks{multline*}{\let\multline@\az@multiline}
}}{}
\makeatother`

export function measureDisplays(log: string, previous: ReadonlySet<number> = new Set()) {
  const displays = new Set(previous)
  let id: number | undefined
  for (const line of log.split(/\r?\n/)) {
    if (line.startsWith('AZEQ')) {
      id = Number(/^AZEQ:([1-9]\d{0,4})$/.exec(line)?.[1]) || undefined
    } else if (id && (line === 'AZWRAPMATH' ||
      /^Overfull \\hbox \([\d.]+pt too wide\) (?:detected at line|in alignment at lines?) \d+/.test(line))) {
      displays.add(id)
      if (displays.size >= 256) break
    }
  }
  return displays
}
