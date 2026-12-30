import { readBraceGroup, skipSpaces, visibleSource } from './lex'

type Definition = {
  args: number
  value: string
  paired?: boolean
  numericArray?: boolean
  coordinate?: boolean
  quantity?: boolean
  optional?: boolean
  hiddenSign?: boolean
}

// These are only used in the text reader. They never change a translation,
// a cached token or a LaTeX build. Treat source as data, never execute TeX.
const formatting = /^(?:mathrm|mathbf|mathbb|mathsf|mathfrak|mathcal|mathscr|mathit|mathnormal|mathop|mathbin|mathrel|mathord|mathopen|mathclose|mathpunct|operatorname|boldsymbol|bm|text|textrm|textnormal|textsf|textbf|texttt|textit|textsc|emph|mbox|hbox|rm|bf|it|cal|sf|tt|displaystyle|textstyle|scriptstyle|scriptscriptstyle|tiny|small|scriptsize|normalfont|ensuremath|xspace)$/
const greek = /^(?:[aA]lpha|[bB]eta|[gG]amma|[dD]elta|[eE]psilon|[zZ]eta|[eE]ta|[tT]heta|[iI]ota|[kK]appa|[lL]ambda|[mM]u|[nN]u|[xX]i|[oO]micron|[pP]i|[rR]ho|[sS]igma|[tT]au|[uU]psilon|[pP]hi|[cC]hi|[pP]si|[oO]mega|var(?:epsilon|theta|pi|rho|sigma|phi|kappa))$/
const symbols = /^(?:check|acute|grave|breve|bar|hat|tilde|dot|ddot|vec|widehat|widetilde|overline|underline|overrightarrow|overset|underset|sqrt|frac|dfrac|tfrac|sin|cos|tan|sinh|cosh|tanh|log|ln|exp|lim|max|min|sup|inf|arg|det|gcd|dim|ker|Pr|left|middle|right|lbrace|rbrace|big|Big|bigg|Bigg|lvert|rvert|lVert|rVert|langle|rangle|lceil|rceil|lfloor|rfloor|vert|Vert|mid|colon|coloneqq|cdot|cdots|hdots|ldots|ldotp|dots|dotsb|sum|int|prod|partial|nabla|forall|exists|in|notin|sim|approx|equiv|simeq|neq|le|ge|leq|geq|infty|times|pm|mp|ll|gg|lesssim|gtrsim|lessapprox|gtrapprox|otimes|oplus|odot|circ|ast|star|bullet|dagger|ddagger|ell|hbar|perp|top|to|mapsto|rightarrow|leftarrow|Rightarrow|Leftrightarrow|varnothing|emptyset|prime|quad|qquad|bigl|bigr|Bigl|Bigr|nonumber|nolimits|limits|cup|cap|subset|subseteq|setminus|triangleq|wedge|vee|imath|jmath|mathbbm|mathds|smash|phantom|vphantom|hphantom|longrightarrow|longleftarrow|stackrel|rule|parbox)$/
const unary = /^\\(?:check|acute|grave|breve|bar|hat|vec|dot|ddot|tilde|widehat|widetilde|overline|underline|overrightarrow|mathbf|mathrm|mathsf|mathit|mathfrak|mathcal|mathscr|mathbb|mathds|mathbbm|boldsymbol|text|operatorname|bm)$/
const ordering = /^(?:prec|succ)(?:eq|curlyeq|sim)?$/
const builtin = (name: string) => formatting.test(name) || greek.test(name) || symbols.test(name) || ordering.test(name)
const reserved = /^(?:begin|end|def|let|newcommand|renewcommand|providecommand|newenvironment|input|include|includegraphics|label|ref|eqref|cite|tag|arraystretch|arraycolsep|hspace|vspace|color|textcolor|href|url|write|read|relax|global|catcode|csname|endcsname|expandafter|if.*|else|fi)$/

function expression(body: string) {
  return body.trim()
    // Single-argument revision ink changes only colour. Never forward
    // document-selected colours, options or extra commands to the reader.
    .replace(/^\{\s*\\color\s*\{\s*[a-zA-Z]{1,32}\s*\}\s*#1\s*\}$/, '#1')
    .replace(/^\\textcolor\s*\{\s*[a-zA-Z]{1,32}\s*\}\s*\{\s*#1\s*\}$/, '#1')
    .replace(/^\\(?:mbox|hbox)\s*\{\s*\\boldmath\s*\$\s*#1\s*\$\s*(?:\\unboldmath\s*)?\}$/, '\\boldsymbol{#1}')
    .replace(/^\\(?:mbox|hbox)\s*\{\s*\\boldmath\s*\$\s*(\\[a-zA-Z]{1,24}|[a-zA-Z])\s*\$\s*(?:\\unboldmath\s*)?\}$/,
      (raw, symbol: string) => symbol.length === 1 || greek.test(symbol.slice(1)) ? '\\boldsymbol{' + symbol + '}' : raw)
    .replace(/\\(?:xspace|allowbreak)\b/g, '')
    // Tight small-cap acronyms, e.g. B\hskip -0.1em N. Keep both
    // letters without forwarding arbitrary dimensions to the renderer.
    .replace(/^(?:\\normalfont\s*)?\\textsc\{([A-Za-z]{1,12})\\hskip\s*-?0?\.\d{1,3}em\s*([A-Za-z]{1,12})\}\s*$/, '\\text{$1$2}')
    .replace(/^\\mathbin\{\\raisebox\{0?\.\d{1,2}ex\}\{([,;])\}\}$/, '\\mathbin{$1}')
    .replace(/^\\mathrel\{\\ensurestackMath\{\\stackon(?:\[\d{1,2}pt\])?\{=\}\{\\scriptscriptstyle\s*\\Delta\}\}\}$/,
      '\\mathrel{\\overset{\\scriptscriptstyle\\Delta}{=}}')
    .replace(/^\\parbox\{#1\}\{\\begin\{flushleft\}\s*#2\s*\\end\{flushleft\}\}$/, '\\parbox{#1}{#2}')
    .replace(/\\ensuremath\s*(?=\{)/g, '')
    .replace(/^\\ifmmode\s*\\,\s*\\([A-Za-z]+)\$([A-Za-z]{1,4})\$\s*\\else\s*\\,\s*\$\\\1\$\s*\\hbox\{\2\}\s*\\fi$/,
      (raw, prefix: string, unit: string) => greek.test(prefix) ? '\\,\\' + prefix + '\\mathrm{' + unit + '}' : raw)
    .replace(/^\\ifmmode\s*(\{\\rm\s+#1\})\s*\\else\s*#1\s*\\fi$/, '$1')
    .replace(/^\\raise\s*[\d.]+(?:ex|em|pt)\s*\\hbox\s*\{\$\\scriptstyle\s*(\\[a-zA-Z]+)\$\}$/, '$1')
    .replace(/^\\scalebox\s*\{\s*(\d+|\d*\.\d+)\s*\}\s*\{\s*\$\s*(\\[a-zA-Z]+)\s*\$\s*\}$/,
      (whole, factor: string, symbol: string) => Number(factor) > 0 && builtin(symbol.slice(1)) ? symbol : whole)
    .trim()
}

// Layer specifications sometimes use a one-cell tabular solely to align
// an inline array. Reconstruct only the numeric rows, never the TeX wrapper.
function layerArray(body: string, args: number) {
  if (!args || !body.includes('\\begin{tabular}')) return
  const inner = /^(?:\\(?:tiny|scriptsize|small)\s*)?\\begin\{tabular\}\{c\}\s*\\\(\s*\\left\[\s*\\begin\{array\}\{c\}([\s\S]*?)\\end\{array\}\s*\\right\]\s*\\\)\s*\\end\{tabular\}$/.exec(body)
  if (!inner) return
  const lines = inner[1].split(/\\\\(?:\s*\[-?[\d.]+(?:em|pt|ex)\])?/)
  if (lines.length < 2 || lines.length > 8) return
  const seen = new Set<number>()
  const rows: string[] = []
  for (const line of lines) {
    const data = /^\s*\\text\{\s*(\d{1,4})\s*\$\\times\$\s*(\d{1,4})\s*,\s*#([123])\s*\}\s*$/.exec(line)
    if (!data || +data[3] > args) return
    seen.add(+data[3])
    rows.push(data[1] + '\\times ' + data[2] + ',\\,' + '#' + data[3])
  }
  if (seen.size !== args) return
  return '\\left[\\begin{array}{c}' + rows.join('\\\\') + '\\end{array}\\right]'
}

function mathAliases(sources: Iterable<string>) {
  const defs = new Map<string, Definition>()
  const delimiters = new Map<string, string>()
  const alias = new Set(['newcommand', 'providecommand', 'renewcommand', 'DeclareRobustCommand'])
  let astronomy = false, uprightGreek = false, siunitx = false, physics = false
  for (const source of sources) {
    const text = visibleSource(source)
    if (/\\documentclass\s*(?:\[[^\]]*\]\s*)?\{(?:aa|aastex\w*|mnras|mn2e|emulateapj)\}/i.test(text)) astronomy = true
    if (/\\(?:usepackage|RequirePackage)(?:\s*\[[^\]]*\])?\s*\{[^{}]*\bupgreek\b/.test(text)) uprightGreek = true
    for (const m of text.matchAll(/\\(?:usepackage|RequirePackage)(?:\s*\[[^\]]*\])?\s*\{([^{}]+)\}/g)) {
      const names = m[1].split(',').map(k => k.trim())
      if (names.includes('siunitx')) siunitx = true
      if (names.includes('physics')) physics = true
    }
    // An author may give \newcommand a short name, or use a \let alias.
    for (const m of text.matchAll(/\\let\s*\\([a-zA-Z]+)\s*=?\s*\\([a-zA-Z]+)/g)) {
      if (m[2] === 'newcommand') alias.add(m[1])
      else if (!reserved.test(m[1]) && !builtin(m[1]) && defs.size < 2048) defs.set(m[1], { args: 0, value: '\\' + m[2] })
    }
    const pattern = /\\([a-zA-Z]+)\*?\s*(?:\{\s*\\([a-zA-Z]+)\s*\}|\\([a-zA-Z]+))\s*(?:(?:\[\s*([0123])\s*\]|(#1(?:#2(?:#3)?)?))\s*)?(\[\s*\]\s*)?(?=\{)/g
    let m: RegExpExecArray | null
    while ((m = pattern.exec(text))) {
      const command = m[1], name = m[2] ?? m[3]
      if (!alias.has(command) && !/^(?:def|DeclareMathOperator|DeclarePairedDelimiterX?)$/.test(command)) {
        // A preceding unrelated control word should not consume a definition.
        pattern.lastIndex = m.index + command.length + 1
        continue
      }
      if (defs.size >= 2048 || name.length > 64 || reserved.test(name) || builtin(name)) continue
      const start = pattern.lastIndex
      const g = readBraceGroup(text, start)
      if (!g || text[g.ce] !== '}' || g.ce - g.cs > 192) continue
      pattern.lastIndex = g.end
      let value = expression(text.slice(g.cs, g.ce))
      let args = Number(m[4] ?? (m[5]?.length ?? 0) / 2)
      if (args === 1 && /^(?:timeform|TF)$/.test(name) && value === '\\@timeform\\' + name + '{#1}') {
        defs.set(name, { args, value: '#1', coordinate: true })
        continue
      }
      // A common shorthand selects between the starred and explicit
      // sizes of the same mathtools delimiter. No general TeX conditionals.
      const pair = /^\\@ifnextchar\s*\[\s*\{\\([A-Za-z]+)\}\s*\{\\\1\*\}$/.exec(value)
      if (!args && pair && delimiters.size < 256) { delimiters.set(name, pair[1]); continue }
      if (m[6] && (!alias.has(command) || !args)) continue
      // Only a literal revision mark may be omitted. Never swallow a
      // number, variable or expression passed to an empty macro.
      if (name === 'Remove' && args === 1 && value === '{}' && !m[6]) {
        defs.set(name, { args: 1, value, hiddenSign: true })
        continue
      }
      const array = layerArray(value, args)
      if (array) {
        defs.set(name, { args, value: array, numericArray: true })
        continue
      }
      if (!args && value === '\\newcommand') { alias.add(name); continue }
      const paired = command === 'DeclarePairedDelimiter' || command === 'DeclarePairedDelimiterX'
      if (paired) {
        const right = readBraceGroup(text, skipSpaces(text, g.end))
        if (!right || text[right.ce] !== '}' || right.ce - right.cs > 16) continue
        let contents = '#1'
        if (command === 'DeclarePairedDelimiterX') {
          const inner = readBraceGroup(text, skipSpaces(text, right.end))
          if (!args || !inner || text[inner.ce] !== '}' || inner.ce - inner.cs > 192) continue
          contents = expression(text.slice(inner.cs, inner.ce))
            .replace(/\\delimsize\s*(?=\\(?:\||[lr]?[Vv]ert\b)|[|.])/g, '\\middle')
          pattern.lastIndex = inner.end
        } else args = 1
        value = '\\left' + value + ' ' + contents + ' \\right' + text.slice(right.cs, right.ce)
      }
      if (command === 'DeclareMathOperator') value = '\\operatorname{' + value + '}'
      if (!value || /[^a-zA-Z0-9{}()[\]_^+*~/=':!%#\\|,.;<>?\s-]/.test(value)) continue
      // Only unambiguous positional parameters. In particular, never expand
      // a macro which discards an argument or duplicates an arbitrarily long one.
      const slots = [...value.replace(/\\#/g, '').matchAll(/#(\d?)/g)].map(a => Number(a[1]))
      if (slots.length !== args || new Set(slots).size !== args || slots.some(n => !n || n > args)) continue
      defs.set(name, { args, value, paired, optional: !!m[6] })
    }
  }
  for (const [name, target] of delimiters) {
    const def = defs.get(target)
    if (!defs.has(name) && def?.paired && defs.size < 2048) defs.set(name, def)
  }
  if (siunitx) {
    // physics also uses \qty, with an unrelated delimiter grammar.
    for (const name of physics ? ['num', 'SI'] : ['num', 'SI', 'qty']) {
      if (!defs.has(name)) defs.set(name, { args: name === 'num' ? 1 : 2, value: '', quantity: true })
    }
  }
  if (uprightGreek) {
    const letters = 'alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi pi varpi rho varrho sigma varsigma tau upsilon phi varphi chi psi omega'
    for (const name of letters.split(' ')) {
      if (!defs.has('up' + name)) defs.set('up' + name, { args: 0, value: '\\mathrm{\\' + name + '}' })
    }
  }
  if (astronomy) {
    const units: Record<string, string> = {
      ga: '\\gtrsim', la: '\\lesssim', gsim: '\\gtrsim', lsim: '\\lesssim',
      arcsec: '{}^{\\prime\\prime}', arcmin: '{}^{\\prime}', degr: '{}^{\\circ}', pdeg: '{}^{\\circ}\\! .',
    }
    for (const [name, value] of Object.entries(units)) if (!defs.has(name)) defs.set(name, { args: 0, value })
  }
  // Older amsmath documents use these aliases. Preserve a local redefinition.
  for (const name of ['Hat', 'Check', 'Tilde', 'Acute', 'Grave', 'Dot', 'Ddot', 'Breve', 'Bar', 'Vec']) {
    if (!defs.has(name)) defs.set(name, { args: 0, value: '\\' + name.toLowerCase() })
  }
  // Resolve the graph first. An unsupported primitive, cycle or deeply nested
  // alias leaves the original command intact, including its arguments.
  const known = new Map<string, number>()
  const visiting = new Set<string>()
  function valid(name: string, level: number): number {
    if (builtin(name)) return 0
    const d = defs.get(name)
    if (!d || visiting.has(name) || level > 8) return Infinity
    if (d.numericArray || !d.args && d.value === '\\\\') return 1
    if (known.has(name)) return known.get(name)!
    visiting.add(name)
    let depth = 1
    for (const ref of d.value.matchAll(/\\([a-zA-Z]+|[\s\S])/g)) {
      if (/^[{}|,;:! #_%&]$/.test(ref[1])) continue
      depth = Math.max(depth, 1 + valid(ref[1], level + 1))
      if (depth > 8) break
    }
    visiting.delete(name)
    if (depth <= 8) known.set(name, depth)
    return depth
  }
  for (const name of defs.keys()) if (valid(name, 1) > 8) defs.delete(name)
  return defs
}

// PASJ's explicit \@timeform wrapper prints hours or angles with raised
// units. Keep all digits, signs and leading zeroes. Mixed units, prose and
// arbitrary control sequences must stay available as literal source.
function coordinateNotation(raw: string) {
  const value = raw.trim()
  if (value.length > 64 || !/^[+-]?(?:\d{1,10}(?:\.\d{1,10})?(?:[Dhmsd]|''?|"|°)){1,4}$/.test(value)) return
  const parts = [...value.matchAll(/(\d+(?:\.\d+)?)([Dhmsd]|''?|"|°)/g)]
  const units = parts.map(m => m[2].replace('°', 'D').replace("''", '"')).join('')
  if (!('dhms'.includes(units) || 'D\'"'.includes(units))) return
  return value.slice(0, parts[0].index) + parts.map(([, digits], i) => {
    const unit = units[i]
    const symbol = unit === 'D' ? '\\circ' : unit === '"' ? '\\prime\\prime'
      : unit === "'" ? '\\prime' : '\\mathrm{' + unit + '}'
    return digits + '^{' + symbol + '}'
  }).join('')
}

/** Strip layout directives that have no mathematical meaning in an HTML formula. */
function forKatex(tex: string) {
  return tex
    // A discretionary multiplication sign is invisible on an unbroken
    // math line. Keep the starred row terminator (two backslashes) intact.
    .replace(/(?<!\\)\\\*/g, ' ')
    .replace(/\\vspace\*?\s*\{\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*(?:pt|mm|cm|in|em|ex|bp|px)\s*\}/g, ' ')
    .replace(/(?<!\\)\\(?:no)?linebreak\b(?:\s*\[[0-4]\])?/g, ' ')
    .replace(/\\arraycolsep\s*=?\s*[\d.]+\s*(?:pt|mm|cm|em|ex)\b/g, '')
    .replace(/\\def\s*\\arraystretch\s*\{\s*[\d.]+\s*\}/g, '')
    .replace(/(\\begin\s*\{array\}\s*)\{((?:[lcr|\s]|@\{\}){1,160})\}/g,
      (raw, prefix, columns) => /[clr]/.test(columns) ? prefix + '{' + columns.replaceAll('@{}', '') + '}' : raw)
    .replace(/(\\begin\s*\{array\}\s*)\{\*\{(\d{1,2})\}\{([clr]{1,4})\}\}/g,
      (raw, begin, count, align) => +count && +count <= 32 ? begin + '{' + align.repeat(+count) + '}' : raw)
    .replace(/\\parbox\s*\{\s*[\d.]+\s*(?:pt|mm|cm|em|ex)\s*\}\s*(?=\{)/g, '\\text')
    // A paragraph in a text box can contain manual line breaks. Use
    // spaces only for plain text, never remove an aligned math row break.
    .replace(/\\begin\s*\{(flushleft|flushright)\}([\s\S]{0,1024}?)\\end\s*\{\1\}/g,
      (raw, _env, body: string) => /\\(?:begin|end)\b|[$#]/.test(body) ? raw : body.replace(/\\\\/g, ' ').trim())
    .replace(/\\pmb\s*\{\s*\$([^$\r\n]+)\$\s*\}/g, '\\boldsymbol{$1}')
    .replace(/\\hdots\b/g, '\\cdots')
    .replace(/\\vmathbb(?=\s*\{\s*1\s*\})/g, '\\mathbb')
    .replace(/(?<!\\)\\text(super|sub)script\s*\{([A-Za-z0-9.+ -]{1,40})\}/g,
      (_, mode, label) => (mode === 'super' ? '{}^' : '{}_') + '{\\text{' + label + '}}')
    .replace(/\\textsc\b/g, '\\text')
    .replace(/\\(?:mathbbm|mathds)\b/g, '\\mathbb')
    .replace(/\\(?:mbox|hbox)\b/g, '\\text')
    .replace(/\\(?:sfrac|nicefrac)\b/g, '\\tfrac')
    .replace(/\\(?:mathlarger|mathsmaller|ensuremath)\s*(?=\{)/g, '')
}

const unitSymbols = new Map(Object.entries({
  m: 'm', metre: 'm', meter: 'm', s: 's', second: 's', ms: 'ms', millisecond: 'ms',
  minute: 'min', hour: 'h', km: 'km', kilometre: 'km', cm: 'cm', centimetre: 'cm',
  mm: 'mm', millimetre: 'mm', g: 'g', gram: 'g', kg: 'kg', kilogram: 'kg',
  hertz: 'Hz', Hz: 'Hz', kilohertz: 'kHz', kHz: 'kHz', megahertz: 'MHz', MHz: 'MHz',
  gigahertz: 'GHz', GHz: 'GHz', watt: 'W', W: 'W', volt: 'V', V: 'V', kelvin: 'K',
}))

// Convert only literal data in supported siunitx calls. Unit abbreviations
// like \m may be unrelated macros anywhere else in the same equation.
function quantityNotation(args: string[]) {
  const number = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(?:[eE]([+-]?\d+))?$/.exec(args[0].trim())
  if (!number || args[0].length > 64) return
  const value = number[1] + (number[2] ? '\\times 10^{' + number[2] + '}' : '')
  if (args.length === 1) return value
  const unit = args[1].trim()
  if (unit === '\\percent' || unit === '\\%') return value + '\\,\\%'
  if (unit === '\\degree') return value + '^{\\circ}'
  const symbol = unit.startsWith('\\') ? unitSymbols.get(unit.slice(1)) :
    /^[A-Za-z]{1,10}$/.test(unit) ? unit : undefined
  if (symbol) return value + '\\,\\mathrm{' + symbol + '}'
}

/** Expand a bounded set of data-only notation macros into ordinary math. */
export function mathNotation(sources: Iterable<string>) {
  const defs = mathAliases(sources)
  return (tex: string) => {
    if (tex.length > 65536) return tex
    let remaining = 512
    let room = 32768
    function expand(input: string, depth: number): string {
      if (depth > 10 || remaining <= 0 || room <= 0) return input
      const token = /\\([a-zA-Z]+|[\s\S])/g
      let index = 0, result = ''
      let m: RegExpExecArray | null
      while (remaining > 0 && room > 0 && (m = token.exec(input))) {
        const def = defs.get(m[1])
        if (!def) continue
        let end = token.lastIndex
        if (def.paired) {
          if (input[end] === '*') end++
          else {
            const size = /^\s*\[\s*\\(?:big|Big|bigg|Bigg)\s*\]/.exec(input.slice(end, end + 30))
            if (size) end += size[0].length
          }
        }
        const args: string[] = []
        if (def.optional) {
          end = skipSpaces(input, end)
          if (input[end] === '[') {
            const option = /^\[([a-zA-Z0-9+*, -]{0,24})\]/.exec(input.slice(end, end + 26))
            if (!option) continue
            args.push(option[1])
            end += option[0].length
          } else args.push('')
        }
        while (args.length < def.args) {
          const start = skipSpaces(input, end)
          if (def.quantity && input[start] !== '{') break
          const group = readBraceGroup(input, start)
          if (group) {
            if (input[group.ce] !== '}') break
            args.push(input.slice(group.cs, group.ce))
            end = group.end
          } else {
            const arg = /^(?:\\[a-zA-Z]+|\\.|[a-zA-Z0-9])/.exec(input.slice(start))
            if (!arg) break
            args.push(arg[0])
            end = start + arg[0].length
          }
        }
        if (args.length !== def.args) continue
        if (def.hiddenSign && !/^[+-]$/.test(args[0])) continue
        if (def.numericArray && args.some(arg => !/^\s*\d{1,8}\s*$/.test(arg) || arg.length > 16)) continue
        const body = def.quantity ? quantityNotation(args) : def.coordinate ? coordinateNotation(args[0]) :
          def.value.replace(/#([123])/g, (_, n) => args[Number(n) - 1])
        if (body === undefined) continue
        remaining--
        room -= (def.coordinate ? body.length : def.value.length) + 2
        if (room < 0) break
        result += input.slice(index, m.index)
        // \newcommand{\ol}{\overline} consumes the next atom. A group around
        // the accent alone would leave it with a missing argument.
        // A split row or a delimiter alias must stay in the surrounding
        // scope. Grouping just \left( would hide the corresponding \right).
        const boundary = !def.args && (body === '\\\\' ||
          /^\\(?:left|right|middle)\s*(?:[()[\]|.]|\\(?:[{}|]|[lr]?(?:brace|angle|vert|Vert|floor|ceil)))$/.test(body))
        result += boundary || unary.test(body) || (body.startsWith('\\') && ordering.test(body.slice(1)))
          ? body + ' ' : '{' + expand(body, depth + 1) + '}'
        index = token.lastIndex = end
      }
      return result + input.slice(index)
    }
    return forKatex(expand(tex, 0))
  }
}
