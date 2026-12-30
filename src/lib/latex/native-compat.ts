import { documentStart, visibleSource } from './lex'

// thm-autoref calls \\@counteralias before the kernel creates a new linked
// theorem counter. A second self-alias must not reset its parent's number.
const theoremAliases = String.raw`\makeatletter
\ifdefined\newcounteralias
\AddToHook{package/thm-autoref/after}{%
  \let\ArxivZhCounterAlias\newcounteralias
  \def\newcounteralias#1#2{%
    \edef\az@ctrname{#1}\edef\az@ctrbase{#2}%
    \ifx\az@ctrname\az@ctrbase
      \ifcsname c@#1\endcsname\else\ArxivZhCounterAlias{#1}{#2}\fi
    \else\ArxivZhCounterAlias{#1}{#2}\fi}}
\fi
\makeatother
`

function urlSymbols(text: string, notes: string[]) {
  if (!/[∼~]/.test(text) || /\\(?:def|let|renewcommand)\s*\{?\\UrlSpecials\b/.test(visibleSource(text))) return text
  const active = visibleSource(text)
  // Keep the literal annotation target. Only the printed glyph uses math
  // mode. Do not retokenize addresses containing URL escapes or TeX code.
  let changed = false
  const out = text.replace(/\\(url|nolinkurl)\{(https?:\/\/[A-Za-z0-9/.~:+?@=∼-]+)\}/g,
    (raw: string, command: string, address: string, offset: number) => {
      if (!active.startsWith(raw, offset)) return raw
      if (!address.includes('∼')) {
        if (!address.includes('~')) return raw
        // OT1 roman fonts map an ASCII tilde to a math relation. Keep
        // the original link command and select a literal glyph locally.
        return '{\\ifdefined\\urlstyle\\urlstyle{tt}\\fi ' + raw + '}'
      }
      changed = true
      const pieces = (name: string) => address.split('∼').map(part => part ? '\\' + name + '{' + part + '}' : '')
        .join('\\ensuremath{\\sim}')
      if (command === 'nolinkurl') return pieces(command)
      return '\\ifdefined\\nolinkurl\\ifdefined\\href\\href{' + address + '}{' + pieces('nolinkurl') +
        '}\\else ' + pieces('nolinkurl') + '\\fi\\else ' + pieces('url') + '\\fi'
    })
  if (changed) notes.push('已补全网址中的数学波浪号，链接地址不变。')
  return out
}

// Only an isolated contents page is eligible. Measure it with the
// original font first, and keep all author-specified page breaks.
function isolatedContents(body: string) {
  const visible = visibleSource(body)
  const item = /\\tableofcontents\b/.exec(visible)
  if (!item || visible.indexOf('\\tableofcontents', item.index + 1) >= 0) return body
  const before = visible.slice(Math.max(0, item.index - 512), item.index)
  const end = item.index + item[0].length
  if (!/\\(?:newpage|clearpage)\b\s*(?:\{\s*(?:\\hypersetup\s*\{[^{}]*\}\s*)?)?$/.test(before) ||
      !/^\s*\}?\s*\\(?:newpage|clearpage)\b/.test(visible.slice(end, end + 128))) return body
  const command = '\\typeout{AZTOCSTART}\\begingroup\\ifdefined\\ArxivZhCompactToc\\small' +
    '\\ifdim\\parskip>2pt\\relax\\setlength{\\parskip}{2pt}\\fi\\fi' +
    '\\tableofcontents\\par\\endgroup\\typeout{AZTOCEND:\\number\\pagetotal:\\number\\textheight}'
  return body.slice(0, item.index) + command + body.slice(end)
}

// A forced break before an appendix can strand the final line on its own
// page. For plain Chinese paragraphs let TeX use a little of the existing
// leading, only if needed. Never enlarge the page into the footer.
function closingParagraph(body: string) {
  if (!/\\(?:appendix|bibliographystyle|bibliography)\b/.test(body)) return body
  const visible = visibleSource(body)
  const breaks = /\\(?:newpage|clearpage)\b\s*\\(?:appendix|bibliographystyle|bibliography)\b/g
  let out = '', cursor = 0
  for (const item of visible.matchAll(breaks)) {
    const end = item.index
    const start = Math.max(cursor, end - 640)
    const prefix = body.slice(start, end).trimEnd()
    const split = prefix.search(/\n[ \t]*\r?\n[^\n]*$/)
    if (split < 0) continue
    const text = prefix.slice(split).trim()
    if (text.length < 60 || text.length > 480 || /[\\{}$%&#_^~]/.test(text) || !/[\u4e00-\u9fff]/.test(text)) continue
    const at = start + prefix.length - text.length
    if (!visible.startsWith(text, at)) continue
    out += body.slice(cursor, at) + '\\begingroup\\widowpenalty=10000\\relax ' +
      '\\ifdim\\baselineskip>1.25em\\relax\\baselineskip=\\glueexpr\\baselineskip+0pt minus .04\\baselineskip\\relax\\fi ' +
      text + '\\par\\endgroup'
    cursor = at + text.length
  }
  return out + body.slice(cursor)
}

export function nativeCompatibility(text: string, notes: string[]) {
  const active = visibleSource(text)
  const start = documentStart(text)
  if (start < 0) return text
  const preamble = active.slice(0, start)
  const at = preamble.search(/\\documentclass\b/)
  if (at < 0) return text
  let early = '', late = ''
  if (/\bthmtools\b/.test(preamble) && !preamble.includes('\\ArxivZhCounterAlias')) early += theoremAliases
  // Keep the text block fixed. The journal's logo and rule need a
  // taller header than the 5.1pt reserved in some releases of ieeetj.
  if (/\\documentclass\s*(?:\[[^\]]*\]\s*)?\{ieeetj\}/.test(preamble) &&
      !preamble.includes('\\headheight')) {
    late += '\\AtBeginDocument{\\ifdim\\headheight<20pt\\ifdim\\headsep>24pt' +
      '\\addtolength{\\headheight}{14pt}\\addtolength{\\headsep}{-14pt}\\fi\\fi}\n'
  }
  // The parfill option reserves the last three em of every paragraph.
  // Let long references use that space without changing the main prose.
  if (/\\usepackage\s*\[[^\]]*\bparfill\b[^\]]*\]\s*\{parskip\}/.test(preamble) &&
      /\bbiblatex\b/.test(preamble) && !preamble.includes('\\AtBeginBibliography')) {
    late += '\\ifdefined\\AtBeginBibliography\\AtBeginBibliography{\\parfillskip=0pt plus 1fil\\relax' +
      '\\rightskip=0pt plus 1.2em\\relax}\\fi\n'
  }
  // With upquote, listings requests a straight quote in a typewriter
  // font. OT1 has this glyph in the typewriter slot, not the roman one.
  if (/\bupquote\b/.test(preamble) && /\blistings\b/.test(preamble) &&
      !preamble.includes('OT1\\string\\textquotedbl')) {
    late += '\\makeatletter\\@ifundefined{OT1\\string\\textquotedbl}' +
      '{\\DeclareTextCommand{\\textquotedbl}{OT1}{{\\ttfamily\\char34\\relax}}}{}\\makeatother\n'
  }
  // Some old LNCS classes define \url as plain text, preventing breaks
  // even at slashes. Use the author's configuration when one exists.
  if (/\\documentclass\s*(?:\[[^\]]*\])?\s*\{llncs\}/.test(preamble) &&
      /\\url\{https?:\/\/[^\n{}]{24,}\}/.test(active) &&
      !/\\(?:def|let|(?:re)?newcommand)\s*\{?\\url\b|\\(?:usepackage|RequirePackage)[^\n]*\b(?:url|xurl|hyperref)\b/.test(preamble)) {
    late += '\\ifdefined\\url\\else\\IfFileExists{xurl.sty}{\\usepackage{xurl}}{\\usepackage{url}}\\fi\n'
  }
  // A local math style can redefine \v as a vector delimiter. Preserve
  // the kernel's caron for Unicode names while leaving all formulas intact.
  if (/[šŠčČžŽřŘěĚňŇ]/.test(active) && !preamble.includes('\\ArxivZhCaron')) {
    early += '\\let\\ArxivZhCaron\\v\n'
    const declarations = [...'šŠčČžŽřŘěĚňŇ'].filter(c => active.includes(c)).map(c =>
      '\\DeclareUnicodeCharacter{' + c.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase() +
      '}{\\ArxivZhCaron{' + c.normalize('NFD')[0] + '}}').join('')
    late += '\\ifx\\v\\ArxivZhCaron\\else ' + declarations + '\\fi\n'
  }
  const article = /\\documentclass\s*(?:\[[^\]]*\])?\s*\{article\}/.test(preamble)
  const urls = urlSymbols(text.slice(start), notes)
  const body = article ? closingParagraph(urls) : urls
  const fitContents = article &&
    !/\\(?:let|def|renewcommand)\s*\{?\\tableofcontents\b/.test(preamble) && body.includes('\\tableofcontents')
  return text.slice(0, at) + early + text.slice(at, start) + late + (fitContents ? isolatedContents(body) : body)
}
