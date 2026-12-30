/**
 * Let the TeX engine measure the translated material. Source dimensions and
 * log warnings alone miss wrapfig boxes protruding through the footer.
 * Leave literal LaTeX in code blocks alone and measure final boxes in TeX.
 */
export const floatLayout = String.raw`
% arxiv-zh: float layout
\makeatletter
\@ifpackageloaded{graphics}{}{\RequirePackage{graphics}}
\newbox\az@rowbox
\def\az@rowstart{%
  \ifdefined\az@rowheight\setbox\az@rowbox=\hbox\bgroup\fi}
\def\az@rowend{%
  \ifdefined\az@rowheight
    \egroup
    \ifdim\dimexpr\ht\az@rowbox+\dp\az@rowbox\relax>\az@rowheight
      \typeout{arxiv-zh-fit: row line \the\inputlineno}%
      \az@resize*{!}{\az@rowheight}{\box\az@rowbox}%
    \else\box\az@rowbox\fi
  \fi}
\AddToHook{begindocument/end}{%
  \ifdefined\multirow@vbox
    \let\az@multirow\multirow@vbox
    \long\def\multirow@vbox#1#2#3{%
      \az@multirow{#1}{#2%
        \ifdim\multirow@dima>\dimexpr\dp\@arstrutbox+2pt\relax
          \edef\az@rowheight{\the\dimexpr\multirow@dima-\dp\@arstrutbox-.3pt\relax}%
        \fi}{#3}}%
  \fi}
% Use a zero-size, non-immediate position record. A float can be shipped
% many pages after it was assembled. The recorded baseline belongs to the
% actual PDF page, not the source page or its printed page number.
\ifdefined\pdfsavepos
  \let\az@pos\pdfsavepos
  \let\az@x\pdflastxpos
  \let\az@y\pdflastypos
\else\ifdefined\savepos
  \let\az@pos\savepos
  \let\az@x\lastxpos
  \let\az@y\lastypos
\fi\fi
\def\az@record#1#2{%
  \ifdefined\az@pos
    \az@pos
    \edef\az@emit{\noexpand\write-1{AZB:#2:\number\inputlineno:%
      \number\wd#1:\number\ht#1:\number\dp#1:%
      \noexpand\the\noexpand\az@x:\noexpand\the\noexpand\az@y}}%
    \az@emit
  \fi}
\def\az@page{%
  \begingroup
  \@tempdima=\oddsidemargin
  \if@twoside\ifodd\c@page\else\@tempdima=\evensidemargin\fi\fi
  \typeout{AZP:\number\ReadonlyShipoutCounter:\number\paperwidth:\number\paperheight:%
    \number\dimexpr1in+\hoffset+\@tempdima\relax:%
    \number\dimexpr1in+\voffset+\topmargin+\headheight+\headsep\relax}%
  \typeout{AZM:\number\textwidth:\number\textheight:\number\columnwidth:\number\columnsep}%
  \endgroup}
\AddToHook{shipout/before}{\az@page}
\newbox\az@object
\newdimen\az@maxheight
\newdimen\az@width
\newdimen\az@limit
\def\az@getlimit{%
  \az@limit=\linewidth
  % Some two-column title blocks put an H figure across the entire
  % page. Honor the restored hsize only inside a full-width parent.
  \ifdim\az@outerwidth=\textwidth
    \ifdim\hsize=\textwidth
      \ifdim\linewidth=\columnwidth \az@limit=\hsize\fi
    \fi
  \fi}
% Measure the final graphic (including rotation/crop) or the whole tabular.
% An enclosing hbox, e.g. resizebox or a table cell, controls its own size.
\def\az@capture#1{%
  \begingroup
  \let\az@finish\endgroup
  \ifdefined\az@active\else
    \let\az@resize\resizebox
    \edef\az@outerwidth{\the\hsize}%
  \fi
  \def\az@kind{#1}%
  \az@getlimit
  \ifmmode\else
    \leavevmode
    \ifinner\else
      \ifdim\az@limit>\z@
        \let\az@finish\az@fitwidth
        \setbox\az@object\hbox\bgroup
      \fi
    \fi
  \fi}
% A center environment can still center a standalone image across the
% entire column while wrapfig narrows its linewidth. Record the final
% scaled box, never a child of the image, a minipage or another float.
\def\az@centerimage#1{%
  \setbox\az@object=\hbox{#1}%
  \az@record{\az@object}{I}\box\az@object}
\def\az@fitwidth{%
  \egroup
  \let\az@deliver\@firstofone
  \ifdefined\az@active\else
    \ifdefined\c@WF@wrappedlines\ifnum\c@WF@wrappedlines>\@ne
      \def\az@imagekind{image}\def\az@centerenv{center}\def\az@mp{mpfootnote}%
      \ifx\az@kind\az@imagekind\ifx\@currenvir\az@centerenv
        \ifdefined\az@insidefloat\else\ifx\@mpfn\az@mp\else
          \let\az@deliver\az@centerimage
        \fi\fi
      \fi\fi
    \fi\fi
    % Standalone artwork has no surrounding float height check.
    \ifdim\dimexpr\ht\az@object+\dp\az@object\relax>.94\textheight
      \typeout{arxiv-zh-fit: standalone line \the\inputlineno}%
      \setbox\az@object\hbox{\az@resize*{!}{.94\textheight}{\box\az@object}}%
    \fi
  \fi
  \ifdim\wd\az@object>\dimexpr\az@limit+.1pt\relax
    \typeout{arxiv-zh-fit: \az@kind\space line \the\inputlineno}%
    \az@deliver{\az@resize{\az@limit}{!}{\box\az@object}}%
  \else
    \az@deliver{\box\az@object}%
  \fi
  \endgroup}
\NewDocumentCommand{\az@image}{s o o m}{%
  \az@capture{image}%
  \az@rowstart
  \IfBooleanTF{#1}{\def\az@draw{\az@graphic*}}{\let\az@draw\az@graphic}%
  \IfNoValueTF{#2}{\az@draw{#4}}{%
    \IfNoValueTF{#3}{\az@draw[#2]{#4}}{\az@draw[#2][#3]{#4}}}%
  \az@rowend
  \az@finish}
% A rotated label can extend above or below its baseline. Fit its final
% extent once and let the row strut share the box's depth where needed.
\long\def\az@rotaterow#1{%
  \ifdefined\az@rowheight
    \setbox\az@rowbox=\hbox{\let\az@rowheight\@undefined #1}%
    \ifdim\dimexpr\ht\az@rowbox+\dp\az@rowbox\relax>\multirow@dima
      \edef\az@rowheight{\the\dimexpr\multirow@dima-.3pt\relax}%
      \typeout{arxiv-zh-fit: row line \the\inputlineno}%
      \setbox\az@rowbox=\hbox{\az@resize*{!}{\az@rowheight}{\box\az@rowbox}}%
    \fi
    \ifdim\ht\az@rowbox>\dimexpr\multirow@dima-\dp\strutbox\relax
      \lower\dimexpr\dp\strutbox-\dp\az@rowbox\relax
    \else\ifdim\dp\az@rowbox>\dimexpr\multirow@dima-\ht\strutbox\relax
      \raise\dimexpr\ht\strutbox-\ht\az@rowbox\relax
    \fi\fi
    \box\az@rowbox
  \else #1\fi}
\NewDocumentCommand{\az@rotated}{o m +m}{%
  \az@capture{box}%
  \az@rotaterow{\IfNoValueTF{#1}{\az@rotate{#2}{#3}}{\az@rotate[#1]{#2}{#3}}}%
  \az@finish}
\long\def\az@framed#1{\az@capture{box}\az@frame{#1}\az@finish}
\NewDocumentCommand{\az@scaled}{m o +m}{%
  \az@capture{box}%
  \IfNoValueTF{#2}{\az@scale{#1}{#3}}{\az@scale{#1}[#2]{#3}}%
  \az@finish}
\NewDocumentCommand{\az@resized}{s m m +m}{%
  \az@capture{box}%
  \IfBooleanTF{#1}{\az@resize*}{\az@resize}{#2}{#3}{#4}%
  \az@finish}
% An ordinary hbox is intentionally left to its parent. For recognized
% artwork rows measure the contents *before* makebox hides their width.
\long\def\az@artrow#1#2{%
  \begingroup
  \ifdefined\az@active\else
    \let\az@resize\resizebox
    \edef\az@outerwidth{\the\hsize}%
  \fi
  \def\az@kind{box}%
  \az@getlimit
  \ifdim#1<\az@limit\az@limit=#1\relax\fi
  \setbox\az@object\hbox\bgroup#2\az@fitwidth}
\long\def\ArxivZhGraphicLine#1{\centerline{\az@artrow{\linewidth}{#1}}}
% Frames on a line with explicit horizontal fill. When the natural row
% fits, restore the stretchable gap instead of centering a compact box.
\long\def\ArxivZhGraphicSpread#1{%
  \begingroup
  \setbox\az@object=\hbox{#1}%
  \ifdim\wd\az@object>\linewidth
    \ArxivZhGraphicBox{\box\az@object}%
  \else
    \leavevmode\hbox to \linewidth{\unhbox\az@object}%
  \fi
  \endgroup}
\NewDocumentCommand{\ArxivZhGraphicBox}{o O{c} +m}{%
  \IfNoValueTF{#1}{\mbox{\az@artrow{\linewidth}{#3}}}{%
    \begingroup
    \setlength{\az@width}{#1}%
    \ifdim\az@width>\linewidth \az@width=\linewidth\fi
    \makebox[\az@width][#2]{\az@artrow{\az@width}{#3}}%
    \endgroup}}
% Primitive alignment boxes can be wider than the page even if the
% outer figure width looks correct. Respect the actual display width.
\def\ArxivZhFitSaved#1{%
  \begingroup
  \ifdim\wd#1>\displaywidth
    \typeout{arxiv-zh-fit: table line \the\inputlineno}%
    \ifdefined\az@active\else\let\az@resize\resizebox\fi
    \hbox{\az@resize{\displaywidth}{!}{\copy#1}}%
  \else\copy#1\fi
  \endgroup}
\long\def\ArxivZhLeader#1#2#3{%
  \begingroup
  \setbox\az@object=\hbox{#2}%
  \az@width=#1\relax
  \ifdim\wd\az@object>\az@width\az@width=\wd\az@object\fi
  \hbox to\az@width{\box\az@object#3}%
  \endgroup}
\long\def\ArxivZhAlgorithmBox#1{%
  \ifmmode\mbox{#1}\else\mbox{\az@artrow{\hsize}{#1}}\fi}
% Subcaption uses minipages. Cap the declared width before typesetting
% rather than scaling a half-empty panel and making its text too small.
\def\az@panel#1#2[#3]#4{%
  \leavevmode
  \setlength{\az@width}{#4}%
  \ifinner\else
    \az@getlimit
    \ifdim\az@width>\az@limit
      \typeout{arxiv-zh-fit: box line \the\inputlineno}%
      \az@width=\az@limit
    \fi
  \fi
  \edef\az@panelwidth{\the\az@width}%
  \az@minipage{#1}{#2}[#3]{\az@panelwidth}}
\def\az@activate{%
  \ifdefined\az@active\else
    \let\az@active\@empty
    \edef\az@outerwidth{\the\hsize}%
    \let\az@rotate\rotatebox
    \let\rotatebox\az@rotated
    \let\az@frame\fbox
    \let\fbox\az@framed
    \let\az@scale\scalebox
    \let\scalebox\az@scaled
    \let\az@resize\resizebox
    \let\resizebox\az@resized
    \let\az@minipage\@iiiminipage
    \let\@iiiminipage\az@panel
  \fi}
% The kernel's largefloatcheck only changes the recorded height. Resize
% the actual box, with its caption, before the output routine measures it.
\def\az@fitfloat{%
  \az@maxheight=.97\textheight
  % In a single column a nearly full-page [!h] figure can strand an
  % appendix heading on an empty page. Reserve the measured heading
  % and both separators, only when the full figure can stay readable.
  \if@twocolumn\else
    \ifdefined\@fps
      \edef\az@here{\detokenize{!h}}\edef\az@heretoo{\detokenize{h!}}%
      \edef\az@placement{\expandafter\detokenize\expandafter{\@fps}}%
      \ifx\az@placement\az@heretoo\let\az@here\az@heretoo\fi
      \ifx\az@placement\az@here
        \ifdim\pagetotal>0pt\ifdim\pagetotal<.12\textheight
          \@tempdima=\dimexpr\textheight-\pagetotal-2\intextsep-1.5\baselineskip\relax
          \ifdim\@tempdima>.82\textheight\ifdim\@tempdima<\az@maxheight
            \az@maxheight=\@tempdima
          \fi\fi
        \fi\fi
      \fi
    \fi
  \fi
  \if@twocolumn
    % Two-column output routines need room for the text/float separator
    % even on some pages containing only a double-column float.
    \@tempdima=\dimexpr\textheight-\dbltextfloatsep-1.5\baselineskip\relax
    \ifdim\@tempdima>.7\textheight
      \ifdim\@tempdima<\az@maxheight \az@maxheight=\@tempdima\fi
    \fi
  \fi
  \edef\az@fkey{\number\inputlineno:\number\ht\@currbox}%
  \ifcsname azf:\az@fkey\endcsname
    \@tempdima=\dimexpr\ht\@currbox+\dp\@currbox-\csname azf:\az@fkey\endcsname sp\relax
    % After a crowded column, leave room for a display with its footnote.
    % A reduction by the overrun alone may draw in another row of notes.
    % Never take away more than one tenth of an already measured box.
    \ifdim\@tempdima>.82\textheight
      \@tempdima=.82\textheight
      \ifdim\@tempdima<.91\ht\@currbox \@tempdima=.91\ht\@currbox\fi
    \fi
    \ifdim\@tempdima>.90\ht\@currbox
      \ifdim\@tempdima<\az@maxheight \az@maxheight=\@tempdima\fi
    \fi
  \fi
  \ifdim\dimexpr\ht\@currbox+\dp\@currbox\relax>\az@maxheight
    \typeout{arxiv-zh-fit: float line \the\inputlineno}%
    \az@width=\wd\@currbox
    \global\setbox\@currbox\vbox{%
      \hbox to\az@width{\hfil\az@resize*{!}{\az@maxheight}{\box\@currbox}\hfil}}%
  \fi}
% wrapfig can place a stationary box below the page without a log warning.
% Let it wait for space, and measure the translated caption instead of
% using a line count or negative vertical skips tuned for the English text.
\def\az@wrap{%
  \az@activate
  \let\az@oldspace\@vspace
  \let\@vspace\az@space
  \let\az@style\WF@floatstyhook
  \def\WF@floatstyhook{%
    \az@style
    \global\WF@floattrue
    \global\let\WF@wli\@empty
    % An explicit overhang or a textwidth in a narrow column can let the
    % whole box cross the gutter. Keep space for the surrounding text.
    \def\WF@ovh{0pt}%
    \ifdim\wd\WF@box>.75\linewidth
      \typeout{arxiv-zh-fit: wrapwidth line \the\inputlineno}%
      \global\setbox\WF@box\vtop{\kern\z@
        \hbox{\az@resize{.75\linewidth}{!}{\box\WF@box}}}%
    \fi
    \az@maxheight=\dimexpr\textheight-4\baselineskip-2\intextsep\relax
    \ifdim\dimexpr\ht\WF@box+\dp\WF@box\relax>\az@maxheight
      \typeout{arxiv-zh-fit: float line \the\inputlineno}%
      \az@width=\wd\WF@box
      \global\setbox\WF@box\vtop{\kern\z@
        \hbox to\az@width{\hfil\az@resize*{!}{\az@maxheight}{\box\WF@box}\hfil}}%
    \fi
    \global\setbox\WF@box\vtop{\hbox{\az@record{\WF@box}{W}\box\WF@box}}%
    \typeout{arxiv-zh-fit: wrap line \the\inputlineno}}}
\def\az@space#1{%
  \begingroup\setlength{\@tempskipa}{#1}%
  \ifdim\@tempskipa<\z@\else\az@oldspace{#1}\fi\endgroup}
% When wrapfig reports a conflict or an earlier pass detected a displaced
% wrap, use an unsplittable in-flow block. Preserve type, numbering, labels
% and the intended local measure. The page builder can move the whole block.
\newbox\az@block
\let\az@blockresize\resizebox
\def\az@blockstart#1#2{%
  \par\addvspace{\intextsep}%
  \setlength{\az@width}{#2}%
  \ifdim\az@width>\linewidth\az@width=\linewidth\fi
  \ifdim\az@width<1pt\az@width=\linewidth\fi
  \setbox\az@block\vbox\bgroup
    \hsize=\az@width\@parboxrestore
    \columnwidth=\hsize\textwidth=\hsize
    \def\@captype{#1}%
    \az@activate}
\def\az@blockend{%
    \par
  \egroup
  \az@maxheight=.93\textheight
  \ifdim\dimexpr\ht\az@block+\dp\az@block\relax>\az@maxheight
    \setbox\az@block\vbox{\hbox{\az@blockresize*{!}{\az@maxheight}{\box\az@block}}}%
  \fi
  \typeout{arxiv-zh-fit: block line \the\inputlineno}%
  \hbox to\linewidth{\hfil\az@record{\az@block}{W}\box\az@block\hfil}%
  \par\addvspace{\intextsep}}
\def\az@installblocks{%
  \RenewDocumentEnvironment{wrapfigure}{o m o m}{\az@blockstart{figure}{##4}}{\az@blockend}%
  \RenewDocumentEnvironment{wraptable}{o m o m}{\az@blockstart{table}{##4}}{\az@blockend}%
  \RenewDocumentEnvironment{wrapfloat}{m o m o m}{\az@blockstart{##1}{##5}}{\az@blockend}}
% authblk locally turns the title's tabular into a center environment.
% This needs vertical mode. Keep the paired after hook local without
% measuring a paragraph as an hbox. Body tables still use normal fitting.
\def\az@titleTabular{%
  \ifdefined\AB@maketitle
    \begingroup\let\az@finish\endgroup
  \else
    \az@capture{author}%
  \fi}
\def\az@protectenv#1#2#3{%
  \AddToHook{env/#1/before}{\ifdefined\az@title#3\else\az@capture{#2}\fi}%
  \AddToHook{env/#1/after}{\az@finish}}
\ifdefined\AddToHook
  \AddToHook{env/figure/begin}{\az@activate}
  \AddToHook{env/figure*/begin}{\az@activate}
  \AddToHook{env/table/begin}{\az@activate}
  \AddToHook{env/table*/begin}{\az@activate}
  \AddToHook{env/listing/begin}{\az@activate}
  \AddToHook{env/listing*/begin}{\az@activate}
  % threeparttable owns the inner tabular box and uses aftergroup to
  % measure its width before typesetting the caption. Fit the completed
  % unit once, without introducing a group inside its measurement.
  \az@protectenv{threeparttable}{table}{\az@capture{author}}
  \AddToHook{env/threeparttable/begin}{\let\az@tpt\@empty}
  \AddToHook{env/tabular/before}{\ifdefined\az@tpt\else\ifdefined\az@title\az@titleTabular\else\az@capture{table}\fi\fi}
  \AddToHook{env/tabular/after}{\ifdefined\az@tpt\else\az@finish\fi}
  \AddToHook{env/tabular*/before}{\ifdefined\az@tpt\else\ifdefined\az@title\az@capture{author}\else\az@capture{table}\fi\fi}
  \AddToHook{env/tabular*/after}{\ifdefined\az@tpt\else\az@finish\fi}
  \ifdefined\@IEEEauthorhalign
    % IEEE conference authors form a vtop, rather than a tabular.
    % Use the actual title width before scaling any long, rigid row.
    \az@protectenv{@IEEEauthorhalign}{author}{\az@capture{author}}
  \fi
  \az@protectenv{tikzpicture}{box}{\az@capture{author}}
  \ifdefined\WF@floatstyhook
    % A later top float can otherwise steal space that wrapfig already
    % allocated on this page. LaTeX resets suppression in the next column.
    \let\az@started\WF@startwrapping
    \def\WF@startwrapping{\suppressfloats\az@started}
    \AddToHook{begindocument/end}{\ifdefined\az@flowwrap\az@installblocks\fi}
    \AddToHook{env/wrapfigure/begin}{\ifdefined\az@flowwrap\else\az@wrap\fi}
    \AddToHook{env/wraptable/begin}{\ifdefined\az@flowwrap\else\az@wrap\fi}
    \AddToHook{env/wrapfloat/begin}{\ifdefined\az@flowwrap\else\az@wrap\fi}
  \fi
  \AddToHook{begindocument/end}{%
    % Some classes place the teaser in the title or a center environment.
    % Keep the original drawing command and its star/crop arguments.
    \let\az@graphic\includegraphics
    \let\includegraphics\az@image
    % A fixed-position algorithm inside a minipage can be nested in a
    % figure. The enclosing float already measures all of its children.
    % This marker lives only inside the float's vbox. After endfloatbox
    % it is visible iff there is still an enclosing float.
    \let\az@floatreset\@floatboxreset
    \def\@floatboxreset{\az@floatreset\let\az@insidefloat\@empty}%
    \def\az@measurefloat{%
      \az@fitfloat
      \global\setbox\@currbox\vbox{\hbox{\az@record{\@currbox}{F}\box\@currbox}}}
    \let\az@floatready\az@measurefloat
    % floatrow adds its captions and frame after the kernel closes the
    % body box. Measure the final assembly just before the kernel checks
    % its height. In-place [H] floats bypass that check.
    \@ifpackageloaded{floatrow}{%
      \let\az@largecheck\@largefloatcheck
      \def\az@floatready{%
        \expandafter\ifx\csname end\@currenvir\endcsname\float@endH
          \az@measurefloat
        \else\let\az@deferfloat\@empty\fi}
      \def\@largefloatcheck{%
        \ifdefined\az@deferfloat
          \az@measurefloat
          \let\az@deferfloat\@undefined
        \fi
        \az@largecheck}}{}%
    \let\az@endfloatbox\@endfloatbox
    \def\@endfloatbox{%
      \az@endfloatbox
      \ifdefined\az@active\ifdefined\az@insidefloat\else
        \az@floatready%
      \fi\fi}}
\fi
\makeatother`

export function layoutDiagnostics(log: string) {
  const notes: string[] = []
  const warnings: string[] = []
  const fits = [...log.matchAll(/^arxiv-zh-fit: (wrap|wrapwidth|float|table|image|box|row|author|symbol|math|relation|block|standalone|title|longtable) line \d+/gm)]
  const count = (type: string) => fits.filter(m => m[1] === type).length
  if (/^AZREV42$/m.test(log)) notes.push('模板所需的 REVTeX 4.1 不可用，已改用 REVTeX 4.2。')
  if (/^AZMNRAS$/m.test(log)) notes.push('原模板 mn2e 不可用，已使用其后继版本 mnras。')
  if (/^AZMNRASHEAD$/m.test(log)) notes.push('已按新版模板恢复顶部留白，避免页眉贴近纸边。')
  if (/^AZAASGRID$/m.test(log)) notes.push('已按单栏附录的实际宽度排版天文数据表。')
  if (/^AZAASBREAK$/m.test(log)) notes.push('已将跨页星表之后的节标题与正文一起移到下一页。')
  if (count('wrap')) notes.push(`已按译文高度重新安排 ${count('wrap')} 处环绕图表。`)
  if (count('wrapwidth')) notes.push(`已将 ${count('wrapwidth')} 处过宽的环绕图表缩至栏内。`)
  if (count('image')) notes.push(`已将 ${count('image')} 张过宽图片等比缩至当前栏宽。`)
  if (count('table')) notes.push(`已将 ${count('table')} 张过宽表格等比缩至当前栏宽。`)
  if (count('box')) notes.push(`已将 ${count('box')} 处过宽的子图、子表或缩放内容限制在栏内。`)
  if (count('float')) notes.push(`已将 ${count('float')} 处过高图表连同标题等比缩至正文区域。`)
  if (count('standalone')) notes.push(`已将 ${count('standalone')} 处独立图片或表格等比缩至页内。`)
  if (count('row')) notes.push(`已将 ${count('row')} 处跨行内容等比缩至表格行高内。`)
  if (count('title')) notes.push('已微调首页标题区域行距，为作者与摘要保留空间。')
  if (count('longtable')) notes.push('已调整跨页长表的行距，避免末行超出页面。')
  if (count('author')) notes.push('已按标题区宽度调整作者列表。')
  if (count('symbol')) notes.push(`已调整 ${count('symbol')} 个窄框内的独立符号。`)
  if (count('math')) notes.push(`已将 ${count('math')} 处独立公式等比缩至栏内。`)
  if (count('relation')) notes.push(`已收紧 ${count('relation')} 处多行公式的对齐间距。`)
  if (count('block')) notes.push(`检测到环绕排版冲突，已将 ${count('block')} 处环绕图表改为独立图块。`)
  const columns = new Set([...log.matchAll(/^AZFIX:(\d+:\d+)$/gm)].map(m => m[1]))
  const annotations = [...columns].filter(k => k.startsWith('99999:')).length
  if (annotations) notes.push(`已按编译实测结果调整 ${annotations} 组公式旁注的宽度。`)
  if (columns.size > annotations) notes.push(`已按编译实测结果调整 ${columns.size - annotations} 组窄表格列的宽度。`)
  const tall = log.match(/Float too large for page by|Overfull \\vbox \((?:[5-9]|\d{2,})(?:\.\d+)?pt too high\)/g)
  if (tall) warnings.push(`编译器报告 ${tall.length} 处内容超出页面高度，请检查图表和图注。`)
  if (/Collision between wrapping environments|wrap(?:figure|table) used inside a conflicting environment/.test(log)) {
    warnings.push('环绕图表与相邻内容发生排版冲突，请检查图表位置。')
  }
  return { notes, warnings }
}
