import { DROP_PACKAGES } from './tex-runtime'
import { nativeCompatibility } from './native-compat'
import { argumentStart, documentStart, readBraceGroup, skipSpaces, visibleSource } from './lex'
import { displayLayout } from './math-layout'
import { legacyDisplayLayout } from './wide-equations'
import { layoutSource } from './layout-source'
import { flowSmallPanels } from './gallery'
import { readableMetricTables } from './metric-tables'
import { responsiveLayout } from './responsive'
import { floatLayout } from './float-layout'
import { codeLayout, fitIdentifierLists } from './code-layout'
import { localizePanelLabels, localizeTableHeaders, translateTableLabel } from './table-label'

export interface PreambleResult {
  tex: string
  /** 是否成功注入中文支持 */
  injected: boolean
  /** 处理说明，展示给用户 */
  notes: string[]
}

// Preserve pdfTeX drivers, font encodings, inputenc, native PDF primitives
// and microtype settings. Avoid a second CJK decoder or shell commands.
const DRIVER_OPTIONS = ['dvips', 'dvipdfm', 'dvipdfmx', 'xetex', 'luatex']

// soul's per-character reconstruction cannot safely load all CJK spans.
export function withChineseHighlight(input: string) {
  const begin = documentStart(input)
  if (begin < 0) return input
  const support = [
    '\\makeatletter',
    '\\providecommand{\\ArxivZhHighlight}[1]{{\\bfseries #1}}',
    '\\ifdefined\\SOUL@hlcolor\\ifdefined\\textcolor',
    '\\renewcommand{\\ArxivZhHighlight}[1]{\\leavevmode\\begingroup\\setbox\\z@=\\hbox{#1}' +
      '\\rlap{\\SOUL@hlcolor{\\rule[-.2em]{\\wd\\z@}{1.05em}}}\\box\\z@\\endgroup}',
    '\\fi\\fi',
    '\\ifdefined\\pdfstringdefDisableCommands\\pdfstringdefDisableCommands{\\let\\ArxivZhHighlight\\@firstofone}\\fi',
    '\\makeatother',
  ].join('\n')
  return input.slice(0, begin) + support + '\n' + input.slice(begin)
}

/** Enable measured layout and localize labels, without loading ctex or fontspec. */
export function injectChinese(input: string): PreambleResult {
  // A PDF-extracted page can contain unrepresentable OT1 letters
  // (including thorn and eth). Use T1 for the generated reader only.
  if (input.startsWith('% arxiv-reader-pdf-v1') && !input.includes('{fontenc}')) {
    input = input.replace(/\\documentclass(?:\[[^\]]*\])?\{article\}/, '$&\n\\usepackage[T1]{fontenc}')
  }
  const sand = sanitizePreamble(input)
  const notes = [...sand.notes]
  let tex = nativeCompatibility(sand.tex, notes)

  const visible = visibleSource(tex)
  const dcMatch = /\\documentclass\s*(\[[^\]]*\])?\s*\{([^}]+)\}/.exec(visible)
  if (!dcMatch) {
    return { tex: input, injected: false, notes: [...notes, '未找到 \\documentclass，无法注入中文支持'] }
  }
  // Preserve the exact conference class when available. These are
  // compatible successors, not a generic single-column article fallback.
  const oldClass = dcMatch[2].trim()
  if (oldClass === 'siamart1116' && !/\bbakoma\b/.test(dcMatch[1] ?? '') &&
      !visible.includes('\\ArxivZhSiamStep')) {
    tex = tex.slice(0, dcMatch.index) + legacySiamPrefix + tex.slice(dcMatch.index)
    dcMatch.index += legacySiamPrefix.length
  }
  const fallback = oldClass === 'revtex4-1' ? ['revtex4-2', 'AZREV42']
    : oldClass === 'mn2e' ? ['mnras', 'AZMNRAS'] : undefined
  const test = '\\IfFileExists{' + oldClass + '.cls}'
  if (fallback && !visible.includes(test)) {
    const start = dcMatch.index
    const declaration = tex.slice(start, start + dcMatch[0].length)
    const newer = declaration.replace(/\{[^{}]+\}$/, '{' + fallback[0] + '}')
    // Modern mnras loads hyperref during class initialization. Pass
    // document options early, including draft, to avoid an option clash.
    const options = oldClass === 'mn2e'
      ? /\\usepackage\s*\[([^\[\]{}]{1,500})\]\s*\{hyperref\}/.exec(visible)?.[1] : ''
    const pass = options ? '\\PassOptionsToPackage{' + options.trim() + '}{hyperref}' : ''
    // mnras now supplies ionization and journal notation that legacy
    // authors defined themselves. Restore only explicit preamble definitions
    // of these aliases, and only in the branch that loads the newer class.
    let aliases = ''
    if (oldClass === 'mn2e') {
      const notation = /^(?:ion|aap|aapr|aaps|aj|ao|apj|apjl|apjs|apss|araa|astap|jcap|mnras|na|nar|nat|pasj|pasp|physrep|prd|prl|procspie|ssr)$/
      const preamble = visible.split(/\\begin\s*\{document\}/, 1)[0]
      for (const m of preamble.matchAll(/^[ \t]*\\newcommand\*?\s*\{?\s*\\([a-zA-Z]+)\b/gm)) {
        if (notation.test(m[1])) aliases += '\\let\\' + m[1] + '\\relax'
      }
    }
    const selected = test + '{' + declaration + '}{\\typeout{' + fallback[1] + '}' + pass + newer + aliases + '}'
    tex = tex.slice(0, start) + selected + tex.slice(start + declaration.length)
    dcMatch[0] = selected
  }

  if (visible.includes('\ufffd') && !visible.includes('\\DeclareUnicodeCharacter{FFFD}')) {
    // Irrecoverable source bytes (often a corrupted bibliography dash).
    // Keep a visible marker rather than inventing the missing character.
    const begin = documentStart(tex)
    if (begin >= 0) {
      tex = tex.slice(0, begin) + '\\DeclareUnicodeCharacter{FFFD}{\\textnormal{[?]}}\n' + tex.slice(begin)
      notes.push('原始源码含有已损坏的字符，PDF 中以 [?] 标明。')
    }
  }

  // 沿用原稿的显式中文设置
  const already = /^ctex(?:art|book|rep|beamer)$/i.test(dcMatch[2].trim()) || /\\usepackage\s*(\[[^\]]*\])?\s*\{[^}]*\bctex\b[^}]*\}/.test(visible)
  if (already) {
    notes.push('沿用源码已有的中文设置。')
    return { tex: withLayout(tex, oldClass), injected: true, notes }
  }

  if (oldClass === 'jss' && !visible.includes('\\ArxivZhJss')) {
    const prefix = legacyJssPrefix + (/\\(?:pagestyle|markboth|markright|@oddhead|@evenhead)\b/.test(visible)
      ? '' : legacyJssHeaders)
    tex = tex.slice(0, dcMatch.index) + prefix + tex.slice(dcMatch.index)
    dcMatch.index += prefix.length
    tex = fitJssNotes(tex)
  }

  const hasHyperref = /\\usepackage\s*(\[[^\]]*\])?\s*\{[^}]*hyperref[^}]*\}/.test(visible)
  if (oldClass === 'pasj01' && /\\(?:tbl|begin\s*\{tabular\})/.test(visible) &&
      !/\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\barray\b/.test(visible)) {
    // Old PASJ defines its own \@array using \vcenter outside math mode.
    // Restore tabular's mode handling before the class measures a wide table.
    const start = documentStart(tex)
    if (start >= 0) tex = tex.slice(0, start) + '\\usepackage{array}\n' + tex.slice(start)
  }
  const parts: string[] = []
  if (oldClass === 'jss' || /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\bcolortbl\b/.test(visible)) {
    // A class can restore undefined row hooks before the first tabular.
    // Initialize only missing hooks and leave configured colors untouched.
    parts.push('\\@ifpackageloaded{colortbl}{\\AddToHook{env/tabular/before}{' +
      '\\ifdefined\\CT@row@color\\else\\global\\let\\CT@row@color\\relax\\fi' +
      '\\ifdefined\\CT@cell@color\\else\\global\\let\\CT@cell@color\\relax\\fi}}{}')
  }
  // Some older conference classes refer to these names without defining
  // them. Standard article and journal classes still use their own hooks.
  parts.push('\\providecommand{\\figurename}{图}\\providecommand{\\tablename}{表}')
  if (!hasHyperref && /\\href\b/.test(visible)) {
    // Some bibliographies use \href without loading hyperref. Preserve
    // the displayed title/URL, and let class-provided links take priority.
    if (/\\(?:def|newcommand)\s*\{?\\biburl(?:href|nothttp)?\b/.test(visible)) {
      // Work on the display tokens only. Keep the target URL and any
      // escaped underscores, query strings and formatting commands intact.
      const breaks = ['/', '.', '-', '?', '='].map(c =>
        '\\tl_replace_all:Nnn \\l_tmpa_tl {' + c + '}{' + c + '\\allowbreak}').join('')
      const helper = '\\ExplSyntaxOn\\cs_new_protected:Npn \\ArxivZhURLText #1{' +
        '\\group_begin:\\tl_set:Nn \\l_tmpa_tl {#1}' + breaks + '\\tl_use:N \\l_tmpa_tl \\group_end:}\\ExplSyntaxOff'
      const start = documentStart(tex)
      if (start >= 0) tex = tex.slice(0, start) + helper + '\n' + tex.slice(start)
      parts.push(start >= 0 ? '\\providecommand{\\href}[2]{\\ArxivZhURLText{#2}}' : '\\providecommand{\\href}[2]{#2}')
    } else parts.push('\\providecommand{\\href}[2]{#2}')
  }
  if (oldClass === 'mn2e' && /\\voffset\b/.test(visible)) {
    // An offset tuned to mn2e may put mnras running heads on the trim
    // edge. Only reset it if the footer still fits the physical sheet.
    parts.push('\\@ifclassloaded{mnras}{\\ifdim\\voffset<0pt' +
      '\\ifdim\\dimexpr1in+\\topmargin+\\voffset\\relax<12pt' +
      '\\ifdim\\dimexpr1in+\\topmargin+\\headheight+\\headsep+\\textheight+\\footskip+8pt\\relax<\\paperheight' +
      '\\global\\voffset=0pt\\relax\\typeout{AZMNRASHEAD}\\fi\\fi\\fi}{}')
  }
  if (/^(?:revtex4(?:-[12])?|aastex\d*)$/.test(oldClass)) {
    // New array.sty expands both p-column boundaries while building
    // the preamble. Older REVTeX only defers the start. Expanding the
    // end early makes color@endgroup terminate the surrounding \ifcase.
    parts.push('\\ifdefined\\insert@pcolumn\\ifdefined\\@mkpream@relax' +
      '\\g@addto@macro\\@mkpream@relax{\\let\\@endpbox\\relax}\\fi\\fi')
  }
  if (/^aastex63\d?$/.test(oldClass) && /\\appendix\b[\s\S]*?\\begin\s*\{deluxetable\*\}/.test(visible)) {
    // AASTeX switches back to a single grid in the appendix. REVTeX 4.2
    // can enter a dead output loop if a full-width float still waits for
    // two columns. Keep the author's placement options in the active grid.
    parts.push('\\@ifundefined{if@two@col@app}{}{\\AddToHook{cmd/appendix/after}{' +
      '\\csname if@two@col@app\\endcsname\\else' +
      '\\expandafter\\let\\csname deluxetable*\\endcsname\\deluxetable' +
      '\\expandafter\\let\\csname enddeluxetable*\\endcsname\\enddeluxetable' +
      '\\typeout{AZAASGRID}\\fi}}')
  }
  if (/\\usepackage\s*(?:\[[^\]]*\])?\s*\{[^}]*\btheorem\b/.test(visible) &&
      !/\\(?:th@plain|@opargbegintheorem)\b/.test(visible)) {
    // theorem.sty puts both the number and a sometimes very long
    // author-year citation in a single rigid item label. Keep the number
    // as the label and let the title wrap in the same header font.
    parts.push(String.raw`\@ifpackageloaded{theorem}{\@ifundefined{th@plain}{}{%
      \let\az@thplain\th@plain
      \def\az@thnote#1#2#3{\@begintheorem{#1}{#2}{\theorem@headerfont (#3)}\enskip}%
      \def\th@plain{\az@thplain\let\@opargbegintheorem\az@thnote}}}{}`)
  }
  if (oldClass === 'revtex4' && /\\tableofcontents\b/.test(visible)) {
    // REVTeX 4 stores the maximum TOC page number width in the aux
    // file. A single digit from an early pass can clip two-digit pages.
    parts.push('\\@ifundefined{tocmax@pagenum}{\\def\\tocmax@pagenum{14pt}}' +
      '{\\ifdim\\tocmax@pagenum<14pt\\relax\\def\\tocmax@pagenum{14pt}\\fi}')
  }
  if (/^sig-alternate(?:-\d{2}-\d{4})?$/.test(oldClass)) {
    // The old ACM styles switch to raw TeX fonts, bypassing LaTeX's
    // size selection. CJK otherwise inherits the 9pt body face even in
    // an 18pt title. Keep the original Latin font and use its em size.
    for (const font of ['ttlfnt', 'subttlfnt', 'secfnt', 'subsecfnt']) {
      if (visible.includes('\\' + font)) continue
      const orig = '\\az@sig@' + font
      const face = font.startsWith('sub') ? '' : '\\bfseries'
      parts.push('\\@ifundefined{' + font + '}{}{\\let' + orig + '\\' + font +
        '\\def\\' + font + '{' + orig + '\\edef\\az@size{\\the\\fontdimen6\\font}' +
        '\\fontsize{\\az@size}{\\dimexpr\\az@size+2pt\\relax}\\selectfont' + face + orig + '}}')
    }
  }
  if (oldClass === 'elsarticle') {
    for (const [macro, label] of Object.entries({ abstracttitle: '摘要', keywordtitle: '关键词' })) {
      if (!visible.includes('\\' + macro)) parts.push('\\@ifundefined{' + macro + '}{}{\\' + macro + '{' + label + '}}')
    }
  }
  parts.push('\\@ifundefined{ifNAT@numbers}{}{\\csname ifNAT@numbers\\endcsname\\else' +
    '\\immediate\\write\\@auxout{\\@percentchar\\space arxiv-zh-cites:author-year}\\fi}')
  if (dcMatch[2].trim().toLowerCase() === 'ieeetran') {
    // Older articles name the IEEEkeywords environment simply keywords.
    // Honor a definition supplied by the article or an older class.
    parts.push('\\@ifundefined{IEEEkeywords}{}{\\@ifundefined{keywords}{\\let\\keywords\\IEEEkeywords\\let\\endkeywords\\endIEEEkeywords}{}}')
    parts.push('\\@ifundefined{IEEEkeywordsname}{}{\\renewcommand{\\IEEEkeywordsname}{关键词}}')
  }
  if (hasHyperref) parts.push('\\hypersetup{unicode=true,bookmarksnumbered=true,pdfborder={0 0 0}}')
  for (const [name, label] of Object.entries({
    abstractname: '摘要', figurename: '图', tablename: '表', refname: '参考文献', bibname: '参考文献',
    appendixname: '附录', contentsname: '目录',
  })) parts.push('\\@ifundefined{' + name + '}{}{\\renewcommand{\\' + name + '}{' + label + '}}')
  // cleveref and algorithm may be loaded by the class or a subfile.
  // Test the actual package state at the end of the preamble.
  parts.push('\\@ifpackageloaded{algorithm}{\\@ifundefined{floatname}{}{\\floatname{algorithm}{算法}}}{}')
  {
    const names = Object.entries({ figure: '图', table: '表', appendix: '附录', section: '节', equation: '式', algorithm: '算法' })
      .map(([key, value]) => `\\crefname{${key}}{${value}}{${value}}\\Crefname{${key}}{${value}}{${value}}`)
    const sections = ['section', 'subsection', 'subsubsection'].map(key =>
      `\\crefformat{${key}}{#2第~#1~节#3}\\Crefformat{${key}}{#2第~#1~节#3}`)
    parts.push('\\@ifpackageloaded{cleveref}{' + names.join('') + sections.join('') +
      '\\renewcommand{\\crefpairconjunction}{和}\\renewcommand{\\crefmiddleconjunction}{、}' +
      '\\renewcommand{\\creflastconjunction}{和}\\renewcommand{\\crefrangeconjunction}{至}' +
      // Mixed references (e.g. an appendix and a table) use a second
      // family of separators. Old cleveref versions may not define them.
      '\\def\\crefpairgroupconjunction{和}\\def\\crefmiddlegroupconjunction{、}\\def\\creflastgroupconjunction{和}}{}')
  }
  // In some acmart releases balance.sty measures a split column without
  // its final line depth, then adds that depth back when appending \vfil.
  // Patch only the exact affected operation, after the class loads balance.
  const balance = oldClass === 'acmart' && !visible.includes('\\@BAlancecol') ? String.raw`
\AddToHook{begindocument/end}{%
  \@ifpackageloaded{balance}{\@ifundefined{patchcmd}{}{\@ifundefined{@BAlancecol}{}{%
    \newbox\az@balanceprobe
    \patchcmd{\@BAlancecol}
      {\setbox\@leftcolumn=\vbox to \@tempdima{\unvbox1\vfil}}
      {\setbox\az@balanceprobe=\vbox{\unvcopy1\vfil}%
       \ifdim\ht\az@balanceprobe>\@tempdima
         \ifdim\ht\az@balanceprobe<\dimexpr\@tempdima+.5\baselineskip\relax
           \ifdim\ht\az@balanceprobe<\@colht
             \@tempdima=\ht\az@balanceprobe
           \fi
         \fi
       \fi
       \setbox\@leftcolumn=\vbox to \@tempdima{\unvbox1\vfil}}{}{}%
  }}}{}}` : ''
  const hook = `\\makeatletter\\AtBeginDocument{${parts.join('')}}${balance}\\makeatother`

  const begin = documentStart(tex)
  if (begin >= 0) {
    // Keep discretionary breaks out of PDF bookmarks.
    const bookmarks = '\\ifdefined\\pdfstringdefDisableCommands\\pdfstringdefDisableCommands{\\let\\allowbreak\\relax}\\fi'
    tex = tex.slice(0, begin) + bookmarks + '\n' + hook + '\n' + tex.slice(begin)
  } else {
    tex += `\n${hook}\n`
    notes.push('源码没有 \\begin{document}，已追加')
  }

  return { tex: withLayout(tex, oldClass), injected: true, notes }
}

// Older SIAM classes replace the kernel counter hook even for pdfTeX.
const legacySiamPrefix = String.raw`\makeatletter
\ifdefined\AddToHookNext\ifdefined\disable@package@load\ifdefined\@kernel@refstepcounter
\let\ArxivZhSiamStep\refstepcounter
\def\ArxivZhSiamLegacy#1{\stepcounter{#1}\protected@edef\@currentlabel{\csname p@#1\endcsname\csname the#1\endcsname}}
\AddToHookNext{package/hyperref/before}{%
  \@ifclasslater{siamart1116}{2016/11/15}{\@ifclasslater{siamart1116}{2016/11/16}{}{%
    \ifx\ArxivZhSiamLegacy\refstepcounter
      \let\refstepcounter\ArxivZhSiamStep
    \fi}}{}}
\fi\fi\fi
\makeatother
`

// JSS keeps its original ae/fontenc setup under pdfTeX. Limit the
// header and table-note adjustments to the affected version.
const legacyJssPrefix = String.raw`\makeatletter
\ifdefined\AddToHookNext
\AddToHookNext{class/jss/after}{%
  \@ifclasslater{jss}{2015/09/01}{\@ifclasslater{jss}{2015/09/02}{}{\let\ArxivZhJssModern\@empty}}{}}
\def\ArxivZhJssWidth{\def\TPT@hsize{\hsize\linewidth\@parboxrestore}}
\def\ArxivZhJssNotes{%
  \ifdefined\ArxivZhJssModern\ifdefined\TPT@hsize
    \begingroup\edef\ArxivZhJssLimit{\the\linewidth}\TPT@hsize
    \ifdim\hsize>\ArxivZhJssLimit\relax\aftergroup\ArxivZhJssWidth\fi\endgroup
  \fi\fi}
\fi
\makeatother
`

// A full-width \centerline inside myheadings leaves no room for the page
// number. Reserve its actual width only in the original article headings.
const legacyJssHeaders = String.raw`\makeatletter
\ifdefined\AddToHook
\def\ArxivZhJssHead#1{\begingroup\setbox\z@\hbox{\thepage}\advance\hsize-\wd\z@\relax#1\endgroup}
\def\ArxivZhJssOdd{{\slshape\rightmark}\hfil\thepage}
\def\ArxivZhJssEven{\thepage\hfil\slshape\leftmark}
\AddToHook{begindocument/end}{%
  \ifdefined\ArxivZhJssModern\ifx\@oddhead\ArxivZhJssOdd\ifx\@evenhead\ArxivZhJssEven
    \def\@oddhead{\ArxivZhJssHead\ArxivZhJssOdd}\def\@evenhead{\ArxivZhJssHead\ArxivZhJssEven}%
  \fi\fi\fi}
\fi
\makeatother
`

// threeparttable measures tabular before resizebox scales it. Adjust
// only the immediately following notes, never a narrower or custom width.
function fitJssNotes(source: string) {
  if (!source.includes('tablenotes')) return source
  const visible = visibleSource(source)
  const start = /\\begin\s*\{threeparttable\}\s*\\resizebox\s*\{\s*\\linewidth\s*\}\s*\{\s*!\s*\}\s*(?=\{)/g
  let output = '', last = 0, examined = 0
  for (const m of visible.matchAll(start)) {
    if (m.index < examined) continue
    const box = readBraceGroup(visible, m.index + m[0].length)
    if (!box || visible[box.ce] !== '}') break
    examined = box.end
    const body = visible.slice(box.cs, box.ce).trim()
    if (!/^\\begin\s*\{tabular\}/.test(body) || !/\\end\s*\{tabular\}$/.test(body) ||
        body.match(/\\(?:begin|end)\b/g)?.length !== 2) continue
    const notes = skipSpaces(visible, box.end)
    if (!visible.startsWith('\\begin{tablenotes}', notes)) continue
    const end = visible.indexOf('\\end{tablenotes}', notes)
    if (end < 0) break
    examined = end + '\\end{tablenotes}'.length
    if (visible.slice(notes, end).includes('\\begin{threeparttable}') ||
        !visible.startsWith('\\end{threeparttable}', skipSpaces(visible, examined))) continue
    output += source.slice(last, notes) + '\\ifdefined\\ArxivZhJssNotes\\ArxivZhJssNotes\\fi'
    last = notes
  }
  return last ? output + source.slice(last) : source
}

// Older A&A classes override \enddocument and skip natbib's end hook.
// On the *second* aux read use natbib's comparison routine instead of
// defining the same bibliography again. Keep the first read unchanged
// so a duplicate key in the actual bibliography still raises a warning.
const aaAuxCheck = String.raw`\makeatletter
\@ifclassloaded{aa}{%
  \@ifpackageloaded{natbib}{%
    \@ifundefined{NAT@testdef}{}{\@ifundefined{ifpatchable}{}{%
      \ifpatchable{\enddocument}{\@enddocumenthook}{%
        \ifpatchable{\enddocument}{\input\jobname.aux}{%
          \patchcmd{\enddocument}{\let\@newl@bel\@testdef}%
            {\let\@newl@bel\@testdef\let\bibcite\NAT@testdef}%
            {\typeout{AZAA-AUX: checking citations on the second aux read}}{}%
        }{}%
      }{}%
    }}%
  }{}%
}{}%
\makeatother
`

function withLayout(tex: string, docClass: string) {
  const begin = documentStart(tex)
  if (begin < 0 || tex.includes('% arxiv-zh: float layout')) return tex
  // Some authors rename their local A&A class. Keep both the actual
  // class-loaded guard and the checks for its specific aux-reading code.
  const citations = /^aa(?:[_-][a-zA-Z0-9_-]+)?$/.test(docClass)
    ? aaAuxCheck.replace('{aa}', '{' + docClass + '}') : ''
  return tex.slice(0, begin) + floatLayout + '\n' + responsiveLayout + '\n' + displayLayout + '\n' + legacyDisplayLayout + '\n' +
    citations + tex.slice(begin)
}

/** Some local conference styles typeset this heading directly in the abstract environment. */
/** Keep the text origin fixed when a small running head is given less
 * height than an 8–10pt face needs. Only handle plain, adjacent TeX pt
 * assignments in a style that supplies both odd and even headers. */
function balanceHeader(style: string): string {
  if (!style.includes('\\headheight') || !style.includes('\\headsep')) return style
  const source = visibleSource(style)
  if (!/\\(?:renewcommand|def|newcommand)\*?\s*\{?\s*\\@oddhead\b/.test(source) ||
      !/\\(?:renewcommand|def|newcommand)\*?\s*\{?\s*\\@evenhead\b/.test(source) ||
      source.match(/\\headheight\b/g)?.length !== 1 || source.match(/\\headsep\b/g)?.length !== 1) return style
  const pair = /^([ \t]*\\setlength\{\\(headheight|headsep)\}\{)(\d{1,2})(pt\}[ \t]*\r?\n[ \t]*\\setlength\{\\(headheight|headsep)\}\{)(\d{1,2})(pt\})(?=[ \t]*\r?$)/m
  return style.replace(pair, (raw, first, a, v, second, b, u, last, at) => {
    if (!source.startsWith(raw, at) || /\\if[a-zA-Z@]*\b/.test(source.slice(0, at))) return raw
    const h = Number(a === 'headheight' ? v : u), sum = Number(v) + Number(u)
    if (a === b || h < 1 || h >= 8 || sum < 20) return raw
    return first + (a === 'headheight' ? 8 : sum - 8) + second + (a === 'headheight' ? sum - 8 : 8) + last
  })
}

// Legacy JSS includes the printed heading in the PDF destination name.
// A UTF-8 destination in the .out file becomes an invalid \csname on the
// next pass. Change only this known signature in the build copy and keep
// the displayed bookmark, heading, label and hyperlink target unchanged.
function jssBookmarks(tex: string) {
  if (!tex.includes('\\pdfbookmark') || tex.includes('\\ArxivZhJssBookmark')) return tex
  const visible = visibleSource(tex)
  const declaration = /\\newcommand\{\\jsssec\}\[2\]\[default\]/.exec(visible)
  if (!declaration) return tex
  const bookmark = /\\pdfbookmark\[([123])\]\{#1\}\{(Section|Subsection|Subsubsection)\.\\the((?:sub){0,2}section)\.#1\}/g
  const output = tex.replace(bookmark, (raw, level, name, counter, at) => {
    if (at < declaration.index || !visible.startsWith(raw, at) || counter !== name.toLowerCase() ||
        name !== ['Section', 'Subsection', 'Subsubsection'][Number(level) - 1]) return raw
    return '\\global\\advance\\ArxivZhJssBookmark by 1\\relax' +
      '\\pdfbookmark[' + level + ']{#1}{ArxivZh.JSS.\\the\\ArxivZhJssBookmark}'
  })
  if (output === tex) return tex
  return output.slice(0, declaration.index) + '\\newcount\\ArxivZhJssBookmark\n' + output.slice(declaration.index)
}

export function localizeStyle(tex: string): string {
  // Older IEEE journal classes stack a 16pt gap below a zero-height
  // running title. Allocate that same space to the title itself. The
  // two-line licence footer needs its natural height, including descenders.
  if (tex.includes('\\def\\ps@headings') && tex.includes('\\rfxfont\\raggedright\\rightmark') &&
      tex.includes('\\def\\ps@IEEEtitlepagestyle')) {
    tex = tex.replace(
      /\\vbox to 0pt\{(\\hsize\\textwidth\\vspace\*\{7\.7pt\}\\rfxfont\\raggedright\\rightmark:[^{}\r\n]{1,80}\\par)\}\\par\\vspace\*\{16pt\}/g,
      '\\vbox to 16pt{$1\\vfil}\\par')
      .replace(/(\\def\\@(?:odd|even)foot\{)\\vbox to 10pt(?=\{\\hbox to \\textwidth\{\\hfill\\rffont This work is licensed)/g, '$1\\vbox')
  }
  // The footer must also accommodate the font-dependent copyright glyph
  // and year. The legacy 5.65in author box leaves too little horizontal room.
  if (tex.includes('\\def\\@oddfoot{\\scriptsize \\copyright #2 \\parbox[t]{5.65in}{#6}')) {
    tex = tex.replace('\\copyright #2 \\parbox[t]{5.65in}{#6}',
      '\\copyright #2 \\parbox[t]{\\dimexpr\\textwidth-4em\\relax}{#6}')
  }
  // Code is literal in the JSS class. Size its two verbatim environments
  // with FancyVerb, preserving the alignment of every input/output line.
  if (/\\ProvidesClass\s*\{jss\}/.test(visibleSource(tex))) {
    tex = jssBookmarks(tex).replace('\\DefineVerbatimEnvironment{CodeInput}{Verbatim}{fontshape=sl}',
      '\\DefineVerbatimEnvironment{CodeInput}{Verbatim}{fontshape=sl,fontsize=\\small}')
      .replace('\\DefineVerbatimEnvironment{CodeOutput}{Verbatim}{}',
        '\\DefineVerbatimEnvironment{CodeOutput}{Verbatim}{fontsize=\\small}')
  }
  // Some conference classes bypass \abstractname. Only replace a complete,
  // explicitly styled label, leaving comments, code and technical prose alone.
  const visible = /Abstract|ABSTRACT|Keywords:|Editor:/.test(tex) ? visibleSource(tex) : ''
  const heading = /(\{\s*(?:\\raggedright\s*)?\\(?:large|Large|normalsize)\s*(?:\\sffamily\s*)?\\(?:bfseries|scshape|bf|sc)(?![A-Za-z@])\s*(?:\\color\s*\{[-A-Za-z0-9@.!]+\}\s*)?|\\section\*\{(?=ABSTRACT\})|\\text(?:bf|sc)\{(?=Abstract:\}))(?:Abstract|ABSTRACT)(?=:?\s*(?:\\par\s*)?\})/g
  let style = tex.replace(heading, (raw, prefix, at) => visible.startsWith(raw, at) ? prefix + '摘要' : raw)
    .replace(/(\\centerline\s*\{\s*\\fontsize\s*\{[\d.]+(?:pt)?\}\s*\{[\d.]+(?:pt)?\}\s*\\selectfont\s*\\textbf\s*\{)Abstract(?=\}\s*\})/g,
      (raw, prefix, at) => visible.startsWith(raw, at) ? prefix + '摘要' : raw)
    .replace(/(\\def\\fnum@figure\{)Figure (?=\\thefigure\})/g, '$1\\figurename~')
    .replace(/(\\def\\fnum@table\{)Table (?=\\thetable\})/g, '$1\\tablename~')
  if (/\\newenvironment\s*\{keywords\}|\\def\\@starteditor\b/.test(visible)) {
    const active = visibleSource(style)
    style = style.replace(/(\{\s*\\bf\s+)(Keywords|Editor)(:~?\s*\})/g,
      (raw, prefix, name, end, at) => active.startsWith(raw, at)
        ? prefix + (name === 'Editor' ? '编辑' : '关键词') + end : raw)
  }
  if (/Acknowledg(?:e)?ments|Keywords/.test(style)) {
    const code = visibleSource(style)
    style = style.replace(/(?<!\\)\\(?:sub){0,2}section\*\s*\{\s*(?:Acknowledg(?:e)?ments|Keywords)\s*\}/g,
      (raw, i) => code.startsWith(raw, i) ? raw.replace(/Acknowledg(?:e)?ments/, '致谢').replace('Keywords', '关键词') : raw)
  }
  // Some title blocks use a named colour command instead of \abstractname.
  if (style.includes('\\beginabstract')) {
    const active = visibleSource(style)
    style = style.replace(/\\newcommand\s*\{\\beginabstract\}\s*\{\\abstractfont\s*\{\\sffamily\s*\\bfseries\s*\\[A-Za-z@]+\{Abstract\}\\par\}\}/g,
      (raw, at: number) => active.startsWith(raw, at) ? raw.replace('{Abstract}', '{摘要}') : raw)
  }
  // Some classes load bm before fontspec. The late replacement of
  // math alphabets then tries to redefine \mathdollar at begin-document.
  if (style.includes('fontspec') && style.includes('bm')) {
    const code = visibleSource(style)
    const bm = /\\(?:RequirePackage|usepackage)\s*\{bm\}/.exec(code)
    const modern = /\\(?:RequirePackage|usepackage)\s*\{fontspec\}/.exec(code)
    if (bm && modern && bm.index < modern.index && !code.includes('\\PassOptionsToPackage{no-math}{fontspec}')) {
      style = style.slice(0, modern.index) + '\\PassOptionsToPackage{no-math}{fontspec}' + style.slice(modern.index)
    }
  }
  const journal = style.includes('elsarticle') ? visibleSource(style) : ''
  if (/\\ProvidesClass\s*\{elsarticle\}/.test(journal) ||
      (/\\def\s*\\@shortjid\s*\{elsarticle\}/.test(journal) && /\\ProvidesClass\s*\{\\@shortjid\}/.test(journal))) {
    const active = journal
    style = style.replace(/\\noindent\s*(?:\\unskip\s*\\textbf\{Abstract\}|\\textit\{Keywords:\s*\})/g,
      (raw, at) => active.startsWith(raw, at) ? raw.replace('Abstract', '摘要').replace('Keywords:', '关键词：') : raw)
  }
  if (style.includes('aa@')) {
    const labels = new Map([
      ['Context', '背景'], ['Aims', '目的'], ['Methods', '方法'], ['Results', '结果'], ['Conclusions', '结论'],
      ['Key words', '关键词'], ['Acknowledgements', '致谢'], ['References', '参考文献'], ['Notes', '注释'],
    ])
    const active = visibleSource(style)
    style = style.replace(/(\\(?:re)?newcommand\*?\s*\\aa@(?:subabstract(?:i{1,3}|iv|v)|keyword|acknowledgements|tablebib|tablefoot)name\s*\{)([A-Za-z ]+)\}/g,
      (raw, prefix, name, at) => active.startsWith(raw, at) && labels.has(name)
        ? prefix + labels.get(name) + '}' : raw)
  }
  // In older acmart releases, the footnote commands must be saved before
  // hyperref patches them. Move only hyperxmp past the hyperref import.
  if (style.includes('hyperxmp')) {
    const active = visibleSource(style)
    if (/\\ProvidesClass\s*\{acmart\}/.test(active)) {
      const order = /\\RequirePackage\{hyperxmp\}(\s*(?:\\let\\@footnotemark@nolink\\@footnotemark\s*\\let\\@footnotetext@nolink\\@footnotetext\s*)?\\RequirePackage(?:\[[^\]\r\n]{0,240}\])?\{hyperref\})/g
      style = style.replace(order, (raw, imports, at) => active.startsWith(raw, at)
        ? imports + '\\RequirePackage{hyperxmp}' : raw)
    }
  }
  // ACL 2019 patches an older kernel. Some newer kernels already use
  // \unvbox here. Accept the patch only if that exact target is present;
  // keep the author's error if neither form of the output routine matches.
  if (style.includes('\\patchcmd\\@combinedblfloats')) {
    const active = visibleSource(style)
    const failure = String.raw`\errmessage{\noexpand patch failed}`
    const oldPatch = String.raw`\patchcmd\@combinedblfloats{\box\@outputbox}{\unvbox\@outputbox}{}{` + failure + '}'
    const check = String.raw`\patchcmd\@combinedblfloats{\unvbox\@outputbox}{\unvbox\@outputbox}{}{` + failure + '}'
    style = style.replaceAll(oldPatch, (raw, at) => active.startsWith(raw, at) ? raw.replace(failure, check) : raw)
  }
  if (/\\ProvidesClass\{sig-alternate(?:-[\d-]+)?\}/.test(style)) {
    // The legacy ACM class backs up by a whole baseline after each
    // numbered heading. With the new font this overprints the next line.
    style = style.replace(/(\\csname #1mark\\endcsname\{#7\}%\s*)\\vskip\s*-\d+(?:\.\d+)?pt(?=[ \t]*%[^\n]*section head spacing)/g, '$1')
  }
  if (/\\ProvidesClass\{aastex63\d?\}/.test(style)) {
    // The fixed half-width box in AASTeX 6.3 ignores both the gutter
    // and the actual width of the superscript (including two-digit marks).
    if (style.includes('\\hspace*{3mm}\\@makefnmark~#1')) {
      style = style.replace(
        /(\\@footnotetext\{\\vtop\{\\iftwocolstyle)\\hsize\s*=\s*\.5\\textwidth\s*\\advance\\hsize\s*-18pt(?=\s*\\fi\s*#2)/,
        '$1\\setbox\\@tempboxa=\\hbox{\\@makefnmark~}%\n' +
          '\\hsize=\\dimexpr\\columnwidth-3mm-\\wd\\@tempboxa-.5pt\\relax\\emergencystretch=1em',
      )
    }
  }
  if (/\\ProvidesClass\s*\{aastex(?:6\d{0,2})?\}/.test(style)) {
    // AASTeX 6 measures the whole table before handing the data to
    // longtable. Its caption must obey the available width, while the
    // actual rows must still be able to break across pages.
    const live = visibleSource(style)
    style = style.replace(
      /\\global\\setbox\\longtablebox\s*=\s*\\hbox\{\s*\\currtabletypesize\s*\\tabcolsep\s*=\s*3pt\s*\\begin\{tabular\}\{#1\}\s*\\pt@head\s*##1\\end\{tabular\}\}(?=\s*(?:%[^\n]*\n\s*)*\\bgroup\\centering\s*\\def\\table@hook\{\\currtabletypesize\}\s*\\LTcapwidth\s*=\s*\\wd\\longtablebox\b)/g,
      (raw, at: number) => live.startsWith(raw, at) ? raw + '%\n' +
        '\\ifdim\\wd\\longtablebox>\\columnwidth\\relax\\global\\wd\\longtablebox=\\columnwidth\\relax' +
        '\\ifdim\\tabcolsep>1.6pt\\relax\\tabcolsep=1.6pt\\relax\\fi\\fi' : raw)
    // Older AASTeX distributions stop without an error code if REVTeX
    // 4.1 is unavailable. Prefer 4.1 when installed, otherwise try 4.2.
    style = style.replace(
      /\\IfFileExists\{revtex4-1\.cls\}\s*\{\s*\\def\\@revtex@cls\{revtex4-1\}\s*\}\s*\{\s*\\typeout\{[^{}]{0,250}\}\\stop\s*\}\s*\\def\\@revtex@cls\{revtex4-1\}/,
      String.raw`\IfFileExists{revtex4-1.cls}{\def\@revtex@cls{revtex4-1}}{\typeout{AZREV42}\def\@revtex@cls{revtex4-2}}`,
    )
  }
  if (style.includes('\\@icmltitlerunning')) {
    // ICML's Latin cap-height limit rejects even a single line of Chinese type.
    style = style.replace('\\vbox{\\small\\bf\\@icmltitlerunning}', '\\vbox{\\hsize=\\textwidth\\small\\bf\\@icmltitlerunning}')
      .replace('\\ht\\titrun>6.25pt', '\\ht\\titrun>\\baselineskip')
  }
  return balanceHeader(style)
}

// Shared by the main document and all included files.
// When a template mixes the obsolete subfigure package with subcaption
// or subfig, only the latter is loaded. Both modern packages support the
// command-form syntax through \subfloat. Leave the environment untouched.
export function mixedSubfigures(input: string) {
  if (!input.includes('subfigure')) return false
  const preamble = visibleSource(input).split(/\\begin\s*\{document\}/, 1)[0]
  const packages = new Set<string>()
  for (const m of preamble.matchAll(/\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{([^{}]*)\}/g)) {
    for (const item of m[1].split(',')) packages.add(item.trim())
  }
  return packages.has('subfigure') && (packages.has('subcaption') || packages.has('subfig')) &&
    !/\\(?:def|let|(?:re)?newcommand|providecommand)\s*\{?\\sub(?:figure|table)\b/.test(preamble)
}

function panelCommands(source: string) {
  const visible = visibleSource(source)
  return source.replace(/\\sub(?:figure|table)(?![A-Za-z@])/g, (raw, index: number) =>
    visible[index] === '\\' && visible[argumentStart(visible, index + raw.length)] === '[' ? '\\subfloat' : raw)
}

export function sanitizePreamble(input: string, amsInMain = false, mixedPanels = mixedSubfigures(input)): PreambleResult {
  const notes: string[] = []
  const normalized = input.replace(/\r\n/g, '\n')
  const panels = mixedPanels ? panelCommands(normalized) : normalized
  if (panels !== normalized) notes.push('已将旧版子图命令转换为当前宏包支持的写法，保留子图标题和编号。')
  const readable = flowSmallPanels(panels)
  if (readable !== panels) notes.push('密集子图中的小字已放大，保留原图和编号并分为续图。')
  const tables = readableMetricTables(readable)
  if (tables !== readable) notes.push('超宽数值表已分为上下两段，重复行名和数据集列，保留全部数值、表号和表题。')
  let tex = layoutSource(tables, amsInMain)
  if (normalized !== tex) {
    if (/\\begin\s*\{(?:figure|table)\*?\}\s*\[[!htbp ]*c[!htbpc ]*\]/.test(normalized)) {
      notes.push('已修正旧模板的图表位置选项，保留其余分页设置。')
    }
    if ((normalized.match(/\\begin\{eqnarray\}/g)?.length ?? 0) > (tex.match(/\\begin\{eqnarray\}/g)?.length ?? 0)) {
      notes.push('已为旧式对齐公式保留编号空间。')
    }
    if ((normalized.match(/\\begin\{tabularx\}/g)?.length ?? 0) > (tex.match(/\\begin\{tabularx\}/g)?.length ?? 0)) {
      notes.push('密集数值表已按实测内容宽度分配各列。')
    }
    if (tex.includes('\\ignorespaces')) notes.push('已去除满行并排子图之间的多余空格。')
    if (tex.includes('-\\columnsep\\relax')) notes.push('已为并排图注预留间距。')
    if (tex.includes('\\ifx\\@deferlist\\@empty')) notes.push('如有未排入的连续插图，将在最后一节前排完。')
    if (tex.includes('\\AddToHookNext{env/jinput/begin}')) notes.push('长代码框已调整行距，保留原始代码。')
    if (tex.includes('\\ArxivZhLongTable')) notes.push('已按栏宽为跨页长表分配列间距。')
  }
  // 只处理结构简单的多行表头，换行与百分号保留原命令。
  const theoremLabels = new Map(Object.entries({ Theorem: '定理', Lemma: '引理', Definition: '定义',
    Corollary: '推论', Proposition: '命题', Conjecture: '猜想', Remark: '注', Assumption: '假设',
    Example: '例', Problem: '问题', Observation: '观察', Claim: '断言', Fact: '事实' }))
  const declarations = visibleSource(tex)
  tex = tex.replace(/(\\newtheorem\*?\s*\{\s*[a-zA-Z@]+\s*\}\s*(?:\[\s*[a-zA-Z@]+\s*\]\s*)?\{)([A-Za-z]+)\}/g,
    (raw, prefix, name, at) => declarations.startsWith(raw, at) && theoremLabels.has(name)
      ? prefix + theoremLabels.get(name) + '}' : raw)
  if (tex.includes('\\toprule')) tex = localizeTableHeaders(tex, visibleSource(tex))
  tex = localizePanelLabels(tex)
  const original = visibleSource(tex)
  tex = tex.replace(/\\makecell\{[^{}]*\}/g, (cell, index: number) =>
    original[index] !== '\\' ? cell : cell.replace(/(?<=\{|\\\\)([a-zA-Z-]+)(?=\\\\| \(|\})/g, word =>
      translateTableLabel(word, original, index) ?? word))

  if (tex.includes('\\captionsetup')) {
    const active = visibleSource(tex)
    tex = tex.replace(/(?<!\\)\\captionsetup\s*\[\s*(table|figure)\s*\]\s*\{\s*name\s*=\s*(Table|Figure)\s*\}/g,
      (raw, type, label, at) => active.startsWith(raw, at) && type === label.toLowerCase()
        ? raw.replace(label, type === 'table' ? '表' : '图') : raw)
  }
  // Two balance requests around the same bibliography can split a
  // non-final page prematurely. Keep the final request in the ACM layout.
  if (tex.includes('\\balance') && /\\documentclass\s*(?:\[[^\]]*\]\s*)?\{acmart\}/.test(visibleSource(tex))) {
    const active = visibleSource(tex)
    const marks = /(\\bibliographystyle\s*\{[^{}]+\}\s*)\\balance(?![A-Za-z@])\s*\\bibliography\s*\{[^{}]+\}\s*\\balance(?![A-Za-z@])/g
    for (const pair of active.matchAll(marks)) {
      const at = pair.index + pair[1].length
      tex = tex.slice(0, at) + ' '.repeat(8) + tex.slice(at + 8)
      notes.push('文献列表前后重复要求双栏平衡，已保留末次设置。')
    }
  }
  const packages = visibleSource(tex)
  const commentPackage = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{(?:[^},]+,)*\s*(?:verbatim|comment)\s*[,}]/.exec(packages)
  const explicitPrefix = /\\PassOptionsToPackage\s*\{[^{}]*\bcommandnameprefix\s*=[^{}]*\}\s*\{changes\}/.test(packages)
  const todo = /\\usepackage\s*\[([^\[\]{}]{1,360})\]\s*\{todonotes\}/.exec(packages)
  const modernSubfigures = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{[^}]*\b(?:subcaption|subfig)\b[^}]*\}/.test(packages)
  tex = tex.replace(
    /\\(usepackage|RequirePackage)\s*(\[[^\]]*\])?\s*\{([^}]+)\}/g,
    (whole, command: string, opt: string | undefined, names: string, index: number) => {
      if (packages[index] !== '\\') return whole
      const list = visibleSource(names).split(',').map((s) => s.trim()).filter(Boolean)
      if (!opt && list.length === 1 && list[0] === 'slashbox') {
        // diagbox implements the old public commands when slashbox is absent.
        return '\\IfFileExists{slashbox.sty}{' + whole + '}{\\' + command + '{diagbox}}'
      }
      // Some numerical bibliography styles depend on the retired citesort
      // package. Prefer the author's package whenever supplied or installed.
      if (!opt && list.length === 1 && list[0] === 'citesort' &&
          !/^\s*\[/.test(tex.slice(index + whole.length))) {
        notes.push('旧版 citesort 宏包缺失时，将使用 cite 处理数字引用排序。')
        return '\\IfFileExists{citesort.sty}{' + whole + '}{\\' + command + '{cite}}'
      }
      const kept: string[] = []
      let changed = false
      for (const n of list) {
        if (DROP_PACKAGES.includes(n) || (n === 'subfigure' && modernSubfigures)) {
          notes.push(`已适配宏包 \\usepackage{${n}}`)
          changed = true
          continue
        }
        kept.push(n)
      }
      // 原稿可能在表格或子文件里用 CJK 环境包住中文。引擎已负责排字，保留分组并消费旧参数。
      const cjkEnvironments = list.some(n => n === 'CJK' || n === 'CJKutf8')
        ? '\\ProvideDocumentEnvironment{CJK}{O{}mm}{}{}\\ProvideDocumentEnvironment{CJK*}{O{}mm}{}{}'
        : ''
      const code = list.includes('minted') ? codeLayout : ''
      if (code) notes.push('代码清单已改为本机等宽排版，保留文件、行号和原代码，不运行外部高亮程序。')
      if (kept.length === 0) return cjkEnvironments + code

      let o = opt ?? ''
      if (o) {
        const opts = o
          .slice(1, -1)
          .split(',')
          // 必须剥掉逐行注释：否则重建后 `% 说明]` 会把结尾的 ] 一起注释掉，
          // 报 "Paragraph ended before \@fileswith@ptions was complete"
          .map((s) => s.replace(/%[^\n]*/g, '').trim())
          .filter((s) => s.length > 0 && !DRIVER_OPTIONS.includes(s) &&
            !(kept.length === 1 && kept[0] === 'flushend' && s === 'keeplastbox'))
        if (kept.length === 1 && kept[0] === 'subfig' && !opts.some(value => /^font\s*=/.test(value))) {
          const sizes = opts.filter(value => /^(?:scriptsize|footnotesize|small|normalsize|large|Large)$/.test(value))
          if (sizes.length === 1) opts[opts.indexOf(sizes[0])] = 'font=' + sizes[0]
        }
        const rebuilt = opts.length ? `[${opts.join(',')}]` : ''
        if (rebuilt !== opt) {
          notes.push(`已规范化 \\usepackage{${kept.join(',')}} 的选项`)
          o = rebuilt
          changed = true
        }
      }
      // 没改动就原样返回：重建会破坏跨行选项里的注释（注释会把结尾的 ] 一起吃掉）
      // verbatim/comment declares a comment environment. Request the
      // changes package's own conditional prefix for conflicting names.
      let prefix = ''
      if (commentPackage && commentPackage.index <= index && kept.includes('changes') &&
          !explicitPrefix && !/\bcommandnameprefix\s*=/.test(o)) {
        prefix += '\\PassOptionsToPackage{commandnameprefix=ifneeded}{changes}'
        notes.push('已为修订宏包中冲突的命令启用前缀，保留原稿的注释环境。')
      }
      // Recent changes.sty loads todonotes itself. Forward later
      // explicit options before its first load to avoid an option clash.
      if (todo && todo.index > index && kept.includes('changes') &&
          !/\\PassOptionsToPackage\s*\{[^{}]*\}\s*\{todonotes\}/.test(packages)) {
        prefix += '\\PassOptionsToPackage{' + todo[1].trim() + '}{todonotes}'
      }
      if (!changed) return prefix + whole
      return prefix + `\\${command}${o}{${kept.join(',')}}${cjkEnvironments}${code}`
    },
  )
  tex = fitCustomPageSizes(tex, notes)
  return { tex: fitIdentifierLists(tex), injected: false, notes }
}

/** A table-only widepage can artificially increase the available width.
 * Conversely a journal supplement can request an actual larger PDF sheet
 * without updating LaTeX's idea of the text area. Keep those cases distinct. */
function fitCustomPageSizes(tex: string, notes: string[]) {
  if (!/\\(?:offsetpage|pdfpagewidth)\b/.test(tex)) return tex
  let code = visibleSource(tex)
  const wide = /\\newenvironment\s*\{widepage\}\s*\{\s*(?=\\begin\s*\{adjustwidth\}\s*\{-\\offsetpage\}\s*\{-\\offsetpage\}\s*\\addtolength\s*\{\\textwidth\}\s*\{2\\offsetpage\}\s*\}\s*\{\s*\\end\s*\{adjustwidth\}\s*\})/.exec(code)
  const uses = [...code.matchAll(/\\begin\s*\{widepage\}/g)]
  if (wide && uses.length && uses.every(m => /^\s*(?:\\centering\s*)?\\begin\s*\{tabular\*?\}/.test(code.slice(m.index + m[0].length)))) {
    const at = wide.index + wide[0].length
    tex = tex.slice(0, at) + '\\setlength{\\offsetpage}{0pt}' + tex.slice(at)
    code = visibleSource(tex)
    notes.push('已在表格内部取消额外的负页边距，按正文宽度适配宽表。')
  }
  if (!code.includes('\\pdfpagewidth') || /\\twocolumn\b|\\documentclass\s*\[[^\]]*\btwocolumn\b/.test(code)) return tex
  const changes = [...code.matchAll(/\\eject[ \t]*\\pdfpagewidth\s*=\s*(\d+(?:\.\d+)?)(cm|mm|in)\s*\\pdfpageheight\s*=\s*(\d+(?:\.\d+)?)(cm|mm|in)\b/g)]
  const cm = (size: string, unit: string) => Number(size) * (unit === 'in' ? 2.54 : unit === 'mm' ? .1 : 1)
  for (let i = changes.length - 2; i >= 0; i--) {
    const first = changes[i], next = changes[i + 1]
    const start = first.index + first[0].length
    if (cm(first[1], first[2]) < 1.4 * cm(next[1], next[2]) ||
        cm(first[3], first[4]) < 20 || !/\\clearpage\s*$/.test(code.slice(Math.max(0, first.index - 100), first.index))) continue
    const body = code.slice(start, next.index)
    if (!/^\s*(?:\\thispagestyle\{empty\}\s*)?\\begin\s*\{table\}/.test(body) ||
        !/\\begin\s*\{minipage\}\s*\{0?\.\d+\\pdfpagewidth\}/.test(body) ||
        !/\\end\s*\{table\}\s*\\clearpage\s*$/.test(body)) continue
    // The larger sheet is already requested by the author. Match its
    // print area until the explicit clearpage, then restore column state.
    const resize = String.raw`
\paperwidth=\pdfpagewidth \paperheight=\pdfpageheight
\textwidth=\dimexpr\paperwidth-2in\relax
\textheight=\dimexpr\paperheight-2in\relax
\oddsidemargin=0pt\evensidemargin=0pt\hoffset=0pt\voffset=0pt
\topmargin=\dimexpr-\headheight-\headsep\relax
\linewidth=\textwidth\columnwidth=\textwidth\hsize=\textwidth
\makeatletter\@colht=\textheight\@colroom=\textheight\vsize=\textheight\makeatother
`
    const restore = String.raw`\endgroup
\makeatletter\global\@colht=\textheight\global\@colroom=\textheight\global\vsize=\textheight\makeatother
`
    const open = String.raw`\ifdefined\pdfpagewidth\else\let\pdfpagewidth\pagewidth\let\pdfpageheight\pageheight\fi
\begingroup
`
    tex = tex.slice(0, first.index) + open + tex.slice(first.index, start) + resize +
      tex.slice(start, next.index) + restore + tex.slice(next.index)
    notes.push('已按原稿的大幅附表纸张尺寸设置版心，后续页面恢复常规尺寸。')
  }
  return tex
}
