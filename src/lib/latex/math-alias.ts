import { activeSource } from './inputs'

/** Only an exact, parameter-free definition can act as a delimiter.
 * An inconsistent redefinition anywhere in the manuscript disables it.
 * No TeX is expanded, and the scanner keeps all original byte ranges. */
export type MathEdge = { mode: 'math-edge'; env: string; open: boolean }
export type MathAliases = Map<string, MathEdge | undefined>
const display = /^(?:(?:equation|align|alignat|flalign|gather|multline|eqnarray|dmath)\*?|displaymath)$/

export function collectMathEdges(clean: string, edges: MathAliases) {
  const definition = /\\(?:(?:newcommand|renewcommand|providecommand|DeclareRobustCommand)\*?\s*(?:\{\s*\\([a-zA-Z@]+)\s*\}|\\([a-zA-Z@]+))\s*(?:\[\s*0\s*\]\s*)?|(?:[gex]?def|let)\s*\\([a-zA-Z@]+)\s*)/g
  const delimiter = /\{\s*\\(?:(begin|end)\s*\{\s*([a-zA-Z]+\*?)\s*\}|([\[\]]))\s*\}/y
  for (const m of clean.matchAll(definition)) {
    const name = m[1] ?? m[2] ?? m[3]
    delimiter.lastIndex = m.index + m[0].length
    const d = delimiter.exec(clean)
    const prior = edges.get(name)
    if (!d || (d[2] && !display.test(d[2]))) {
      edges.set(name, undefined)
      continue
    }
    const env = d[2] || 'displaymath'
    const open = d[1] === 'begin' || d[3] === '['
    edges.set(name, !edges.has(name) || (prior?.open === open && prior.env === env)
      ? { mode: 'math-edge', env, open } : undefined)
  }
}

type Boundary = { env: string; start: number; body: number; alias: boolean }
type Block = { env: string; body: number; close: number; end: number }

/** Pair simple declarations with each other or with a literal delimiter.
 * Leave literal pairs to the standard scanner. Don't cross another display,
 * a section boundary or a commented/verbatim example looking for a match. */
export function aliasDisplays(visible: string, macros: ReadonlyMap<string, MathEdge | { mode: string }>) {
  const ranges = new Map<number, Block>()
  if (![...macros.values()].some(spec => spec.mode === 'math-edge')) return ranges
  const commands = /\\(begin|end)\s*\{\s*([a-zA-Z]+\*?)\s*\}|\\([a-zA-Z@]+|[\s\S])/g
  let pending: Boundary | undefined
  for (const m of visible.matchAll(commands)) {
    const name = m[3]
    if (/^(?:document|abstract|figure|table|algorithm)\*?$/.test(m[2]) ||
        /^(?:part|chapter|(?:sub){0,2}section|paragraph|newcommand|renewcommand|providecommand|DeclareRobustCommand|[gex]?def|let)$/.test(name)) {
      pending = undefined
      continue
    }
    const def = name && macros.get(name)
    const alias = !!def && def.mode === 'math-edge' && 'env' in def
    const bracket = name === '[' || name === ']'
    if (!alias && !bracket && !display.test(m[2])) continue
    const env = alias ? def.env : bracket ? 'displaymath' : m[2]
    const end = m.index + m[0].length
    if (alias ? def.open : bracket ? name === '[' : m[1] === 'begin') {
      pending = { env, start: m.index, body: end, alias }
    } else {
      if (pending && pending.env === env && (pending.alias || alias)) {
        ranges.set(pending.start, { env, body: pending.body, close: m.index, end })
      }
      pending = undefined
    }
  }
  return ranges
}

/** AMS measures overflowing equations by collecting everything up to a
 * literal closing token. Unwrap only paired delimiters in the build copy,
 * retaining the body, labels, comments, line numbers and original source. */
export function explicitDisplays(text: string, macros: ReadonlyMap<string, MathEdge | { mode: string }>) {
  if (![...macros.values()].some(spec => spec.mode === 'math-edge')) return text
  const visible = activeSource(text)
  const header = /\\begin\s*\{document\}/.exec(visible)
  const stop = /\\end\s*\{document\}/.exec(visible)
  let pos = 0, result = ''
  for (const [start, { env, body, close, end }] of aliasDisplays(visible, macros)) {
    if ((header && start < header.index) || (stop && end > stop.index)) continue
    const begin = text.slice(start, body), finish = text.slice(close, end)
    const bracket = env === 'displaymath' && !/^\\(?:begin|end)\s*\{/.test(begin + finish) &&
      !/^\\end\s*\{/.test(finish)
    const open = bracket ? '\\[' : '\\begin{' + env + '}'
    const shut = bracket ? '\\]' : '\\end{' + env + '}'
    result += text.slice(pos, start) + (/^\\(?:begin\s*\{|\[)/.test(begin) ? begin : open) +
      text.slice(body, close) + (/^\\(?:end\s*\{|\])/.test(finish) ? finish : shut)
    pos = end
  }
  return pos ? result + text.slice(pos) : text
}
