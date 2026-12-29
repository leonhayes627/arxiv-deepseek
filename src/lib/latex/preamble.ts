import { existsSync } from 'node:fs'
import path from 'node:path'
import { documentStart, readBraceGroup, skipSpaces, visibleSource } from './lex'
import { displayLayout } from './math-layout'
import { legacyDisplayLayout } from './wide-equations'
import { layoutSource } from './layout-source'
import { graphicPixels, graphicPixelSupport } from './graphic-pixels'
import { flowSmallPanels } from './gallery'
import { readableMetricTables } from './metric-tables'
import { responsiveLayout } from './responsive'
import { floatLayout } from './float-layout'
import { codeLayout, fitIdentifierLists } from './code-layout'
import { localizePanelLabels, localizeTableHeaders, translateTableLabel } from './table-label'

/**
 * 中文 preamble 注入与冲突宏包处理。
 *
 * 顺序是硬约束：ctex 必须紧跟 \documentclass，否则 fancyhdr/titlesec/hyperref
 * 里出现的 \songti 会 Undefined control sequence。
 */

export interface PreambleResult {
  tex: string
  /** 是否成功注入中文支持 */
  injected: boolean
  /** 处理说明，展示给用户 */
  notes: string[]
}

/** 在 xelatex 下必须剥掉的宏包（保留会直接报错或静默失效） */
const DROP_PACKAGES = [
  'inputenc', 'fontenc', 'CJK', 'CJKutf8', 'auto-pst-pdf', 'epstopdf', 'minted',
  'times', 'mathptmx', 'pslatex', 'txfonts', 'pxfonts', 'mathpazo', 'mathpple',
  'fourier', 'kpfonts', 'charter', 'fbb', 'psfig', 'pstricks', 'psfrag',
  'ae', 'aecompl', 'T1enc', 'ucs',
  // 以下为 pdftex/luatex 专用或依赖 shell-escape 的包，xelatex 下必炸
  'axessibility', 'tagpdf', 'pdfx', 'pdfmanagement-testphase', 'svg', 'pst-pdf',
  // tabu 已被 TeX Live / MiKTeX 移除（长期失修），装不上；论文通常只 \usepackage 而不实际使用
  'tabu',
]

const DRIVER_OPTIONS = ['pdftex', 'dvips', 'dvipdfm', 'dvipdfmx', 'xetex', 'luatex']

/** Chinese supplemental fonts are optional on a fresh Windows install.
 * ctex's Windows preset also uses KaiTi and FangSong for styled text. */
export function chineseFontset(platform = process.platform, windowsRoot = process.env.SystemRoot) {
  if (platform !== 'win32' || !windowsRoot) return 'fandol'
  const files = ['simsun.ttc', 'simhei.ttf', 'simkai.ttf', 'simfang.ttf']
  return files.every(name => existsSync(path.join(windowsRoot, 'Fonts', name))) ? 'windows' : 'fandol'
}

// soul's letter-by-letter reconstruction fails on Chinese. Restrict the
// replacement to translated plain spans and preserve the active highlight
// colour. Without the optional XeTeX effect, keep readable breakable text.
export function withChineseHighlight(input: string) {
  const begin = documentStart(input)
  if (begin < 0) return input
  const support = [
    '\\ifdefined\\xeCJKsetup',
    '\\IfFileExists{xeCJKfntef.sty}{\\IfFileExists{ulem.sty}{\\usepackage{xeCJKfntef}}{}}{}',
    '\\fi',
    '\\makeatletter',
    '\\providecommand{\\ArxivZhHighlight}[1]{{\\bfseries #1}}',
    '\\ifdefined\\CJKunderanyline\\ifdefined\\SOUL@hlcolor\\ifdefined\\textcolor',
    '\\renewcommand{\\ArxivZhHighlight}[1]{\\CJKunderanyline{0pt}{\\SOUL@hlcolor{\\rule[-.2em]{1pt}{1.05em}}}{#1}}',
    '\\fi\\fi\\fi',
    '\\ifdefined\\pdfstringdefDisableCommands\\pdfstringdefDisableCommands{\\let\\ArxivZhHighlight\\@firstofone}\\fi',
    '\\makeatother',
  ].join('\n')
  return input.slice(0, begin) + support + '\n' + input.slice(begin)
}

export function injectChinese(input: string): PreambleResult {
  const sand = sanitizePreamble(input)
  const notes = [...sand.notes]
  let tex = sand.tex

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

  // A child file can set pixel-based crop dimensions even when the
  // document itself only contains \input. Define the helper before any
  // image in the preamble, including in documents that load their own ctex.
  if (!visible.includes('\\providecommand{\\ArxivZhGraphicPx}')) {
    const afterClass = dcMatch.index + dcMatch[0].length
    tex = tex.slice(0, afterClass) + graphicPixelSupport(visible) + tex.slice(afterClass)
  }

  // 已有 ctex 就不重复注入
  const already = /^ctex(?:art|book|rep|beamer)$/i.test(dcMatch[2].trim()) || /\\usepackage\s*(\[[^\]]*\])?\s*\{[^}]*\bctex\b[^}]*\}/.test(visible)
  if (already) {
    notes.push('源码已加载 ctex，跳过注入')
    return { tex: withLayout(tex, oldClass), injected: true, notes }
  }

  if (oldClass === 'jss' && !visible.includes('\\ArxivZhJss')) {
    // This branch always loads ctex and fontspec below. Leave manuscripts
    // with their own Chinese setup or custom headings alone.
    const prefix = legacyJssPrefix + (/\\(?:pagestyle|markboth|markright|@oddhead|@evenhead)\b/.test(visible)
      ? '' : legacyJssHeaders)
    tex = tex.slice(0, dcMatch.index) + prefix + tex.slice(dcMatch.index)
    dcMatch.index += prefix.length
    tex = fitJssNotes(tex)
  }

  const fontset = chineseFontset()
  if (process.platform === 'win32' && fontset === 'fandol') {
    notes.push('系统简体中文字体不完整，已改用 TeX 发行版的 Fandol 字体。')
  }
  // fontspec otherwise redeclares the uppercase Greek symbols at
  // begin-document time, after LNCS or the author's math definitions.
  const preserveMath = /^(?:llncs|amsart|amsbook|aa|IEEEtran)$/.test(oldClass) ||
    /\\(?:mathbf|mathsf|mathrm)\s*(?:\{\s*)?\\(?:Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Upsilon|Phi|Psi|Omega|bar|hat|tilde)\b/.test(visible) ||
    /\\usepackage\s*(?:\[[^\]]*\]\s*)?\{[^}]*\bjheppub\b/.test(visible) ||
    // A legacy \rm switches the math family for everything that follows.
    // With fontspec's replacement family, Greek letters then become
    // control-code glyphs in Latin Modern Roman (observed in elsarticle).
    (/\\rm\b/.test(visible) && /\\(?:Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Upsilon|Phi|Psi|Omega)\b/.test(visible)) ||
    /\\(?:renewcommand\*?\s*\{?\s*|def\s*)\\(?:Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Upsilon|Phi|Psi|Omega)\b/.test(visible)
  // REVTeX 4.2 predefines the journal abbreviation \jmp. AASTeX
  // submissions written for 4.1 may use it as an author-defined macro.
  const declaresJmp = /^(?:aastex\d*|revtex4-[12])$/.test(oldClass) &&
    /\\newcommand\*?\s*\{?\s*\\jmp\b/.test(visible.split(/\\begin\s*\{document\}/, 1)[0])
  // newtxtext sets a global .otf extension. Initialize xeCJK's lazy
  // FangSong and optional sans family before fontspec starts looking
  // exclusively for OpenType files. Do not require an extra Windows font.
  const preloadFamilies = fontset === 'windows' && visible.includes('newtxtext') &&
    /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{\s*(?:[\w.-]+\s*,\s*)*newtxtext\s*[,}]/.test(visible.split(/\\begin\s*\{document\}/, 1)[0])
  const injectBlock = [
    ...(declaresJmp ? ['\\let\\jmp\\relax'] : []),
    ...(preserveMath ? ['\\PassOptionsToPackage{no-math}{fontspec}'] : []),
    '\\usepackage[UTF8,fontset=' + fontset + ',scheme=plain]{ctex}',
    ...(process.platform === 'win32' && !visible.includes('\\setmonofont') ?
      ['\\IfFontExistsTF{Consolas}{\\setmonofont{Consolas}[Scale=MatchLowercase]}{}'] : []),
    ...(preloadFamilies ? [
      '\\ifdefined\\XeTeXversion\\begingroup\\ttfamily\\endgroup\\fi',
      '\\ifdefined\\XeTeXversion\\IfFontExistsTF{Microsoft YaHei}{\\begingroup\\sffamily\\endgroup}{}\\fi',
    ] : []),
    '\\ctexset{linestretch=1.3}',
    // \xeCJKsetup 只在 xetex 引擎下存在；lualatex 回退时不能无条件调用
    '\\ifdefined\\xeCJKsetup\\xeCJKsetup{CJKmath=true,CJKecglue={\\hskip 0.25em plus 0.08em minus 0.05em}}\\fi',
  ].join('\n')

  const insertAt = dcMatch.index + dcMatch[0].length
  tex = tex.slice(0, insertAt) + '\n' + injectBlock + '\n' + tex.slice(insertAt)
  notes.push('已注入 ctex（fontset=' + fontset + ', scheme=plain）')

  // hyperref 相关设置必须在它加载之后；顺便把 ctex 不自动汉化的 abstractname 改掉
  const hasHyperref = /\\usepackage\s*(\[[^\]]*\])?\s*\{[^}]*hyperref[^}]*\}/.test(visible)
  const parts: string[] = []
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
      const face = font.startsWith('sub') ? '' : '\\heiti'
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
  // An author may use U+223C in a URL. The Latin text font often lacks
  // that glyph. Change only url.sty's rendering, never the link target.
  if (visible.includes('∼') && !visible.includes('\\UrlSpecials') &&
      /\\(?:url|nolinkurl)\s*\{[^{}\r\n]*∼[^{}\r\n]*\}/.test(visible)) {
    parts.push('\\ifdefined\\XeTeXversion\\ifdefined\\UrlSpecials' +
      '\\@ifpackageloaded{url}{\\@ifpackageloaded{unicode-math}{}{\\g@addto@macro\\UrlSpecials{\\do∼{\\mathord{\\sim}}}}}{}\\fi\\fi')
    notes.push('网址中的数学波浪号 ∼ 保留原字符，链接地址不变。')
  }
  // scheme=plain 下 ctex 不会重命名 abstractname，这里补上；用 \@ifundefined 防止类里没定义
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
    tex = tex.slice(0, begin) + hook + '\n' + tex.slice(begin)
  } else {
    tex += `\n${hook}\n`
    notes.push('源码没有 \\begin{document}，已追加')
  }

  return { tex: withLayout(tex, oldClass), injected: true, notes }
}

// The 2016 SIAM class bypasses modern counter hooks and takes a dvips
// branch on XeTeX. Match its precise date and obsolete counter definition
// before hyperref captures it. Keep the class and all label checks intact.
const legacySiamPrefix = String.raw`\makeatletter
\ifdefined\XeTeXversion\ifdefined\AddToHookNext\ifdefined\disable@package@load\ifdefined\@kernel@refstepcounter
\let\ArxivZhSiamStep\refstepcounter
\def\ArxivZhSiamLegacy#1{\stepcounter{#1}\protected@edef\@currentlabel{\csname p@#1\endcsname\csname the#1\endcsname}}
\AddToHookNext{package/hyperref/before}{%
  \@ifclasslater{siamart1116}{2016/11/15}{\@ifclasslater{siamart1116}{2016/11/16}{}{%
    \ifx\ArxivZhSiamLegacy\refstepcounter
      \let\refstepcounter\ArxivZhSiamStep
      \ifdefined\@nohypdvipstrue\@nohypdvipstrue\fi
      \@ifundefined{@pkg-disable@breakurl.sty}{%
        \disable@package@load{breakurl}{}%
        \AddToHookNext{class/siamart1116/after}{\reenable@package@load{breakurl}}}{}%
      \AddToHookNext{package/graphicx/after}{\let\ArxivZhSiamExt\Gin@extensions}%
      \AddToHookNext{class/siamart1116/after}{%
        \def\ArxivZhSiamEps{.eps}%
        \ifdefined\ArxivZhSiamExt\ifx\Gin@extensions\ArxivZhSiamEps\let\Gin@extensions\ArxivZhSiamExt\fi\fi}%
    \fi}}{}}
\fi\fi\fi\fi
\makeatother
`

// JSS 3.0 requires ae in a fixed list immediately after loading article.
// Intercept only that one request and restore the loader before it runs.
// Keep fontenc and the author's subsequent font choices. XeTeX with
// fontspec uses TU, so the old virtual T1 font package is unnecessary.
const legacyJssPrefix = String.raw`\makeatletter
\ifdefined\XeTeXversion\ifdefined\AddToHookNext
\def\ArxivZhJssList{graphicx,color,ae,fancyvrb}
\def\ArxivZhJssSelect#1{%
  \def\ArxivZhJssArgs{#1}%
  \ifx\ArxivZhJssArgs\ArxivZhJssList
    \let\ArxivZhJssModern\@empty
    \def\ArxivZhJssArgs{graphicx,color,fancyvrb}%
  \fi
  \expandafter\RequirePackage\expandafter{\ArxivZhJssArgs}}
\def\ArxivZhJssOnce{%
  \let\RequirePackage\ArxivZhJssPackage
  \@ifnextchar\bgroup{\ArxivZhJssSelect}{\RequirePackage}}
\AddToHookNext{class/article/after}{%
  \@ifclasslater{jss}{2015/09/01}{\@ifclasslater{jss}{2015/09/02}{}{%
    \let\ArxivZhJssPackage\RequirePackage\let\RequirePackage\ArxivZhJssOnce
    \AddToHookNext{class/jss/after}{\ifx\RequirePackage\ArxivZhJssOnce\let\RequirePackage\ArxivZhJssPackage\fi}}}{}}
\def\ArxivZhJssWidth{\def\TPT@hsize{\hsize\linewidth\@parboxrestore}}
\def\ArxivZhJssNotes{%
  \ifdefined\ArxivZhJssModern\ifdefined\TPT@hsize
    \begingroup\edef\ArxivZhJssLimit{\the\linewidth}\TPT@hsize
    \ifdim\hsize>\ArxivZhJssLimit\relax\aftergroup\ArxivZhJssWidth\fi\endgroup
  \fi\fi}
\fi\fi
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

/** Local classes and packages are loaded before ctex. They may request
 * pdfTeX primitives that neither XeTeX nor newer LuaTeX provides. Guard
 * only literal standalone calls, without defining dummy primitives (which
 * would change the result of engine detection in third-party packages). */
export function guardEngineCommands(text: string) {
  if (!/\\(?:pdf|DisableLigatures)/.test(text)) return text
  const visible = visibleSource(text)
  const instruction = /^([ \t]*)(\\(?:(pdf(?:output|minorversion|compresslevel|objcompresslevel|decimaldigits|gentounicode|suppresswarningpagegroup|inclusioncopyfonts))\b[ \t]*=?[ \t]*[+-]?\d{1,6}(?:[ \t]*\\relax)?|(pdfmap(?:line|file))[ \t]*\{[^\\{}#%\r\n]{0,512}\}|DisableLigatures(?:[ \t]*\[[^\[\]\\%#{}\r\n]{0,80}\])?[ \t]*\{[^\\{}#%\r\n]{0,180}\}))(?=[ \t]*(?:%[^\r\n]*)?\r?$)/gm
  return text.replace(instruction, (raw, pad, call, assignment, map, index: number) => {
    if (!visible.startsWith(raw, index)) return raw
    const prefix = assignment || map ? '\\ifdefined\\' + (assignment || map) : '\\ifdefined\\XeTeXversion\\else'
    return pad + prefix + call + (assignment ? '\\relax' : '') + '\\fi'
  })
}

export function localizeStyle(tex: string): string {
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
  // In older classes \ifpdf is true in LuaTeX even though the primitives
  // have lost the pdf prefix. Only handle simple page-size assignments.
  style = style.replace(/^([ \t]*)\\pdf(page(?:width|height))\s*=\s*(\d*\.?\d+(?:in|cm|mm|pt|bp))(?=[ \t]*%|[ \t]*$)/gm,
    (_, pad, dim, size) => pad + '\\ifdefined\\pdf' + dim + '\\pdf' + dim + '=' + size +
      '\\relax\\else\\ifdefined\\' + dim + '\\' + dim + '=' + size + '\\relax\\fi\\fi')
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
  return guardEngineCommands(balanceHeader(style))
}

// microtype's "activate" also enables font expansion, which XeTeX
// rejects. Forward the original static options first: passing the override
// before an explicit [activate=...] lets the later option turn it back on.
const disableXeExpansion = '\\ifdefined\\XeTeXversion\\PassOptionsToPackage{expansion=false}{microtype}\\fi'

function asksForExpansion(options: string) {
  if (!/^[a-zA-Z0-9=,_.{}\s-]+$/.test(options)) return false
  const flat = options.replace(/\{([^{}]*)\}/g, (_, value: string) => value.replaceAll(',', ' '))
  if (/[{}]/.test(flat)) return false
  let active = false
  for (const item of flat.split(',')) {
    const explicit = /^(?:activate|expansion)(?:\s*=\s*(true|false)(?:\s+.*)?)?$/.exec(item.trim())
    if (explicit) active = explicit[1] !== 'false'
  }
  return active
}

/**
 * 只做"让 xelatex 能跑"的清洗，不注入 ctex。
 * 需要对**所有** tex 文件执行 —— 不少论文把 \usepackage 和 \pdfminorversion
 * 写在 \input 进来的子文件里，只清洗主文件会漏。
 */
export function sanitizePreamble(input: string, amsInMain = false): PreambleResult {
  const notes: string[] = []
  const normalized = input.replace(/\r\n/g, '\n')
  const readable = flowSmallPanels(normalized)
  if (readable !== normalized) notes.push('密集子图中的小字已放大，保留原图和编号并分为续图。')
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
    if (tex.includes('\\AddToHookNext{env/jinput/begin}')) notes.push('超长代码框已局部收紧行距，保留字号和原始代码。')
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

  // pdfTeX's document metadata primitive is unavailable to XeTeX.
  // Only convert literal properties. Never execute metadata as TeX.
  if (tex.includes('\\pdfinfo')) {
    const active = visibleSource(tex)
    const edits: { start: number; end: number; text: string }[] = []
    const directive = /(?<!\\)\\pdfinfo\s*(?=\{)/g
    for (let m; (m = directive.exec(active));) {
      const group = readBraceGroup(active, directive.lastIndex)
      if (!group || active[group.ce] !== '}') break
      directive.lastIndex = group.end
      const value = active.slice(group.cs, group.ce)
      if (!/^\s*\/[A-Za-z]/.test(value)) continue
      const fields = [...value.matchAll(/\/(Title|Author|Subject|Keywords)\s*\(([\p{L}\p{N} .,:;!+'?–—-]{1,256})\)/gu)]
        .map(field => 'pdf' + field[1].toLowerCase() + '={' + field[2] + '}')
      const setup = fields.length ? '\\ifdefined\\hypersetup\\hypersetup{' + fields.join(',') + '}\\fi' : ''
      const lines = (tex.slice(m.index, group.end).match(/\n/g) ?? []).join('')
      edits.push({ start: m.index, end: group.end, text: setup + lines })
    }
    for (const edit of edits.reverse()) tex = tex.slice(0, edit.start) + edit.text + tex.slice(edit.end)
    if (edits.length) notes.push('已适配 pdfTeX 文档属性，复杂的自定义属性可能省略。')
  }
  if (tex.includes('\\captionsetup')) {
    const active = visibleSource(tex)
    tex = tex.replace(/(?<!\\)\\captionsetup\s*\[\s*(table|figure)\s*\]\s*\{\s*name\s*=\s*(Table|Figure)\s*\}/g,
      (raw, type, label, at) => active.startsWith(raw, at) && type === label.toLowerCase()
        ? raw.replace(label, type === 'table' ? '表' : '图') : raw)
  }
  // Removing inputenc also removes its \DeclareUnicodeCharacter. Use a
  // native active character for literal non-ASCII code points on XeTeX
  // and LuaTeX. Leave the replacement argument untouched, including any
  // nested groups. A user-supplied command definition takes precedence.
  if (tex.includes('\\DeclareUnicodeCharacter')) {
    const active = visibleSource(tex)
    if (!/\\(?:def|newcommand|providecommand|renewcommand)\s*\{?\s*\\DeclareUnicodeCharacter\b/.test(active)) {
      const changed = tex.replace(/(?<!\\)\\DeclareUnicodeCharacter\s*\{\s*([\da-fA-F]{2,6})\s*\}\s*(?=\{)/g,
        (raw, hex: string, at: number) => {
          const cp = parseInt(hex, 16)
          if (!active.startsWith(raw, at) || cp < 128 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return raw
          const value = '"' + hex.toUpperCase()
          return '\\catcode' + value + '=\\active\\begingroup\\lccode`\\~=' + value +
            '\\relax' + (raw.match(/\n/g) ?? []).join('') + '\\lowercase{\\endgroup\\protected\\def~}'
        })
      if (changed !== tex) notes.push('已保留原稿为 Unicode 字符指定的替换内容。')
      tex = changed
    }
  }
  // 1) 剥掉冲突宏包与驱动选项
  // The build does not invoke an external EPS converter. Do not leave an
  // orphaned update directive after removing epstopdf on XeLaTeX.
  if (tex.includes('\\epstopdfsetup')) {
    const active = visibleSource(tex)
    tex = tex.replace(/(?<!\\)\\epstopdfsetup\s*\{\s*update(?:\s*=\s*(?:true|false))?\s*\}/g,
      (raw, index) => {
        if (!active.startsWith(raw, index)) return raw
        notes.push('已跳过旧版 EPS 自动更新设置，图片沿用源码包中的文件。')
        return raw.replace(/[^\n]/g, ' ')
      })
  }
  // XeTeX does not implement pdfTeX's px unit. Restrict the conversion
  // to explicit spacing and graphic dimensions, never CSS snippets or prose.
  if (tex.includes('px')) {
    const active = visibleSource(tex)
    const adjusted = tex.replace(/(?<!\\)\\(?:[hv]space\*?|addvspace)\s*\{\s*[+-]?(?:\d+\.?\d*|\.\d+)\s*px\s*\}/g,
      (raw, index) => active.startsWith(raw, index) ? raw.replace('px', 'bp') : raw)
    if (tex !== adjusted) notes.push('已将旧版 pdfTeX 的 px 间距转换为 XeTeX 可读取的 bp。')
    tex = graphicPixels(adjusted)
    if (tex !== adjusted) notes.push('已适配图片尺寸和裁剪参数中的 px 单位，保留 LuaTeX 的原始比例。')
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
  if (tex.includes('microtype') && tex.includes('\\PassOptionsToPackage')) {
    const active = visibleSource(tex)
    tex = tex.replace(/\\PassOptionsToPackage\s*\{((?:[^{}]|\{[^{}]*\})*)\}\s*\{microtype\}/g, (raw, opts, i) => {
      if (!active.startsWith(raw, i) || !asksForExpansion(opts) || tex.startsWith(disableXeExpansion, i + raw.length)) return raw
      notes.push('XeLaTeX 不支持 microtype 字宽扩展，已在编译副本中关闭该选项。')
      return raw + disableXeExpansion
    })
  }
  const packages = visibleSource(tex)
  // XeTeX cannot look up native glyphs in the legacy 8-bit Times fonts
  // loaded by older CVPR/ICCV styles. Keep microtype's other features.
  const beforeBody = packages.split(/\\begin\s*\{document\}/, 1)[0]
  const legacyTimes = /\\(?:usepackage|RequirePackage|documentclass)\s*(?:\[[^\]]*\]\s*)?\{(?:[^},]+,)*\s*(?:cvpr|iccv|times)\s*[,}]/.test(beforeBody)
  const classAt = beforeBody.search(/\\documentclass\b/)
  const microtypeOptions = /\\(?:PassOptionsToPackage\s*\{((?:[^{}]|\{[^{}]*\})*)\}|(?:usepackage|RequirePackage)\s*\[([^\]]*)\])\s*\{(?:[^},]+,)*\s*microtype\s*[,}]/g
  const passedProtrusion = legacyTimes && [...beforeBody.matchAll(microtypeOptions)].some(m =>
    /\b(?:protrusion|activate)\b/.test(m[1] ?? m[2]))
  const disableProtrusion = '\\PassOptionsToPackage{protrusion=false}{microtype}'
  let earlyMicrotype = false
  const commentPackage = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{(?:[^},]+,)*\s*(?:verbatim|comment)\s*[,}]/.exec(packages)
  const explicitPrefix = /\\PassOptionsToPackage\s*\{[^{}]*\bcommandnameprefix\s*=[^{}]*\}\s*\{changes\}/.test(packages)
  const todo = /\\usepackage\s*\[([^\[\]{}]{1,360})\]\s*\{todonotes\}/.exec(packages)
  const modernSubfigures = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{[^}]*\b(?:subcaption|subfig)\b[^}]*\}/.test(packages)
  tex = tex.replace(
    /\\(usepackage|RequirePackage)\s*(\[[^\]]*\])?\s*\{([^}]+)\}/g,
    (whole, command: string, opt: string | undefined, names: string, index: number) => {
      if (packages[index] !== '\\') return whole
      const list = visibleSource(names).split(',').map((s) => s.trim()).filter(Boolean)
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
          notes.push(`已注释冲突宏包 \\usepackage{${n}}`)
          changed = true
          continue
        }
        kept.push(n)
      }
      // 原稿可能在表格或子文件里用 CJK 环境包住中文。ctex 已负责排字，保留分组并消费旧参数。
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
      if (legacyTimes && index < beforeBody.length && kept.includes('microtype') && !passedProtrusion &&
          !earlyMicrotype && !/\b(?:protrusion|activate)\b/.test(o)) {
        // Another style or the class itself can require microtype first.
        // A late option on the author's second import has no effect.
        if (classAt >= 0 && index > classAt) earlyMicrotype = true
        else prefix = disableProtrusion
        notes.push('旧版 Times 字体与 XeLaTeX 的字符悬挂功能不兼容，已关闭该功能。')
      }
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
      if (kept.length === 1 && kept[0] === 'microtype' && asksForExpansion(o.slice(1, -1))) {
        notes.push('XeLaTeX 不支持 microtype 字宽扩展，已保留其他设置及 LuaLaTeX 原选项。')
        return prefix + '\\PassOptionsToPackage{' + o.slice(1, -1) + '}{microtype}' +
          disableXeExpansion + '\\' + command + '{microtype}'
      }
      if (!changed) return prefix + whole
      return prefix + `\\${command}${o}{${kept.join(',')}}${cjkEnvironments}${code}`
    },
  )
  if (earlyMicrotype) {
    const at = visibleSource(tex).search(/\\documentclass\b/)
    if (at >= 0) tex = tex.slice(0, at) + '\\ifdefined\\XeTeXversion' + disableProtrusion + '\\fi' + tex.slice(at)
  }

  // Do not comment out a class or package that shares the same line as
  // a driver assignment. A newline here would change source locations.
  const preamble = visibleSource(tex)
  tex = tex.replace(/^([ \t]*)(\\(pdf(?:output|minorversion|compresslevel|objcompresslevel))\b[ \t]*=?[ \t]*[+-]?\d{1,6})(?=[ \t]*\\(?:documentclass|RequirePackage|usepackage|LoadClass|ProvidesClass)\b)/gm,
    (raw, indent, call, name, at) => preamble.startsWith(raw, at)
      ? indent + '\\ifdefined\\' + name + call + '\\relax\\fi' : raw)
  // 2) 注释掉 pdftex 专用原语赋值（\pdfminorversion=4 之类，xetex 里根本不存在）
  const primitives = visibleSource(tex)
  tex = tex.replace(/^[ \t]*\\(pdf[a-zA-Z]+)[ \t]*=[^\n]*/gm, (line, _, index: number) => {
    if (primitives[index + line.indexOf('\\')] !== '\\') return line
    notes.push(`已注释 pdftex 专用原语 ${line.trim().slice(0, 30)}`)
    return `% [xelatex] ${line.trim()}`
  })

  tex = fitCustomPageSizes(guardEngineCommands(tex), notes)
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
