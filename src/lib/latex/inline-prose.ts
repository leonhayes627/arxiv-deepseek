import { readBraceGroup } from './lex'

const answers = new Map([
  ['answerYes', { en: '[Yes]', zh: '[是]' }],
  ['answerNo', { en: '[No]', zh: '[否]' }],
  ['answerNA', { en: '[N/A]', zh: '[不适用]' }],
])

// A checklist mark belongs to the template. The following group is
// ordinary prose, not a key. Never infer this from a command name alone.
export function prosePackages() {
  let checklist = false, soul = false
  const blocked = new Set<string>()
  return {
    read(text: string) {
      for (const m of text.matchAll(/\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]{0,256}\]\s*)?\{([\w.,\s-]+)\}/g)) {
        for (const name of m[1].split(',').map(s => s.trim())) {
          if (/^neurips_202[1-6]$/.test(name)) checklist = true
          if (/^soul(?:utf8)?$/.test(name)) soul = true
        }
      }
      for (const m of text.matchAll(/\\(?:newcommand|renewcommand|providecommand|DeclareRobustCommand|[gex]?def|let)\*?\s*\{?\s*\\(answerYes|answerNo|answerNA|hl|ArxivZhHighlight)(?![A-Za-z@])/g)) blocked.add(m[1])
    },
    names() {
      return checklist ? [...answers.keys()].filter(name => !blocked.has(name)) : []
    },
    highlight() {
      return soul && !blocked.has('hl') && !blocked.has('ArxivZhHighlight')
    },
  }
}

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
