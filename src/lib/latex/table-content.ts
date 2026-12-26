import { argumentStart, readBraceGroup, readOptional, visibleSource } from './lex'

// A response can look exactly like a declarative sentence. Use the table
// header too, without suppressing ordinary discussion of prompts in prose.
const promptExample = /\b(?:response\s+format(?:ting)?\s+prompts?|(?:normal|ambiguous|formatting)\s+prompt|visual\s+input\s+example)\b|\b(?:prompt|user|assistant|system)\s*\}?\s*:/i

/** Inspect a scaled table only if it is the complete contents of the
 * box. Graphics, arbitrary macros and composite layouts remain opaque. */
export function readScaledTable(src: string, name: string, end: number) {
  if (name !== 'scalebox' && name !== 'resizebox') return
  if (!Number.isSafeInteger(end) || end < 0 || end >= src.length) return
  const s = src.slice(end, end + 65536)
  let at = argumentStart(s, name === 'resizebox' && s[0] === '*' ? 1 : 0)
  for (let n = 0; n < (name === 'resizebox' ? 2 : 1); n++) {
    const size = readBraceGroup(s, at)
    if (!size || s[size.ce] !== '}' || size.ce - size.cs > 128) return
    const dimension = s.slice(size.cs, size.ce).trim()
    if (!dimension || /[#&]/.test(dimension)) return
    at = argumentStart(s, size.end)
  }
  if (name === 'scalebox' && s[at] === '[') {
    const height = readOptional(s, at)
    if (!height) return
    at = argumentStart(s, height)
  }
  if (s[at] !== '{' || !s.startsWith('\\begin', argumentStart(s, at + 1))) return
  const body = readBraceGroup(s, at)
  if (!body || s[body.ce] !== '}') return
  const content = visibleSource(s.slice(body.cs, body.ce)).trim()
  const table = /^\\begin\s*\{(tabular[x*]?)\}([\s\S]*)\\end\s*\{\1\}$/.exec(content)
  if (!table || /#\d|\\(?:begin|end|def|newcommand|input|include|includegraphics)\b/.test(table[2]) ||
      promptExample.test(table[2])) return
  return { cs: end + body.cs, ce: end + body.ce, end: end + body.end }
}

/** Inspect prose only. These substitutions never enter the source or the
 * model payload. The normal scanner still protects inline maths and keys. */
export function isExplanatoryCell(body: string) {
  if (body.length > 6144 || (body.length < 16 && !/^\s*(?:\.{3}|…)/.test(body))) return false
  if (/\\\\|\\(?:begin|end|item|par|newline|verb|verbinput|lstinline|mintinline|texttt|ttfamily|tt|input|def|let|ding)\b|#\d/.test(body)) return false
  // A row identifier separated from prose by an explicit space belongs
  // to the table. Classify the words following it, not the TeX spacing.
  const tagged = /^[A-Z]\\[;,]\s+(?=[A-Z][a-z])/.test(body)
  let text = (tagged ? body.replace(/^[A-Z]\\[;,]\s+/, '') : body)
    .replace(/\\(?:cite(?:t|p|alt|alp|num|author|year)?|[Cc]ref|(?:auto|eq|page)?ref)\*?(?:\s*\[[^\]\n]{0,120}\]){0,2}\s*\{[^{}\n]{1,512}\}/g, ' ')
    .replace(/\\url\{https?:\/\/[^\s{}]{1,512}\}/g, ' ')
    .replace(/\\[$#%&]/g, ' ')
    .replace(/\$[^$\n]{1,512}\$|\\\([^$\n]{1,512}?\\\)/g, ' ')
    .replace(/\\(?:emph|text(?:bf|it|rm|normal|sf|up|sl))\b(?=\s*\{)/g, ' ')
    .replace(/\\(?:it|bf|rm|sf|em|bfseries|itshape|normalfont|small|footnotesize|scriptsize|normalsize)\b/g, ' ')
  // A long footnote may name the same model several times through a
  // bare paper-specific macro. Leave unknown commands with arguments out.
  if (text.length > 180) {
    const names = text.match(/\\[A-Za-z@]+/g)
    if (names && names.length >= 2 && names.every(n => n === names[0]) &&
        /^\\[A-Za-z]{2,32}$/.test(names[0]) && !/\\[A-Za-z@]+\s*[\[{]/.test(text)) {
      text = text.replace(/\\[A-Za-z@]+/g, ' ')
    }
  }
  // A sentence continued from the header can be a very short phrase.
  // Restrict the exception to a literal ellipsis and a grammatical verb.
  const phrase = /^\s*(?:\.{3}|…)\s+(?:is|are|has|have)\s+[a-z][a-z-]*(?:\s+[a-z][A-Za-z-]*){0,6}(?:\s*\(([^()]{1,120})\))?[.,]?\s*$/.exec(text)
  if (phrase) {
    if (!phrase[1] || /^[~\s=.,+\d-]+$/.test(phrase[1])) return true
    const measures = phrase[1].split(',')
    if (measures.length <= 3 && measures.every(x =>
      /^\s*\d+(?:\.\d+)?[\s~]+(?:atoms?|molecules?|amu|Da|kDa|GHz|MHz|kHz|Hz|nm|mm|cm|ms|kg|K)\s*$/.test(x))) return true
  }
  if (/[\\$%#&_^=+<>`?]|https?:\/\/|\b\w+\.\w+\(|\b\w+\/\w+\/\w+/.test(text)) return false
  text = text.replace(/[{}~\s]+/g, ' ').trim()
  if (/^(?:def|class|function|import|assert|print|return|const|let|var)\b/.test(text)) return false
  if (promptExample.test(text) || /\b(?:question|answer|instruction|response|input|output|task)\s*:/i.test(text) ||
      /^(?:please|you|your|ignore|write|rewrite|create|generate|respond|explain|describe|classify|translate|summarize|answer|provide|tell me|give me|act as|given the)\b/i.test(text)) return false
  const words = text.match(/[A-Za-z]{2,}(?:-[A-Za-z]+)*/g) ?? []
  if (words.length < (tagged ? 4 : 5) ||
      words.filter(w => /^[a-z]{2}/.test(w)).length < (tagged ? 2 : 3)) return false
  // Short strings of technical terms often identify a model configuration.
  return (tagged && words.length >= 6) || words.length >= 8 || /[.;]|\b(?:the|an?|we|our|only|of|for|in|on|to|at|from|by|with|than|as|and|or|is|are|was|were|after|before|during|between|without)\b/i.test(text)
}

/** Return offsets of the third argument only. Never expose the span,
 * column template, row width, optional alignment or vertical spacing.
 * Limit lookahead so repeated malformed cells cannot rescan a whole file. */
export function readSpanningCell(src: string, name: string, end: number) {
  if (name !== 'multirow' && name !== 'multicolumn') return
  if (!Number.isSafeInteger(end) || end < 0 || end >= src.length) return
  const s = src.slice(end, end + 6144)
  let at = argumentStart(s, 0)
  for (let n = 0; n < 3; n++) {
    // \multirow[vpos]{nrows}[bigstruts]{width}[vmove]{text}
    if (name === 'multirow' && s[at] === '[') {
      const next = readOptional(s, at)
      if (next === null) return
      at = argumentStart(s, next)
    }
    const group = readBraceGroup(s, at)
    if (!group || s[group.ce] !== '}') return
    const value = s.slice(group.cs, group.ce)
    if (n === 0) {
      const span = value.trim()
      const count = name === 'multirow' ? /^-?\d{1,4}(?:\.\d{1,4})?$/ : /^\d{1,4}$/
      if (!count.test(span) || Math.abs(Number(span)) <= 1) return
    } else if (n === 1) {
      if (!value.trim() || /#|\\(?:begin|end|def|input)\b/.test(value)) return
    } else {
      if (!isExplanatoryCell(value)) return
      // Nonbreaking spaces around a table note are indentation. Keep
      // them outside the segment so restoring prose cannot print a tilde.
      let { cs, ce } = group
      while (cs < ce && /[~\s]/.test(s[cs])) cs++
      while (cs < ce && /[~\s]/.test(s[ce - 1])) ce--
      return { cs: end + cs, ce: end + ce, end: end + group.end }
    }
    at = argumentStart(s, group.end)
  }
}
