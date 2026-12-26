/** Legacy classes can omit amsmath. Reuse the same per-display plan as
 * the AMS hooks so ordinary equations never enter a measuring box. */
export const legacyDisplayLayout = String.raw`\makeatletter
\@ifpackageloaded{resizegather}{}{%
\ifdefined\patchcmd\else\IfFileExists{etoolbox.sty}{\RequirePackage{etoolbox}}{}\fi
\ifdefined\az@mathpending
  % On a retry for both display and paragraph overflow, allow emergency
  % stretching in proof paragraphs. Other AMS paragraphs keep their spacing.
  \ifdefined\az@relaxlines
    \ifdefined\az@eqserial
      \AddToHook{env/proof/begin}{%
        \ifdim\emergencystretch<.4\linewidth\emergencystretch=.4\linewidth\fi}
    \else
      \AddToHook{begindocument/end}{%
        \ifdim\emergencystretch<.4\linewidth\emergencystretch=.4\linewidth\fi}
    \fi
  \fi
\fi
\newcount\az@legserial
\newbox\az@legbox
\newdimen\az@legwidth
\let\az@legresize\resizebox
\def\az@legbegin#1{%
  \global\advance\az@legserial\@ne
  \typeout{AZEQ:\the\az@legserial}%
  \ifcsname azm:\the\az@legserial\endcsname
    \let\az@inmath\@empty#1%
  \fi}
\def\az@leghooks#1#2{%
  \AddToHook{env/#1/begin}{\az@legbegin{#2}}%
  \AddToHook{env/#1/after}{\typeout{AZEQEND}}}
\def\az@legfit{%
  \ifdim\az@legwidth>1pt\ifdim\wd\az@legbox>\az@legwidth
    \typeout{arxiv-zh-fit: math line \the\inputlineno}%
    \ifdim\az@legwidth<.68\wd\az@legbox
      \typeout{AZTINY:math:\the\inputlineno}%
    \fi
    \setbox\az@legbox\hbox{\az@legresize{\az@legwidth}{!}{\box\az@legbox}}%
  \fi\fi}
% Retain the native display and full-size number. Left numbers
% have an almost zero-width box, so reserve space on both sides.
\def\az@legequation{%
  \let\az@legstart\equation
  \let\az@legend\endequation
  \def\equation{\az@legstart
    \az@legwidth=\dimexpr\displaywidth-.25pt\relax
    \ifdefined\mathindent\az@legwidth=\dimexpr\linewidth-\mathindent-.25pt\relax\fi
    \setbox\@tempboxa\hbox{\@eqnnum}%
    \ifdim\wd\@tempboxa<1pt
      \setbox\@tempboxa\hbox{(\theequation)}%
      \advance\az@legwidth by -\wd\@tempboxa
      \advance\az@legwidth by -1em
    \fi
    \advance\az@legwidth by -\wd\@tempboxa
    \advance\az@legwidth by -1em
    \setbox\az@legbox\hbox\bgroup$\m@th\displaystyle}%
  \def\endequation{$\egroup\az@legfit\box\az@legbox\az@legend}}
% The kernel's zero-width tag can overlap a formula without reporting
% overflow. Reserve equal minimum skips on the centering glue, or just
% the trailing skip in fleqn. Short displays stay at the same position.
% If the formula no longer fits, TeX reports the exact alignment to fit
% on the next run. Do not alter the real number, counters, or anchors.
\newskip\az@tagspace
\def\az@measuretag{%
  \ifdefined\patchcmd\ifdefined\az@tagfitted\else
    \ifdefined\H@eqnarray\let\az@probe\H@eqnarray\else\let\az@probe\eqnarray\fi
    \patchcmd{\az@probe}{\hb@xt@\z@}{\hb@xt@\z@}{%
      \patchcmd{\az@probe}{\tabskip\@centering}{\tabskip\az@tagspace}{%
        \patchcmd{\az@probe}{\tabskip\@centering}{\tabskip\az@tagspace}{}{}%
        \begingroup\advance\c@equation\@ne
          \setbox\@tempboxa\hbox{\@eqnnum}%
          \ifdim\wd\@tempboxa<1pt\setbox\@tempboxa\hbox{(\theequation)}\fi
          \edef\az@next{\endgroup\az@tagspace=\the\dimexpr\wd\@tempboxa+.7em\relax\space plus 1fil\relax}%
        \az@next
        \ifdefined\H@eqnarray\let\H@eqnarray\az@probe\else\let\eqnarray\az@probe\fi
      }{}%
    }{}%
  \fi\fi}
% The kernel uses a fixed-width alignment and a zero-width tag.
% Adapt local copies only after recognizing all four kernel patterns.
% Keep the class row endings, including nonumber, labels and stars.
\def\az@legarray{%
  \ifdefined\patchcmd
    \let\az@legstart\eqnarray
    \let\az@legend\endeqnarray
    % Hyperref wraps the kernel commands to create row anchors.
    \ifdefined\H@eqnarray
      \let\az@outerstart\eqnarray
      \let\az@outerend\endeqnarray
      \let\az@legstart\H@eqnarray
      \let\az@legend\H@endeqnarray
    \fi
    \let\az@legOK\@empty
    \patchcmd{\az@legstart}{\halign to\displaywidth}{\halign}{}{%
      \patchcmd{\az@legstart}{\halign to\linewidth}{\halign}{}{%
        \patchcmd{\az@legstart}{\halign\t@\displaywidth}{\halign}{}{%
          \patchcmd{\az@legstart}{\halignt@\linewidth}{\halign}{}{\let\az@legOK\relax}}}}%
    \patchcmd{\az@legstart}{\hb@xt@\z@}{\hbox}{}{\let\az@legOK\relax}%
    \patchcmd{\az@legstart}{\dollardollar@begin}{}{}{\patchcmd{\az@legstart}{$$}{}{}{\let\az@legOK\relax}}%
    \patchcmd{\az@legend}{\dollardollar@end}{}{}{\patchcmd{\az@legend}{$$}{}{}{\let\az@legOK\relax}}%
    \ifx\az@legOK\@empty
      \let\az@tagfitted\@empty
      \ifdefined\az@outerstart
        \let\H@eqnarray\az@legstart
        \let\H@endeqnarray\az@legend
        \let\az@legstart\az@outerstart
        \let\az@legend\az@outerend
      \fi
      \let\az@legnum\@eqnnum
      \setbox\@tempboxa\hbox{\@eqnnum}%
      % A left overlay depends on the old display width and would
      % land inside the formula. Give it a real cell on the right.
      \ifdim\wd\@tempboxa<1pt
        \ifdefined\tagform@
          \def\az@legnum{{\normalfont\normalcolor\tagform@\theequation}}%
        \else
          \def\az@legnum{{\normalfont\normalcolor(\theequation)}}%
        \fi
      \fi
      \def\@eqnnum{\hskip.8em\az@legnum}%
      \def\eqnarray{$$\az@legwidth=\dimexpr\displaywidth-.25pt\relax
        \setbox\az@legbox\vbox\bgroup\az@legstart}%
      \def\endeqnarray{\az@legend\egroup\az@legfit\vcenter{\hbox{\box\az@legbox}}$$\@ignoretrue}%
    \fi
  \fi}
\ifdefined\az@eqserial
  % Reuse the AMS serial and its existing relation spacing hook.
  \let\az@legcompact\az@compactrelation
  \def\az@compactrelation{\az@legcompact\az@legarray}%
\else
\az@leghooks{equation}{\az@legequation}
\az@leghooks{eqnarray}{\az@legarray}
\az@leghooks{eqnarray*}{\az@legarray}
\fi
\AddToHook{env/eqnarray/begin}{\az@measuretag}}
\makeatother`
