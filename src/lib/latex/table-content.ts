import { argumentStart, readBraceGroup, readOptional, visibleSource } from './lex'

// A response can look exactly like a declarative sentence. Use the table
// header too, without suppressing ordinary discussion of prompts in prose.
const promptExample = /\b(?:response\s+format(?:ting)?\s+prompts?|(?:normal|ambiguous|formatting)\s+prompt|visual\s+input\s+example)\b|\b(?:prompt|user|assistant|system)\s*\}?\s*:/i
const reference = /\\(?:cite(?:t|p|alt|alp|num|author|year)?|[Cc]ref|(?:auto|eq|page)?ref)\*?(?:\s*\[[^\]\n]{0,120}\]){0,2}\s*\{[^{}\n]{1,512}\}/g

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
  if (s[at] !== '{') return
  // Some papers select spacing and type size *inside* the scaled box.
  // Skip a bounded sequence of declarations with literal dimensions. Never
  // pass those parameters or the surrounding box to the prose scanner.
  const fill = /\\(?:(?:centering|footnotesize|small|scriptsize|tiny)\b|tablestyle\s*\{\s*(?:\d{1,3}(?:\.\d{1,3})?|\.\d{1,3})(?:pt|em|ex|mm)\s*\}\s*\{\s*(?:\d{1,2}(?:\.\d{1,3})?|\.\d{1,3})\s*\})/y
  let tableAt = argumentStart(s, at + 1)
  for (let i = 0; i < 6; i++) {
    fill.lastIndex = tableAt
    if (!fill.test(s)) break
    tableAt = argumentStart(s, fill.lastIndex)
  }
  if (!s.startsWith('\\begin', tableAt)) return
  const body = readBraceGroup(s, at)
  if (!body || s[body.ce] !== '}') return
  const content = visibleSource(s.slice(tableAt, body.ce)).trim()
  const table = /^\\begin\s*\{(tabular[x*]?)\}([\s\S]*)\\end\s*\{\1\}$/.exec(content)
  if (!table || /#\d|\\(?:begin|end|def|newcommand|input|include|includegraphics)\b/.test(table[2]) ||
      promptExample.test(table[2])) return
  return { cs: end + tableAt, ce: end + body.ce, end: end + body.end }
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
    .replace(reference, ' ')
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

// A full-width note can be a single paragraph box. Unwrap only that box,
// keeping alignment, dimensions, font declarations and outer braces exact.
function paragraphNote(s: string, cs: number, ce: number) {
  let at = argumentStart(s, cs)
  if (!s.startsWith('\\parbox', at)) return
  at = argumentStart(s, at + '\\parbox'.length)
  const dimension = /^(?:(?:\d*\.?\d+)?\\(?:line|text|column)width|\d*\.?\d+(?:cm|mm|pt|in|em|ex))$/
  for (let n = 0; n < 3 && s[at] === '['; n++) {
    const next = readOptional(s, at)
    if (!next || next > ce || next - at > 80) return
    const value = s.slice(at + 1, next - 1).trim()
    if (n === 1 ? !dimension.test(value) : !/^[tbcs]$/.test(value)) return
    at = argumentStart(s, next)
  }
  const width = readBraceGroup(s, at)
  if (!width || width.end >= ce || width.ce - width.cs > 80 || !dimension.test(s.slice(width.cs, width.ce).trim())) return
  const body = readBraceGroup(s, argumentStart(s, width.end))
  if (!body || body.end > ce || argumentStart(s, body.end) !== ce) return
  at = argumentStart(s, body.cs)
  while (at < body.ce) {
    const declaration = /^\\(?:centering|raggedright|raggedleft|scriptsize|small|footnotesize|normalsize|bfseries|itshape|normalfont)\b/.exec(s.slice(at, at + 16))
    if (!declaration) break
    at = argumentStart(s, at + declaration[0].length)
  }
  if (at >= body.ce) return
  return { cs: at, ce: body.ce }
}

/** A boxed research question or conclusion is still body text. Only
 * unwrap a whole paragraph with a static width, not a framed graphic,
 * example prompt, instruction, label or table. Preserve printed keys. */
export function boxedParagraph(s: string, cs: number, ce: number) {
  if (ce - cs > 6144) return
  const box = paragraphNote(s, cs, ce)
  if (!box) return
  const body = s.slice(box.cs, box.ce)
  const prefix = /^(?:Q|A|RQ\d{1,2})\.(?:\\ |~|\s)+/.exec(body)?.[0] ?? ''
  const text = body.slice(prefix.length).trimEnd()
  if (!/[.!?]$/.test(text) || promptExample.test(text) || /\n\s*\n|\b(?:prompt|instruction|assistant|chatbot)\b/i.test(text) ||
      (text.endsWith('?') && !/\b(?:we|our)\b/i.test(text)) || !isExplanatoryCell(text.replace(/\?$/, '.'))) return
  return { cs: box.cs + prefix.length, ce: box.ce }
}

/** Offsets within a caption, relative to the start of the exposed prose. */
export type PanelLiteral = { start: number; end: number; display: string }

// Some image grids are ordinary tabular rows. A panel letter and an
// explicit dash before a single typewriter key distinguish these short
// descriptions from a model comparison, a prompt or a code example.
function panelLabel(s: string, cs: number, ce: number) {
  const raw = s.slice(cs, ce)
  if (raw.length > 512) return
  const prefix = /^(?:\\(?:scriptsize|footnotesize|small|bfseries|itshape)\b\s*){0,3}\([A-Za-z]\)[~\s]+/.exec(raw)
  if (!prefix) return
  const text = raw.slice(prefix[0].length)
  const key = /(?:\\[;,]\s*)?(?:\\text(?:em|en)dash\b|---)(?:\\[;,])?\s*\\texttt\{([A-Za-z](?:[A-Za-z0-9-]|\\_){0,95})\}/.exec(text)
  if (!key) return
  const heading = text.slice(0, key.index).replace(reference, ' ').trim()
  const end = key.index + key[0].length
  const tail = text.slice(end).replace(reference, ' ')
  if (!/^[A-Za-z][A-Za-z' -]{2,95}$/.test(heading) || (heading.match(/[A-Za-z][a-z]+/g)?.length ?? 0) < 2 ||
      !/^[A-Za-z0-9.,;'~()\s-]*$/.test(tail) || /\b(?:prompt|question|answer|instruction|assistant|system|user|ignore|please)\b/i.test(heading + ' ' + tail)) return
  const literal = { start: key.index, end, display: '— ' + key[1].replace(/\\_/g, '_') }
  return { cs: cs + prefix[0].length, literals: [literal] }
}

// Keep the quotation marks and font switch intact. Only a complete
// attributed quote with known text-formatting commands is eligible.
function panelQuote(text: string, format: (name: string) => boolean): PanelLiteral[] | undefined {
  const open = /(?:\\(?:itshape|slshape)\s+)?\x60\x60/.exec(text)
  if (!open || !text.endsWith("''")) return
  const lead = text.slice(0, open.index).trim()
  if (!/^[A-Za-z][A-Za-z ,'-]{8,180}:$/.test(lead) ||
      /\b(?:prompt|question|answer|instruction|assistant|system|user|input|output|example)\b/i.test(lead)) return
  const start = open.index + open[0].length
  const quote = text.slice(start, -2)
  if (/\x60|''|\\\\|\n\s*\n/.test(quote)) return
  let styled = false
  const check = quote.replace(/\\([A-Za-z@]+)(?=\{)/g, (raw, name) => {
    if (!format(name) && !/^(?:emph|textit|textbf|textsf|textrm)$/.test(name)) return raw
    styled = true
    return '\\emph'
  })
  if (!styled || !isExplanatoryCell(check)) return
  return [
    { start: open.index, end: start, display: '“' },
    { start: text.length - 2, end: text.length, display: '”' },
  ]
}

/** Return offsets of the third argument only. Never expose the span,
 * column template, row width, optional alignment or vertical spacing.
 * Limit lookahead so repeated malformed cells cannot rescan a whole file. */
export function readSpanningCell(src: string, name: string, end: number, format?: (name: string) => boolean) {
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
      const note = paragraphNote(s, group.cs, group.ce)
      let { cs, ce } = note ?? group
      const original = s.slice(cs, ce)
      // Nonbreaking spaces around a table note are indentation. Keep
      // them outside the segment so restoring prose cannot print a tilde.
      while (cs < ce && /[~\s]/.test(s[cs])) cs++
      while (cs < ce && /[~\s]/.test(s[ce - 1])) ce--
      if (name === 'multicolumn') {
        const label = !note && panelLabel(s, cs, ce)
        const literals = label ? label.literals : note && format && panelQuote(s.slice(cs, ce), format)
        if (literals) return { cs: end + (label ? label.cs : cs), ce: end + ce, end: end + group.end, literals }
      }
      if (!isExplanatoryCell(original)) return
      return { cs: end + cs, ce: end + ce, end: end + group.end }
    }
    at = argumentStart(s, group.end)
  }
}
