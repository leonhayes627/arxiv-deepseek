import { argumentStart, readBraceGroup, readOptional } from './lex'

const answers = new Map([
  ['answerYes', { en: '[Yes]', zh: '[是]' }],
  ['answerNo', { en: '[No]', zh: '[否]' }],
  ['answerNA', { en: '[N/A]', zh: '[不适用]' }],
])

// A checklist mark belongs to the template. The following group is
// ordinary prose, not a key. Never infer this from a command name alone.
export function prosePackages() {
  let checklist = false, soul = false, tableNote = false
  const blocked = new Set<string>()
  return {
    read(text: string) {
      for (const m of text.matchAll(/\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]{0,256}\]\s*)?\{([\w.,\s-]+)\}/g)) {
        for (const name of m[1].split(',').map(s => s.trim())) {
          if (/^neurips_202[1-6]$/.test(name)) checklist = true
          if (/^soul(?:utf8)?$/.test(name)) soul = true
          if (name === 'tablefootnote') tableNote = true
        }
      }
      for (const m of text.matchAll(/\\(?:newcommand|renewcommand|providecommand|DeclareRobustCommand|[gex]?def|let)\*?\s*\{?\s*\\(answerYes|answerNo|answerNA|hl|ArxivZhHighlight|tablefootnote)(?![A-Za-z@])/g)) blocked.add(m[1])
    },
    names() {
      return checklist ? [...answers.keys()].filter(name => !blocked.has(name)) : []
    },
    tableNote() {
      return tableNote && !blocked.has('tablefootnote')
    },
    highlight() {
      return soul && !blocked.has('hl') && !blocked.has('ArxivZhHighlight')
    },
  }
}

/** A single parameter wrapped only in grouping, text style and a literal
 * colour. No arbitrary macro expansion, key, file path or repeated parameter. */
export function printedProse(body: string) {
  if (body.length > 384 || !body.includes('#1') || body.indexOf('#') !== body.lastIndexOf('#')) return false
  // Unnumbered footnote wrappers common in journal acknowledgements.
  if (/^\\begingroup\s*\\renewcommand\s*(?:\\thefootnote|\{\\thefootnote\})\s*\{\s*\}\s*\\footnote\s*\{\s*#1\s*\}\s*\\addtocounter\s*\{footnote\}\s*\{-1\}\s*\\endgroup$/.test(body)) return true
  let current = body, styled = false
  for (let depth = 0; depth < 10; depth++) {
    if (current === '#1') return styled
    const command = /^\\(color|textcolor|textbf|textit|textsl|textsf|textrm|emph|underline|textsc|bfseries|itshape|sffamily|normalfont)(?![A-Za-z@])\s*/.exec(current)
    if (command) {
      styled = true
      current = current.slice(command[0].length)
      if (/^(?:text)?color$/.test(command[1])) {
        const key = /^\{\s*[A-Za-z][A-Za-z0-9!.-]{0,48}\s*\}\s*/.exec(current)
        if (!key) return false
        current = current.slice(key[0].length)
      }
      if (/^(?:color|bfseries|itshape|sffamily|normalfont)$/.test(command[1])) continue
    }
    const group = readBraceGroup(current, 0)
    if (!group || current[group.ce] !== '}' || group.end !== current.length) return false
    current = current.slice(group.cs, group.ce).trim()
  }
  return false
}

// Pandoc emits \hypertarget{key}{%\n\section{Title}\label{key}}.
// Opening arbitrary anchor bodies would also expose code and link keys.
export function anchoredHeading(source: string, end: number) {
  const key = readBraceGroup(source, argumentStart(source, end))
  if (!key || key.ce - key.cs > 512 || source[key.ce] !== '}') return
  const target = readBraceGroup(source, argumentStart(source, key.end))
  if (!target || target.ce - target.cs > 4096 || source[target.ce] !== '}') return
  const cs = argumentStart(source, target.cs)
  const title = /^\\(?:(?:sub){0,2}section|chapter|part|(?:sub)?paragraph)\b\*?/.exec(source.slice(cs, cs + 28))
  if (!title) return
  const opt = argumentStart(source, cs + title[0].length)
  const group = readBraceGroup(source, argumentStart(source, readOptional(source, opt) ?? opt))
  if (!group || source[group.ce] !== '}' || group.end > target.ce) return
  const rest = source.slice(group.end, target.ce)
  if (!/^\s*(?:\\label\s*\{[^{}%\n]{1,512}\}\s*)?$/.test(rest)) return
  return { cs, ce: group.end, end: target.end }
}

export const noteSize = /^(?:tiny|scriptsize|footnotesize|small|normalsize)$/

export function highlightProse(text: string) {
  return text.length <= 2400 && !/[\\$%{}&#_~^]|\n\s*\n/.test(text) &&
    (text.match(/\b[A-Za-z][a-z]+\b/g)?.length ?? 0) >= 3
}

export function answerMark(name: string) {
  return answers.get(name)
}

// Some one-argument revision commands simply print #1. A short phrase
// consisting mostly of references can stay a single protected token. Do
// not hide a real sentence merely because it contains a citation as well.
export function hasRevisionProse(text: string) {
  const words = text.replace(/\\[A-Za-z@]*(?:ref|cite)\*?\s*(?:\[[^\]]*\]\s*){0,2}\{[^{}]*\}/g, ' ')
    .replace(/\\(?:[A-Za-z@]+| )/g, ' ')
  if (/[\\$%&#{}]/.test(words)) return false
  return (words.match(/\b[A-Za-z][a-z]{1,}\b/g)?.length ?? 0) >= 5
}

/** Read just one complete braced argument from an older protected token. */
export function printedArgument(raw: string, name: string) {
  if (raw.length > 4096) return
  const group = readBraceGroup(raw, name.length + 1)
  if (!group || group.end !== raw.length || raw[group.ce] !== '}') return
  return raw.slice(group.cs, group.ce).trim()
}
