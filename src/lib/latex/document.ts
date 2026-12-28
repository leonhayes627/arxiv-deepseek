import path from 'node:path'
import { argumentStart, readBraceGroup, visibleSource } from './lex'
import { inactiveRanges, inputEvents, type FileExists, type InputDefinitions } from './inputs'
export { visibleSource } from './lex'
import type { Segment } from '../types'

export const texExtension = /\.(?:tex|ltx|latex)$/i

export { mathNotation } from './reader-math'

// A common arXiv switch is declared once, before the first conditional,
// then consulted in input files. Only trust a literal top-level pair in
// the main file. Any later assignment (including inside a macro), dynamic
// name or redefinition makes that resolution unsafe.
function fixedToggles(sources: Map<string, string>, main: string) {
  const root = sources.get(main)
  if (!root?.includes('\\newtoggle') || sources.size > 256) return
  const header = visibleSource(root.slice(0, 16384))
  const prefix = /^\s*\\documentclass\s*(?:\[[^\]]{0,512}\]\s*)?\{[\w.-]+\}\s*(?:\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]{0,512}\]\s*)?\{[\w.,\s-]+\}\s*)+/.exec(header)
  if (!prefix || !/\{(?:[\w.-]+\s*,\s*)*etoolbox\s*[,}]/.test(prefix[0])) return
  const entries = new Map<string, boolean>()
  const pair = /\\newtoggle\s*\{([\w.-]{1,64})\}\s*\\toggle(true|false)\s*\{\1\}\s*/y
  pair.lastIndex = prefix[0].length
  for (let m; (m = pair.exec(header));) entries.set(m[1], m[2] === 'true')
  if (!entries.size) return
  let budget = 4 * 1024 * 1024
  const used = new Set<string>()
  for (const raw of sources.values()) {
    if ((budget -= raw.length) < 0) return
    if (!raw.includes('toggle') ||
        !/\\(?:newtoggle|providetoggle|settoggle|toggletrue|togglefalse|[gex]?def|let|(?:re)?newcommand|providecommand|csname)\b/.test(raw)) continue
    const visible = visibleSource(raw)
    if (/\\(?:[gex]?def|let|(?:re)?newcommand|providecommand)\s*\{?\s*\\iftoggle\b|\\csname\s*(?:if|set)?toggle/.test(visible)) return
    for (const m of visible.matchAll(/\\(newtoggle|providetoggle|settoggle|toggletrue|togglefalse)\b\s*(?:\{([\w.-]{1,64})\})?/g)) {
      if (!m[2]) return
      const key = m[1] === 'newtoggle' ? 'new:' + m[2] : 'set:' + m[2]
      if (used.has(key)) entries.delete(m[2])
      used.add(key)
    }
  }
  return entries
}

// XeLaTeX runs with the main file's directory as its working directory.
// Only an active import changes search priority for nested input commands.
function resolveFile(sources: Map<string, string>, target: string, bases: string[]) {
  if (!target || /^(?:\/|[A-Za-z]:)|[\\\0]/.test(target)) return
  const name = texExtension.test(target) ? target : target + '.tex'
  for (const base of bases) {
    const rel = path.posix.join(base, name)
    if (!rel.startsWith('../') && sources.has(rel)) return rel
  }
}

/** Absence of a class, graphic or style cannot be inferred from the map of
 * source files. Leave both branches intact for types outside that map. */
export function inputExists(sources: Map<string, string>, main: string, file: string): FileExists {
  const bases = [path.posix.dirname(main), path.posix.dirname(file)]
  const exists: FileExists = target => {
    if (!target || /^(?:\/|[A-Za-z]:)|[\\#{}\0]/.test(target)) return
    if (!texExtension.test(target) && path.posix.extname(target)) return
    if (resolveFile(sources, target, bases)) return true
    if (texExtension.test(target) && !path.posix.join(bases[0], target).startsWith('../')) return false
  }
  if (sources.get(file)?.includes('\\iftoggle')) exists.toggles = fixedToggles(sources, main)
  return exists
}

export function documentOrder<T extends Pick<Segment, 'file' | 'start'>>(
  main: string, sources: Map<string, string>, rows: T[],
): T[] {
  const grouped = new Map<string, T[]>()
  for (const row of rows) {
    if (!grouped.has(row.file)) grouped.set(row.file, [])
    grouped.get(row.file)!.push(row)
  }
  const ordered: T[] = []
  const visited = new Set<string>()
  const excluded = new Set<string>()
  const definitions: InputDefinitions = new Map()
  const root = path.posix.dirname(main)
  let only: Set<string> | undefined
  let dynamicInputs = false

  function* walk(file: string, imported?: string): Generator<[string, string?]> {
    if (visited.has(file)) return
    visited.add(file)
    const source = sources.get(file) ?? ''
    const exists = inputExists(sources, main, file)
    const hidden = inactiveRanges(source, exists)
    const parts = [...(grouped.get(file) ?? [])].sort((a, b) => a.start - b.start)
    let cursor = 0, range = 0
    function appendBefore(pos: number) {
      while (cursor < parts.length && parts[cursor].start < pos) {
        const row = parts[cursor++]
        while (range < hidden.length && hidden[range].end <= row.start) range++
        if (!hidden[range] || row.start < hidden[range].start) ordered.push(row)
      }
    }

    const events = inputEvents(source, definitions, exists)
    for (;;) {
      const event = events.next()
      if (event.done) { appendBefore(event.value); break }
      const ref = event.value
      if (ref.name === 'includeonly') {
        only = ref.dynamic ? undefined : new Set(ref.target.split(',').map(s => path.posix.normalize(s.trim()).replace(texExtension, '')))
        continue
      }
      if (ref.dynamic) {
        if (!/\.(?:sty|cls|bbl|bib|aux|pdf|png|jpg|eps|tikz|pgf)$/i.test(ref.target)) dynamicInputs = true
        continue
      }
      if (ref.directory && /^(?:\/|[A-Za-z]:)|[\\\0]/.test(ref.directory)) continue
      const dir = ref.directory === undefined ? undefined :
        path.posix.join(ref.name.startsWith('sub') ? imported ?? root : root, ref.directory)
      const bases = dir ? [dir] : [imported ?? root, root, path.posix.dirname(file)]
      const target = resolveFile(sources, ref.target, bases)
      if (!target || visited.has(target)) continue
      if (only && /^(?:include|subfileinclude|(?:sub)?includefrom)$/.test(ref.name) &&
          !only.has(path.posix.relative(root, target).replace(texExtension, ''))) {
        excluded.add(target)
        continue
      }
      const before = ref.name === 'InputIfFileExists' ? readBraceGroup(source, argumentStart(source, ref.end)) : null
      appendBefore(before?.end ?? ref.start)
      yield [target, dir ?? (ref.name.startsWith('subfile') ? path.posix.dirname(target) : imported)]
    }
  }
  function visit(file: string) {
    const stack = [walk(file)]
    while (stack.length) {
      const next = stack.at(-1)!.next()
      if (next.done) stack.pop()
      else if (!visited.has(next.value[0])) stack.push(walk(...next.value))
    }
  }
  visit(main)
  // Only genuinely computed inputs reach this fallback. Static imports and
  // unused command definitions must not enqueue every template in an archive.
  if (dynamicInputs) for (const file of grouped.keys()) if (!excluded.has(file)) visit(file)
  return ordered
}

// A paper name is sometimes a single mathematical symbol. The reader
// should not lose it when a title or paragraph uses the command in prose.
// Only recognize a literal symbol with an optional decimal subscript.
const greekNames = new Map(
  'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega'
    .split(' ').map((name, i) => [name, 'αβγδεζηθικλμνξοπρστυφχψω'[i]]),
)
function symbolName(raw: string) {
  const math = /^\s*(?:\$([^$]+)\$|\\\(([^$]+)\\\)|\\ensuremath\{([^$]+)\})\s*$/.exec(raw)
  if (!math) return
  const value = (math[1] ?? math[2] ?? math[3]).trim().replace(/^\\(?:bm|boldsymbol|mathbf)\s*\{(.+)\}$/, '$1').trim()
  const m = /^\\([A-Za-z]+)(?:\s*_\s*(?:\{(\d{1,4})\}|(\d)))?$/.exec(value)
  if (!m) return
  const base = greekNames.get(m[1].toLowerCase())
  if (!base || (m[1] !== m[1].toLowerCase() && !/^(?:Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Upsilon|Phi|Psi|Omega)$/.test(m[1]))) return
  return (m[1][0] === m[1][0].toUpperCase() ? base.toUpperCase() : base) +
    (m[2] ?? m[3] ?? '').replace(/\d/g, digit => '₀₁₂₃₄₅₆₇₈₉'[Number(digit)])
}

/** Resolve short text-only paper macros, including aliases like \emph{\method{}}. */
export function paperNames(sources: Iterable<string>): Map<string, string> {
  const defs = new Map<string, string>()
  for (const source of sources) {
    const text = visibleSource(source)
    for (const m of text.matchAll(/\\(?:newcommand|providecommand|def)\*?\s*(?:\{\\([A-Za-z]+)\}|\\([A-Za-z]+))\s*(?=\{)/g)) {
      const g = readBraceGroup(text, m.index! + m[0].length)
      if (g && g.ce - g.cs < 120) defs.set(m[1] ?? m[2], text.slice(g.cs, g.ce))
    }
  }
  const names = new Map<string, string>()
  for (let pass = 0; pass < 5; pass++) {
    let added = 0
    for (const [key, raw] of defs) {
      if (names.has(key)) continue
      const value = symbolName(raw) ?? raw.replace(/\\(?:xspace|emph|textbf|textit|textsc|texttt|textrm|bf|it)\b/g, '')
        .replace(/\\([A-Za-z]+)\b/g, (m, k: string) => names.get(k) ?? m)
        .replace(/[{}]/g, '').trim()
      if (/^[\p{L}\d][\p{L}\d₀-₉ .,+/–-]{0,70}$/u.test(value)) {
        names.set(key, value)
        added++
      }
    }
    if (!added) break
  }
  return names
}
