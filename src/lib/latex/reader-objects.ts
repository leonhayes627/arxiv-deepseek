import { activeSource } from './inputs'
import { readBraceGroup, skipSpaces } from './lex'

type Label = { en: string; zh?: string }
type Literal = { args: number; body: string }
const atom = /^[\p{L}\p{N}][\p{L}\p{N} .,/+():–-]{0,120}$/u
const signs = new Map([['S', '§'], ['AA', 'Å'], ['ldots', '…'], ['textdegree', '°'], ['dag', '†']])

// Only recognize an entire bookmark call. TeX's first argument can contain
// nested equations or cross-references. The author supplies the plain label.
function bookmark(raw: string): Label | undefined {
  const command = /^\\texorpdfstring\s*/.exec(raw)
  if (!command) return
  const first = readBraceGroup(raw, command[0].length)
  const second = first && readBraceGroup(raw, skipSpaces(raw, first.end))
  if (!second || raw[second.ce] !== '}' || second.end !== raw.length) return
  const en = raw.slice(second.cs, second.ce).replace(/~/g, ' ').trim()
  if (!atom.test(en)) return
  const section = /^Sections? (\d+(?:\.\d+)*)(?: and (\d+(?:\.\d+)*))?$/.exec(en)
  if (section) return { en, zh: '第 ' + section[1] + (section[2] ? '、' + section[2] : '') + ' 节' }
  return { en }
}

function ungroup(raw: string) {
  let text = raw.trim()
  while (text.startsWith('{')) {
    const group = readBraceGroup(text, 0)!
    if (group.end !== text.length || text[group.ce] !== '}') break
    text = text.slice(1, -1).trim()
  }
  return text
}

// This is for short names and units with literal subscripts. Only expose a
// complete, balanced label. Never splice an unexpected command into math.
function mathLabel(text: string): Label | undefined {
  const ensured = /^\\ensuremath\{([^$]+)\}$/.exec(text)
  const parts = ensured ? ['', ensured[1], ''] : text.split('$')
  if (parts.length < 3 || parts.length > 19 || !(parts.length % 2)) return
  let en = ''
  for (const [i, part] of parts.entries()) {
    if (!(i % 2)) {
      if (!/^[A-Za-z0-9 .-]{0,32}$/.test(part)) return
      en += part
      continue
    }
    const body = part.trim().replace(/\\small\b\s*/g, '').replace(/\\textsc\b/g, '\\text')
    const braces = readBraceGroup('{' + body + '}', 0)!
    if (!body || braces.ce !== body.length + 1 || !/^[ A-Za-z0-9_{}^.+,~*\\/-]+$/.test(body) ||
        /[_^]\s*(?:[_^}]|$)/.test(body) ||
        /\\/.test(body.replace(/\\(?:text|mathrm|mathit|mathbf|mathcal|mathsf|rm|Lambda|alpha|beta|gamma|pi|sigma|tau|theta|mu|nu|phi|chi|delta|omega)\b/g, ''))) return
    en += '\\(' + body + '\\)'
  }
  return { en }
}

// Natbib aliases are author-specified labels, e.g. an abbreviation for
// a companion paper. Some authors concatenate several such literal labels.
// Resolve only complete, bounded names. Unresolved cycles stay opaque.
function plainNames(defs: ReadonlyMap<string, Literal | null>, aliases: ReadonlyMap<string, string | null>,
  names: ReadonlyMap<string, string>) {
  const plain = new Map<string, string>()
  const identity = new Set<string>()
  for (const [key, value] of defs) {
    if (!value) continue
    if (value.args === 1 && /^\\ifmmode\s*\{\s*\\rm\s+#1\s*\}\s*\\else\s*#1\s*\\fi$/.test(value.body.trim())) identity.add(key)
    if (value.args === 0 && names.has(key)) plain.set(key, names.get(key)!)
  }
  const literal = (body: string) => body
    .replace(/\\citetalias\s*\{([A-Za-z0-9.:+/_-]{1,110})\}/g, (s, k: string) => aliases.get(k) ? '{' + aliases.get(k) + '}' : s)
    .replace(/\\([A-Za-z]+)\{([A-Za-z0-9.,+ -]{1,80})\}/g, (s, k: string, arg: string) => identity.has(k) ? '{' + arg + '}' : s)
    .replace(/\\(?:allowbreak|mbox|text|textbf|textit|textsc|texttt|textrm|emph|tt|it|bf|rm|xspace)\b/g, '')
    .replace(/\\([A-Za-z]+)\b/g, (s, k: string) => plain.get(k) ?? s)
    .replace(/[{}]/g, '').replace(/\\ /g, ' ').replace(/~/g, ' ').replace(/\s+/g, ' ').trim()
  for (let pass = 0; pass < 5; pass++) {
    const before = plain.size
    for (const [key, value] of defs) {
      if (!value || value.args || plain.has(key) || value.body.length > 140) continue
      const label = literal(value.body)
      if (atom.test(label) || label === '+') plain.set(key, label)
    }
    if (plain.size === before) break
  }
  return { plain, literal }
}

function ion(value: Literal | null | undefined, element: string, stage: string) {
  if (value?.args !== 2 || !/^[A-Za-z]{1,3}$/.test(element)) return
  const body = value.body.trim()
  if (/^\\hbox\{#1\\,\{\\sc #2\}\}$/.test(body) && /^(?:[ivxlcdm]+|\d{1,3})$/i.test(stage)) {
    return { en: element + ' ' + stage.toUpperCase() }
  }
  if (!body.startsWith('#1$\\;$') || !/\\@Roman\{#2\}\}\\relax$/.test(body) || !/^[1-9]\d{0,2}$/.test(stage)) return
  let n = Number(stage), roman = ''
  for (const [value, symbol] of [[100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']] as const) {
    while (n >= value) { n -= value; roman += symbol }
  }
  return { en: element + ' ' + roman }
}

// Read the common single-unit forms only when siunitx is active. Preserve
// exact decimal strings, since even a trailing zero can be significant.
function scalarUnit(raw: string, defs: ReadonlyMap<string, Literal | null>) {
  const match = /^\\(si|unit|SI|qty)(?:\{([+-]?\d{1,20}(?:\.\d{1,16})?)\})?\{\s*(?:\\(pico|nano|micro|milli|centi|kilo|mega|giga|tera)\s*)?\\(kelvin|gram|metre|meter|second|hertz|volt|watt|joule|pascal|ampere|mole|radian)\s*\}$/.exec(raw)
  if (!match) return
  const [, name, number, prefix, unit] = match
  if (!!number !== /^(?:SI|qty)$/.test(name) || [name, unit, prefix].some(k => k && defs.has(k))) return
  const prefixes: Record<string, string> = {
    pico: 'p', nano: 'n', micro: 'μ', milli: 'm', centi: 'c', kilo: 'k', mega: 'M', giga: 'G', tera: 'T',
  }
  const symbols: Record<string, string> = {
    kelvin: 'K', gram: 'g', metre: 'm', meter: 'm', second: 's', hertz: 'Hz', volt: 'V',
    watt: 'W', joule: 'J', pascal: 'Pa', ampere: 'A', mole: 'mol', radian: 'rad',
  }
  return { en: (number ? number + '\u202f' : '') + (prefix ? prefixes[prefix] : '') + symbols[unit] }
}

function referenceLabel(text: string, defs: ReadonlyMap<string, Literal | null>, key: string,
  numberOf?: (key: string) => string | undefined): Label | undefined {
  // A conditional may disable hyperlinks in the appendix without changing
  // the actual number. Require the same reference in both branches.
  const paren = /^(Eq\.|Equation)[~ ]\(\\ref\{#1\}\)$/.exec(text)
  if (paren) {
    const index = '(' + (numberOf?.(key) ?? '[' + key + ']') + ')'
    return { en: paren[1] + ' ' + index, zh: '式 ' + index }
  }
  const conditional = /^\\if[A-Za-z]+\s*\\(eqref|ref)\*?\{#1\}\s*\\else\s*\\\1\*?\{#1\}\s*\\fi$/.exec(text)
  const ref = /^(?:(Figs?\.|Figures?|Eq\.|Equation|Sections?|Sec\.|Sects?\.|Tables?|Tab\.)[~ ])?\\([A-Za-z]+)\*?\{#1\}$/.exec(
    conditional ? '\\' + conditional[1] + '{#1}' : text)
  if (!ref) return
  const alias = defs.get(ref[2])
  const command = /^(?:eqref|ref)$/.test(ref[2]) ? ref[2]
    : alias?.args === 1 && /^\\(eqref|ref)\*?\{#1\}$/.exec(alias.body.trim())?.[1]
  if (!command) return
  const label = numberOf?.(key) ?? '[' + key + ']'
  const index = command === 'eqref' ? '(' + label + ')' : label
  if (!ref[1]) return { en: index }
  const zh = /^Fig/.test(ref[1]) ? '图' : /^Eq/.test(ref[1]) ? '式' : /^Tab/.test(ref[1]) ? '表' : '节'
  return { en: ref[1] + ' ' + index, zh: zh === '节' ? '第 ' + index + ' 节' : zh + ' ' + index }
}

/** Inline display only. This never changes the source spans, the model
 * payload, the command kind, a saved translation or its draft signature. */
export function objectLabels(sources: Iterable<string>, names: ReadonlyMap<string, string>) {
  const defs = new Map<string, Literal | null>()
  const aliases = new Map<string, string | null>()
  const fonts = new Map<string, boolean>()
  let chemistry = false, siunitx = false
  for (const source of sources) {
    if (!/\\(?:newcommand|renewcommand|providecommand|DeclareRobustCommand|defcitealias|def|let|usepackage|RequirePackage)\b/.test(source)) continue
    const text = activeSource(source)
    for (const m of text.matchAll(/\\let\s*\\([A-Za-z]+)\s*=?\s*\\([A-Za-z@]+)/g)) {
      fonts.set(m[1], fonts.get(m[1]) !== false && /^(?:textsf|texttt|textrm)$/.test(m[2]))
    }
    if (/\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]{0,256}\]\s*)?\{(?:[\w.-]+\s*,\s*)*mhchem\s*[,}]/.test(text)) chemistry = true
    if (/\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]{0,256}\]\s*)?\{(?:[\w.-]+\s*,\s*)*siunitx\s*[,}]/.test(text)) siunitx = true
    for (const m of text.matchAll(/\\defcitealias\s*\{([A-Za-z0-9.:+/_-]{1,110})\}\s*\{([^{}\\%]{1,120})\}/g)) {
      const value = m[2].trim()
      const old = aliases.get(m[1])
      aliases.set(m[1], atom.test(value) && (old === undefined || old === value) ? value : null)
    }
    const commands = /\\(?:newcommand|renewcommand|providecommand|DeclareRobustCommand|def)\*?\s*(?:\{\s*\\([A-Za-z]+)\s*\}|\\([A-Za-z]+))\s*(?:\[\s*([012])\s*\]\s*)?/g
    for (const m of text.matchAll(commands)) {
      const key = m[1] ?? m[2]
      const piece = text.slice(m.index! + m[0].length, m.index! + m[0].length + 400)
      const group = readBraceGroup(piece, 0)
      const value = group && piece[group.ce] === '}' ? { args: Number(m[3] ?? 0), body: piece.slice(1, group.ce) } : null
      const old = defs.get(key)
      defs.set(key, old === undefined || (old?.args === value?.args && old?.body === value?.body) ? value : null)
    }
  }
  const { plain, literal } = plainNames(defs, aliases, names)

  return (raw: string, numberOf?: (key: string) => string | undefined): Label | undefined => {
    if (raw.length > 384 || !raw.startsWith('\\')) return
    if (raw.startsWith('\\texorpdfstring')) return bookmark(raw)
    if (siunitx && /^\\(?:si|unit|SI|qty)\{/.test(raw)) {
      const parsed = scalarUnit(raw, defs)
      if (parsed) return parsed
    }
    if (chemistry && !defs.has('ce') && /^\\ce\{(?:[A-Za-z0-9 +.()^_=-]|\{(?:[0-9+-]{1,6}|[a-z])\}|\\bond\{[123]\}){1,140}\}$/.test(raw)) {
      return { en: '\\(' + raw + '\\)' }
    }
    const panel = /^\\([A-Za-z]+)\{([A-Za-z0-9.+:/_-]{1,110})\}\{\\color\{[A-Za-z]+\}([a-z])\}$/.exec(raw)
    if (panel) {
      const def = defs.get(panel[1])
      if (def?.args !== 1) return
      const label = referenceLabel(def.body.trim(), defs, panel[2], numberOf)
      if (label) return { en: label.en + panel[3], zh: label.zh && label.zh + panel[3] }
      return
    }
    // Font aliases and packages may hide the whole argument in a single
    // protected token. Require a known printed form; do not expose arbitrary
    // command arguments, review annotations or formatting parameters.
    const word = /^\\([A-Za-z]+)\{((?:[^{}\\%$]|\\[_&#]){1,260})\}$/.exec(raw)
    if (word && !/\n\s*\n/.test(word[2])) {
      const [, key, value] = word
      const decl = defs.get(key)
      const body = decl?.body.trim()
      const literalCode = key === 'code' && body === '\\bgroup\\@makeother\\_\\@makeother\\~\\@makeother\\$\\@codex'
      const formatted = decl?.args === 1 && body && (
        /^\{\\fontseries\{[bml]\}\\selectfont\s+#1\}$/.test(body) ||
        /^\\texttt\{\\bfseries\s+#1\}$/.test(body) ||
        /^\\textnormal\{\\ttfamily\\color\{[a-zA-Z0-9!]+\}#1\}\\unskip$/.test(body))
      if (literalCode || formatted || decl === undefined && fonts.get(key)) {
        return { en: value.replace(/\\([_&#])/g, '$1').replace(/\s+/g, ' ') }
      }
      if (key === 'emissiontype' && /^[IVXLCDM]{1,10}$/.test(value) && body &&
          /\\@math@emissiontype\b/.test(body) && /\\@text@emissiontype\b/.test(body)) return { en: value }
    }
    const link = /^\\hyperref\[[-\w.:/]{1,120}\]\{([^{}$%\\]{1,200})\}$/.exec(raw)
    if (link && atom.test(link[1]) && !defs.has('hyperref')) return { en: link[1] }
    const circled = /^\\textcircled\{(?:\\small\s+)?([1-9]|1\d|20)\}$/.exec(raw)
    if (circled && !defs.has('textcircled')) return { en: String.fromCharCode(0x245f + Number(circled[1])) }
    const cmd = /^\\([A-Za-z]+)(?:\{([A-Za-z0-9.+:/_-]{0,110})\})?(?:\{([A-Za-z0-9.+:/_-]{1,110})\})?$/.exec(raw)
    if (!cmd) return
    const key = cmd[1], value = defs.get(key)
    if (value?.args === 0 && cmd[2] === 's' && !cmd[3]) {
      const name = plain.get(key)
      if (name && /^[A-Za-z][A-Za-z0-9-]{1,46}$/.test(name)) return { en: name + 's' }
    }
    if (value === undefined) {
      if (!cmd[2] && !cmd[3] && signs.has(key)) return { en: signs.get(key)! }
      if ((key === 'u' || key === 'v') && !cmd[3] && /^[A-Za-z]$/.test(cmd[2])) {
        const accented = (cmd[2] + (key === 'u' ? '\u0306' : '\u030c')).normalize()
        if (accented.length === 1) return { en: accented }
      }
      if (key === 'c' && !cmd[3] && /^[cstCST]$/.test(cmd[2])) return { en: (cmd[2] + '\u0327').normalize() }
      if (key === 'labelcref' && cmd[2] && !cmd[3]) return { en: numberOf?.(cmd[2]) ?? '[' + cmd[2] + ']' }
      if (key === 'sfrac' && /^\d{1,5}$/.test(cmd[2]) && /^\d{1,5}$/.test(cmd[3])) {
        return { en: '\\(\\tfrac{' + cmd[2] + '}{' + cmd[3] + '}\\)' }
      }
    }
    if (!value || value.args !== (cmd[3] ? 2 : cmd[2] ? 1 : 0)) return
    const text = ungroup(value.body.replace(/\\xspace\s*$/, ''))
    if (!value.args) {
      const name = plain.get(key)
      if (name) return { en: name }
      const species = /^\\([A-Za-z]+)\{([A-Za-z]{1,3})\}\{([A-Za-z0-9]{1,8})\}$/.exec(text)
      if (species) return ion(defs.get(species[1]), species[2], species[3])
      return bookmark(text) ?? mathLabel(text)
    } else if (value.args === 2) {
      if (/^Eqs\.[~ ]\\eqref\{#1\}[~ ]and[~ ]\\eqref\{#2\}$/.test(text)) {
        const label = (key: string) => '(' + (numberOf?.(key) ?? '[' + key + ']') + ')'
        return { en: 'Eqs. ' + label(cmd[2]) + ' and ' + label(cmd[3]), zh: '式 ' + label(cmd[2]) + ' 和 ' + label(cmd[3]) }
      }
      return ion(value, cmd[2], cmd[3])
    }
    const ref = referenceLabel(text, defs, cmd[2], numberOf)
    if (ref) return ref
    if (!text.includes('#1') || text.replace('#1', '').includes('#')) return
    // Some catalogs put the table name in a URL assembled from a plain
    // base and one argument. No implicit link, recursive expansion or fetch.
    const url = /^\\url\{\\([A-Za-z]+)(\/[A-Za-z0-9_./-]{1,166})#1(\.[a-z]{1,8})\}$/.exec(text)
    if (url && /^[A-Za-z0-9_]{1,100}$/.test(cmd[2])) {
      const root = defs.get(url[1])
      if (root?.args === 0 && /^https:\/\/[a-z0-9.-]+(?:\/[\w.-]+)*$/i.test(root.body)) {
        return { en: root.body + url[2] + cmd[2] + url[3] }
      }
    }
    const subscript = /^([A-Za-z]{1,24})\\textsubscript\{#1\}$/.exec(text)
    if (subscript && /^[A-Za-z0-9]{1,12}$/.test(cmd[2])) return { en: subscript[1] + '\\(_{\\mathrm{' + cmd[2] + '}}\\)' }
    const en = literal(text.replace('#1', cmd[2]))
    if (atom.test(en)) return { en }
  }
}
