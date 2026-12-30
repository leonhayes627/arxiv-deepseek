/**
 * Narrow fixed-width p/m/b columns need two measurements. TeX first
 * measures the unbreakable content inside each cell. On the next pass all
 * columns of that width in the same table get the largest required delta.
 * The outer float still has to fit the column. Use only bounded integers
 * from the log and never write log text back into the document.
 */
export const responsiveLayout = String.raw`\makeatletter
% arxiv-zh: measured columns
\newcount\az@serial
\def\az@tablemark{%
  % Only widen columns inside a measured table with an outer width limit.
  \ifdefined\az@kind
    \global\advance\az@serial\@ne
    \edef\az@id{\the\az@serial}%
  \fi}
\def\az@cell{%
  \ifdefined\az@id
    \ifdim\hsize<100pt
      \edef\az@key{\az@id:\number\hsize}%
      \typeout{AZCELL:\az@key}%
      \ifcsname azw:\az@key\endcsname
        \typeout{AZFIX:\az@key}%
        \advance\hsize by\csname azw:\az@key\endcsname sp\relax
        \linewidth=\hsize
      \fi
    \fi
  \fi}
% A small text annotation in a display has a second, narrower measure.
% Use the same measured feedback as paragraph columns. A fixed slot keeps
% repeated amsmath trials from changing subsequent table identifiers.
\long\def\ArxivZhParbox#1#2{%
  \begingroup
  \ifdefined\az@inmath
    \setlength{\az@width}{#1}%
    \ifdim\az@width<180pt
      \edef\az@key{99999:\number\az@width}%
      \typeout{AZCELL:\az@key}%
      \ifcsname azw:\az@key\endcsname
        \typeout{AZFIX:\az@key}%
        \advance\az@width by\csname azw:\az@key\endcsname sp\relax
      \fi
      \edef\az@pbwidth{\the\az@width}%
      \parbox{\az@pbwidth}{#2}%
      \typeout{AZEND}%
    \else\parbox{#1}{#2}\fi
  \else\parbox{#1}{#2}\fi
  \endgroup}
\def\az@stopcell{\ifdefined\az@id\typeout{AZEND}\fi}
\def\az@cells{%
  \ifdefined\@startpbox@action
    \let\az@p\@startpbox@action
    \let\az@e\@endpbox
    \def\@startpbox@action##1{\az@p{##1}\az@cell}%
    \def\@endpbox{\az@e\az@stopcell}%
  \else
    \@ifpackageloaded{array}{%
      \let\az@p\@startpbox
      \let\az@e\@endpbox
      \def\@startpbox##1{\az@p{##1}\az@cell}%
      \def\@endpbox{\az@e\az@stopcell}%
    }{%
      \let\az@p\@@startpbox
      \let\az@e\@@endpbox
      \def\@@startpbox##1{\az@p{##1}\az@cell}%
      \def\@@endpbox{\az@e\az@stopcell}%
    }%
  \fi}
\AddToHook{env/tabular/begin}{\az@tablemark}
% A tabular* reports its requested width even if its last column sticks
% out. On the next pass rebuild only the failed alignment at natural
% width and fit that box to both the requested and the available width.
\newcount\az@starserial
\def\az@naturalbegin#1{%
  \begingroup
  \setlength{\az@width}{#1}%
  \ifdim\az@width>\z@
    \ifdim\az@width<\az@limit\az@limit=\az@width\fi
  \fi
  \setbox\az@object\hbox\bgroup\tabular}
\def\az@naturalend{\endtabular\az@fitwidth}
\AddToHook{env/tabular*/begin}{%
  % A reported width also hides protruding p/m/b cells. Track those on
  % both the requested and natural passes using the same table serial.
  \az@tablemark
  \global\advance\az@starserial\@ne
  \typeout{AZSTAR:\the\az@starserial}%
  \ifcsname aznatural:\the\az@starserial\endcsname
    \ifdefined\az@kind
      \expandafter\let\csname tabular*\endcsname\az@naturalbegin
      \expandafter\let\csname endtabular*\endcsname\az@naturalend
    \fi
  \fi}
\AddToHook{env/tabular*/after}{\typeout{AZSTAREND}}
\AddToHook{begindocument/end}{%
  \az@cells
  \ifdim\emergencystretch<2em\emergencystretch=2em\fi
  \ifdefined\az@relaxlines
    \ifdim\emergencystretch<6em\emergencystretch=6em\fi
  \fi
}
% A REVTeX bibliography may start in the final few lines of a column.
% Detect a failed split at that boundary before reserving any extra room.
\@ifclassloaded{revtex4-2}{\let\az@rev\@empty}{\@ifclassloaded{revtex4-1}{\let\az@rev\@empty}{}}
\ifdefined\az@rev\ifdefined\bibliography
  \AddToHook{cmd/bibliography/before}{\typeout{AZREVBIB}%
    \ifdefined\az@bibgap\par\addvspace{1.5\baselineskip}\fi}
  \AddToHook{cmd/bibliography/after}{\typeout{AZREVBIBEND}}
\fi\fi
\newcount\az@longserial
\AddToHook{env/longtable/begin}{%
  \global\advance\az@longserial\@ne
  \typeout{AZLONG:\the\az@longserial}%
  \ifcsname azl:\the\az@longserial\endcsname
    % Increase the strut very slightly, so the page builder can break
    % before the last row, not after it. Never squash the row's contents.
    \@tempdima=\csname azl:\the\az@longserial\endcsname pt\relax
    \@tempdima=\arraystretch\@tempdima
    \edef\arraystretch{\strip@pt\@tempdima}%
    \ifdefined\az@rev\ifdefined\LTpre
      \ifdim\LTpre>.5\baselineskip\LTpre=.5\baselineskip\fi
    \fi\fi
    \typeout{arxiv-zh-fit: longtable line \the\inputlineno}%
  \fi}
\AddToHook{env/longtable/after}{\typeout{AZLONGEND}}
\ifdefined\maketitle
\AddToHook{cmd/maketitle/before}{%
  \typeout{AZTITLESTART}%
  \let\az@title\@empty
  \ifdefined\az@compacttitle
    \let\az@origspread\baselinestretch
    \@tempdima=.965pt
    \ifdefined\az@talltitle\@tempdima=.88pt\fi
    \@tempdima=\baselinestretch\@tempdima
    \edef\baselinestretch{\strip@pt\@tempdima}\selectfont
    \typeout{arxiv-zh-fit: title line \the\inputlineno}%
  \fi}
\AddToHook{cmd/maketitle/after}{%
  \typeout{AZTITLEEND}%
  \let\az@title\@undefined
  \ifdefined\az@origspread
    \let\baselinestretch\az@origspread\selectfont
    \let\az@origspread\@undefined
  \fi}
\fi
% Longtable output may be split by the document class. Allow stretch,
% but avoid infinite shrinkage in the discarded space below the foot.
\AddToHook{begindocument/end}{%
  \ifdefined\patchcmd\ifdefined\LT@output
    \patchcmd{\LT@output}{\copy\LT@foot\vss}{\copy\LT@foot\vfil}{}{}%
    \patchcmd{\LT@output}{\copy\LT@foot\vss}{\copy\LT@foot\vfil}{}{}%
  \fi\fi}
\long\def\ArxivZhFitInline#1#2{\begingroup
  \ifdefined\az@active\else\let\az@resize\resizebox\fi
  \edef\az@outerwidth{\the\linewidth}%
  \az@capture{#1}#2\az@finish\endgroup}
% Only a skip that consumes the separator and at least half a line of
% adjacent text needs correction. Keep the graphic and its scale intact.
\newcommand{\ArxivZhFloatGap}[2]{%
  \begingroup
  \@tempdima=#1\relax
  \@tempdimb=#2\relax
  \ifdim\@tempdimb>\baselineskip
    \ifdim\@tempdimb>\dimexpr\@tempdima+.5\baselineskip\relax
      \@tempdimb=\dimexpr\@tempdima-2pt\relax
      \ifdim\@tempdimb<\z@\@tempdimb=\z@\fi
      \typeout{AZIMAGEGAP:\the\inputlineno}%
    \fi
  \fi
  \edef\az@next{\endgroup\noexpand\vspace{-\the\@tempdimb}}\az@next}
% Centering distributes unused space evenly. After fitting the image,
% a negative skip may shift it across the gutter even though TeX sees a
% perfectly valid paragraph. Limit the offset, never crop the artwork.
\newcommand{\ArxivZhShifted}[3]{%
  \leavevmode\begingroup
  \setbox\az@object=\hbox{\az@artrow{\linewidth}{#3}}%
  \@tempdima=\dimexpr\linewidth-\wd\az@object\relax
  \ifdim\@tempdima<\z@\@tempdima=\z@\fi
  \@tempdimb=\dimexpr#1-#2\relax
  \ifdim\@tempdimb<-\@tempdima
    \@tempdimb=-\@tempdima
    \typeout{AZSHIFT:\the\inputlineno}%
  \fi
  \ifdim\@tempdimb>\@tempdima
    \@tempdimb=\@tempdima
    \typeout{AZSHIFT:\the\inputlineno}%
  \fi
  \ifdim\@tempdimb<\z@\hspace*{\@tempdimb}\fi
  \box\az@object
  \ifdim\@tempdimb>\z@\hspace*{-\@tempdimb}\fi
  \endgroup}
% Reserve the actual padding and vertical rules before dividing the
% available space. A longtable is never boxed, scaled or made unbreakable.
\newdimen\ArxivZhLongLine
\newdimen\ArxivZhLongText
\newdimen\ArxivZhLongColumn
\newcommand{\ArxivZhLongTable}[5]{%
  \ArxivZhLongLine=\linewidth
  \ArxivZhLongText=\textwidth
  \ArxivZhLongColumn=\columnwidth
  \@tempdima=\dimexpr\linewidth-#3\arrayrulewidth-.5pt\relax
  \@tempdimb=\dimexpr#1\linewidth+#4\textwidth+#5\columnwidth\relax
  \ifdim\dimexpr\@tempdimb+#2\tabcolsep\relax>\@tempdima
    \dimen@=\dimexpr\@tempdima-\@tempdimb\relax
    \divide\dimen@ by #2\relax
    \ifdim\dimen@<3pt \dimen@=3pt\fi
    \ifdim\dimen@<\tabcolsep \tabcolsep=\dimen@\fi
    \advance\@tempdima-#2\tabcolsep
    \ifdim\@tempdima>1pt
      \ifdim\@tempdimb>\@tempdima
        \Gscale@div\az@longscale\@tempdima\@tempdimb
        \ArxivZhLongLine=\az@longscale\linewidth
        \ArxivZhLongText=\az@longscale\textwidth
        \ArxivZhLongColumn=\az@longscale\columnwidth
      \fi
    \fi
  \fi}
\makeatother`

const sp = 65536
const marker = '% arxiv-zh: measured columns'
type Plan = Map<string, number>

export function measureColumns(log: string, previous: ReadonlyMap<string, number> = new Map()): Plan {
  const next = new Map(previous)
  const nested: (string | undefined)[] = []
  const starred: (string | undefined)[] = []
  for (const line of log.split(/\r?\n/)) {
    if (line.startsWith('AZSTAR:')) {
      if (starred.length >= 32) break
      starred.push(/^AZSTAR:([1-9]\d{0,3})$/.exec(line)?.[1])
      continue
    }
    if (line === 'AZSTAREND') { starred.pop(); continue }
    const star = starred.at(-1)
    if (star && next.size < 256 && line.startsWith('Overfull ')) {
      const excess = /^Overfull \\hbox \((\d{1,4}(?:\.\d{1,6})?)pt too wide\) in alignment\b/.exec(line)
      if (excess && Number(excess[1]) >= .5) next.set('star:' + star, 1)
    }
    if (line === 'AZEND') { nested.pop(); continue }
    if (line.startsWith('AZCELL:')) {
      if (nested.length >= 32) break
      const cell = /^AZCELL:([1-9]\d{0,4}):([1-9]\d{0,7})$/.exec(line)
      const size = Number(cell?.[2])
      // A fixed math annotation can be wider than a normal table column.
      const limit = cell?.[1] === '99999' ? 180 : 100
      nested.push(cell && size >= 2 * sp && size < limit * sp ? cell[1] + ':' + cell[2] : undefined)
      continue
    }
    const key = nested.at(-1)
    if (!key || !line.startsWith('Overfull ')) continue
    const excess = Number(/^Overfull \\hbox \((\d{1,3}(?:\.\d{1,6})?)pt too wide\)/.exec(line)?.[1])
    if (!Number.isFinite(excess) || excess < .25) continue
    const width = Number(key.split(':')[1])
    const extra = (previous.get(key) ?? 0) + Math.ceil((excess + .16) * sp)
    // A 0.1 cm stub can need an additional 3–4 pt for a rotated
    // multirow label. Bound the adjustment to a small fixed allowance.
    if (extra > Math.min(20 * sp, Math.max(width * .8, 4 * sp)) || (next.size >= 256 && !next.has(key))) continue
    next.set(key, Math.max(next.get(key) ?? 0, extra))
  }
  return next
}

export type HeightPlan = {
  title: boolean
  compactAgain?: boolean
  compactToc?: boolean
  bibliographyGap?: boolean
  longTables: ReadonlySet<number>
  longTablePass?: ReadonlyMap<number, number>
  floats?: ReadonlyMap<string, number>
}

/** Match a vertical output warning to its actual shipout, including a
 * full-width float placed above one column. Only touch a tall, measured
 * box in the crowded column. Its source line AND natural height must still
 * match on the next pass. A different float on the same line is not enough. */
function measureCrowdedFloats(log: string, previous?: ReadonlyMap<string, number>) {
  const plan = new Map(previous)
  if (!log.includes('Overfull \\vbox')) return plan
  let excess = 0, remaining = 0, width = 0, height = 0
  let best = 0, key = ''
  // Several individually short figures can jointly overflow the same
  // column. Never add adjacent columns or unrelated pages together.
  const groups = new Map<string, { count: number; sum: number; max: number; target: string }>()
  const save = () => {
    if (!key && height) {
      // A spanning figure consumes height in *both* columns. Pair it
      // with each column independently. Do not add side-by-side boxes.
      const wide = groups.get('wide')
      for (const group of groups.values()) {
        const header = wide === group ? undefined : wide
        const count = group.count + (header?.count ?? 0)
        const sum = group.sum + (header?.sum ?? 0)
        const largest = header && header.max > group.max ? header : group
        if (count < 2 || sum < .88 * height || sum > 1.04 * height ||
            largest.max < .17 * height || largest.max <= best) continue
        best = largest.max
        key = largest.target
      }
    }
    groups.clear()
    if (key && plan.size < 48 && excess > 0 && excess < .06 * best) plan.set(key, excess)
    best = 0
    key = ''
  }
  let pending = 0
  for (const line of log.split(/\r?\n/)) {
    if (line.startsWith('Overfull ')) {
      const bad = /^Overfull \\vbox \(([\d.]+)pt too high\) has occurred while \\output is active/.exec(line)
      if (bad && +bad[1] >= 1 && +bad[1] <= 18) pending = Math.max(pending, Math.ceil((+bad[1] + 1.5) * sp))
    } else if (line.startsWith('AZP:')) {
      save()
      excess = pending
      pending = remaining = width = height = 0
    } else if (excess && line.startsWith('AZM:')) {
      const dimensions = /^AZM:(\d+):(\d+):(\d+):\d+$/.exec(line)
      if (!dimensions) continue
      height = remaining = +dimensions[2]
      width = +dimensions[1]
    } else if (height && line.startsWith('AZB:F:')) {
      const box = /^AZB:F:([1-9]\d{0,6}):(\d+):([1-9]\d{0,8}):\d+:(-?\d+):-?\d+$/.exec(line)
      if (!box) continue
      const h = +box[3]
      if (h > height) continue
      const column = Math.abs(+box[2] - width) < sp ? 'wide' :
        Math.round(+box[2] / sp) + ':' + Math.round(+box[4] / sp)
      if (groups.has(column) || groups.size < 16) {
        const group = groups.get(column) ?? { count: 0, sum: 0, max: 0, target: '' }
        group.count++
        group.sum += h
        if (h > group.max) {
          group.max = h
          group.target = box[1] + ':' + box[3]
        }
        groups.set(column, group)
      }
      if (h < .17 * height) continue
      if (h >= .82 * remaining && h > best) {
        best = h
        key = box[1] + ':' + box[3]
      }
      if (Math.abs(+box[2] - width) < sp) remaining = Math.max(0, remaining - h)
    }
  }
  save()
  return plan
}

/** A new row may push a full column below its footer. Let TeX split a
 * little earlier, but only in the precise longtable which overran. */
export function measureHeights(log: string, previous?: HeightPlan): HeightPlan {
  const longTables = new Set(previous?.longTables)
  const longTablePass = new Map(previous?.longTablePass)
  let current = 0, firstPage = true, tallTitle = false, largeOutput = false, floatsOnly = false
  let inTitle = false, continuedTitle = false
  let atReferences = false, bibliographyGap = previous?.bibliographyGap
  let tocPages = -1, compactToc = previous?.compactToc
  for (const line of log.split(/\r?\n/)) {
    if (line === 'AZTOCSTART') tocPages = 0
    else if (tocPages >= 0 && line.startsWith('AZP:')) tocPages++
    else if (tocPages >= 0 && line.startsWith('AZTOCEND:')) {
      const match = /^AZTOCEND:(\d{1,9}):(\d{1,9})$/.exec(line)
      if (match && Number(match[2]) > 0) {
        const fraction = Number(match[1]) / Number(match[2])
        // A page break can still be queued when the .toc file ends.
        if ((tocPages === 0 && fraction > 1 && fraction < 1.12) ||
            (tocPages === 1 && fraction > 0 && fraction < .13)) compactToc = true
      }
      tocPages = -1
    }
    if (line === 'AZREVBIB') atReferences = true
    if (line === 'AZREVBIBEND' || line.startsWith('AZP:')) atReferences = false
    if (line === 'AZTITLESTART') inTitle = true
    else if (line === 'AZTITLEEND') inTitle = false
    else if (line.startsWith('AZLONG:')) current = Number(/^AZLONG:([1-9]\d{0,3})$/.exec(line)?.[1]) || 0
    else if (line === 'AZLONGEND') current = 0
    else if (line.startsWith('AZP:')) firstPage = false
    else if (/Optional argument of \\twocolumn\s+too tall on page/.test(line)) {
      if (firstPage) tallTitle = true
      else if (inTitle) continuedTitle = true
    }
    else if (firstPage && /^LaTeX Warning: Text page .+ contains only floats\./.test(line)) floatsOnly = true
    else if (line.startsWith('Overfull ')) {
      const bad = /^Overfull \\vbox \(([\d.]+)pt too high\) has occurred while \\output is active/.exec(line)
      if (bad && Number(bad[1]) >= 1) {
        if (current && (longTables.has(current) || longTables.size < 64)) {
          // A table may overflow on several pages in the same run. Advance
          // once per TeX pass, only if the same table still overflows.
          longTablePass.set(current, Math.min(2, (previous?.longTablePass?.get(current) ?? -1) + 1))
          longTables.add(current)
        }
        else if (atReferences) bibliographyGap = true
        else if (firstPage) largeOutput = true
      }
    }
  }
  return { title: !!previous?.title || continuedTitle || (tallTitle && (largeOutput || floatsOnly)), longTables, longTablePass,
    compactAgain: !!previous?.compactAgain || (!!previous?.title && tallTitle && floatsOnly),
    ...(compactToc && { compactToc }), ...(bibliographyGap ? { bibliographyGap } : {}), floats: measureCrowdedFloats(log, previous?.floats) }
}

/** One replacement line keeps source lines stable for the repair loop. */
export function applyLayoutPlan(source: string, plan: ReadonlyMap<string, number>, displays: ReadonlySet<number> = new Set(), flowWrap = false, relaxLines = false, heights?: HeightPlan) {
  const index = source.indexOf(marker + '\n\\newcount\\az@serial')
  if (index < 0) return source
  const start = source.lastIndexOf('\n', index) + 1
  const commands: string[] = []
  for (const [key, value] of plan) {
    if (commands.length >= 256) break
    if (/^star:[1-9]\d{0,3}$/.test(key) && value === 1) {
      commands.push('\\expandafter\\def\\csname aznatural:' + key.slice(5) + '\\endcsname{}')
      continue
    }
    if (!/^(?:[1-9]\d{0,4}:[1-9]\d{0,6}|99999:1\d{7})$/.test(key) || !Number.isSafeInteger(value) || value < 1 || value > 20 * sp) continue
    commands.push('\\expandafter\\def\\csname azw:' + key + '\\endcsname{' + value + '}')
  }
  if (heights?.compactToc) commands.push('\\let\\ArxivZhCompactToc\\@empty')
  if (heights?.bibliographyGap) commands.push('\\let\\az@bibgap\\@empty')
  if (heights?.title) commands.push('\\let\\az@compacttitle\\@empty')
  if (heights?.title && heights.compactAgain) commands.push('\\let\\az@talltitle\\@empty')
  for (const id of heights?.longTables ?? []) {
    if (Number.isInteger(id) && id > 0 && id <= 9999 && commands.length < 321) {
      const pass = heights?.longTablePass?.get(id)
      const stretch = pass === 2 ? '1.04' : pass === 1 ? '1.03' : '1.01'
      commands.push('\\expandafter\\def\\csname azl:' + id + '\\endcsname{' + stretch + '}')
    }
  }
  for (const [key, delta] of heights?.floats ?? []) {
    if (/^[1-9]\d{0,6}:[1-9]\d{0,8}$/.test(key) && Number.isSafeInteger(delta) &&
        delta > 0 && delta <= 20 * sp && commands.length < 370) {
      commands.push('\\expandafter\\def\\csname azf:' + key + '\\endcsname{' + delta + '}')
    }
  }
  if (relaxLines) commands.push('\\let\\az@relaxlines\\@empty')
  if (flowWrap) commands.push('\\let\\az@flowwrap\\@empty')
  if (displays.size > 0) {
    commands.push('\\let\\az@mathpending\\@empty')
    for (const id of displays) {
      if (Number.isInteger(id) && id > 0 && id < 100000) {
        commands.push('\\expandafter\\def\\csname azm:' + id + '\\endcsname{}')
      }
      if (commands.length >= 513) break
    }
  }
  return source.slice(0, start) + commands.join('') + source.slice(index)
}
