import path from 'node:path'
import { argumentStart, readBraceGroup, visibleSource } from './lex'
import { inactiveRanges, inputEvents, readInput, type FileExists, type FileInput, type InputDefinitions } from './inputs'
export { visibleSource } from './lex'
import type { Segment } from '../types'

export const texExtension = /\.(?:tex|ltx|latex)$/i

// A source bundle may use main.pdf as a figure in main.tex. The final
// driver can otherwise truncate that file while it is still reading it.
// Also avoid creating a PDF that would shadow an extensionless graphic
// on a later pass. Only the generated outputs get a different stem.
export function alternateJobName(main: string, project: readonly string[]) {
  const stem = path.posix.basename(main).replace(texExtension, '').toLowerCase()
  const files = project.map(file => path.posix.basename(file).toLowerCase())
  if (!files.some(file => /\.(?:pdf|png|jpe?g|eps|mps|ps)$/.test(file) &&
      file.slice(0, file.lastIndexOf('.')) === stem)) return
  const names = new Set(files.map(file => file.split('.')[0]))
  for (let i = 1; ; i++) {
    const name = 'arxivzh' + i
    if (!names.has(name)) return name
  }
}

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

// Keep exact matches and TeX search order first. On Windows a differently
// cased literal can still be opened by TeX. Never infer a path on Linux,
// merge Unicode spellings or pick between two potential files.
// One lazy filename index per synchronous, read-only pass. Never cache a
// source map across calls: even a same-size revision can rename a chapter.
export function sourceResolver(sources: ReadonlyMap<string, string>, legacyPaths = false) {
  let folded: Map<string, string | null> | undefined
  let indexedSize = 0
  const key = (rel: string) => rel.replace(/[A-Z]/g, c => c.toLowerCase())
  return (target: string, bases: string[]) => {
    if (!target || /^(?:\/|[A-Za-z]:)|[\\\0]/.test(target)) return
    const name = texExtension.test(target) ? target : target + '.tex'
    const candidates = bases.map(base => path.posix.join(base, name)).filter(rel => !rel.startsWith('../'))
    for (const rel of candidates) if (sources.has(rel)) return { file: rel, requested: rel }
    if (legacyPaths || process.platform !== 'win32' || !candidates.length) return
    if (!folded || indexedSize !== sources.size) {
      folded = new Map()
      indexedSize = sources.size
      for (const rel of sources.keys()) {
        const lower = key(rel)
        folded.set(lower, folded.has(lower) ? null : rel)
      }
    }
    let found: { file: string; requested: string } | undefined
    for (const rel of candidates) {
      const file = folded.get(key(rel))
      if (file === null || (file && (!sources.has(file) || (found && file !== found.file)))) return null
      if (file && !found) found = { file, requested: rel }
    }
    return found
  }
}

/** The event scanner masks comments to preserve source positions. Inside a
 * filename TeX actually removes a commented line break and the indentation
 * that follows. Re-read just a literal call with the same source bounds. */
export function literalInput(source: string, ref: FileInput): FileInput {
  if (ref.dynamic || (!ref.target.includes('\n') && !ref.directory?.includes('\n')) ||
      !source.slice(ref.start, ref.end).includes('%')) return ref
  if (ref.name === 'includeonly') {
    const start = argumentStart(source, ref.start + '\\includeonly'.length)
    if (source[start] !== '{' || source[ref.end - 1] !== '}') return ref
    const target = source.slice(start + 1, ref.end - 1).replace(/%[^\n]*\n[ \t]*/g, '')
    return /[\\#{}%]/.test(target) ? ref : { ...ref, target }
  }
  const raw = readInput(source, ref.start)
  return raw && !raw.dynamic && raw.name === ref.name && raw.end === ref.end ? raw : ref
}

// The branch selector receives the masked filename, not its source span.
// Build a mapping only for the uncommon multi-line paths. If two spellings
// mask to the same value, neither is sufficient evidence to skip a branch.
function continuedPaths(source: string) {
  const aliases = new Map<string, string | null>()
  const text = visibleSource(source)
  for (const m of text.matchAll(/\\(?:Input)?IfFileExists(?![A-Za-z@])|\\[\s\S]/g)) {
    if (m[0].length === 2) continue
    const at = argumentStart(text, m.index! + m[0].length)
    if (text[at] !== '{') continue
    const masked = readInput('\\input' + text.slice(at, at + 4098), 0)
    if (!masked?.target.includes('\n') || masked.dynamic) continue
    const raw = readInput('\\input' + source.slice(at, at + 4098), 0)
    if (!raw || raw.dynamic || raw.end !== masked.end) continue
    const prior = aliases.get(masked.target)
    aliases.set(masked.target, prior === undefined || prior === raw.target ? raw.target : null)
  }
  return aliases
}

/** Absence of a class, graphic or style cannot be inferred from the map of
 * source files. Leave both branches intact for types outside that map. */
export function inputExists(sources: Map<string, string>, main: string, file: string,
  resolve = sourceResolver(sources), legacyPaths = false): FileExists {
  const bases = [path.posix.dirname(main), path.posix.dirname(file)]
  let aliases: ReturnType<typeof continuedPaths> | undefined
  const exists: FileExists = target => {
    if (!legacyPaths && target.includes('\n')) {
      const original = (aliases ??= continuedPaths(sources.get(file) ?? '')).get(target)
      if (original === null) return
      if (original !== undefined) target = original
    }
    if (!target || /^(?:\/|[A-Za-z]:)|[\\#{}\0]/.test(target)) return
    if (!texExtension.test(target) && path.posix.extname(target)) return
    const present = resolve(target, bases)
    if (present === null) return
    if (present) return true
    if (texExtension.test(target) && !path.posix.join(bases[0], target).startsWith('../')) return false
  }
  if (sources.get(file)?.includes('\\iftoggle')) exists.toggles = fixedToggles(sources, main)
  return exists
}

export function documentOrder<T extends Pick<Segment, 'file' | 'start'>>(
  main: string, sources: Map<string, string>, rows: T[],
  { legacyPaths = false }: { legacyPaths?: boolean } = {},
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
  const resolve = sourceResolver(sources, legacyPaths)
  let only: Set<string> | undefined
  let dynamicInputs = false

  function* walk(file: string, imported?: string): Generator<[string, string?]> {
    if (visited.has(file)) return
    visited.add(file)
    const source = sources.get(file) ?? ''
    const exists = inputExists(sources, main, file, resolve, legacyPaths)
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
      const ref = legacyPaths ? event.value : literalInput(source, event.value)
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
      const resolved = resolve(ref.target, bases)
      if (!resolved || visited.has(resolved.file)) continue
      const target = resolved.file
      // TeX compares \includeonly against the name in \include, before
      // Windows resolves a possibly differently cased path on disk.
      if (only && /^(?:include|subfileinclude|(?:sub)?includefrom)$/.test(ref.name) &&
          !only.has(path.posix.relative(root, resolved.requested).replace(texExtension, ''))) {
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
  const m = /^\\([A-Za-z]+)(?:\s*_\s*(?:\{(\d{1,4}(?:\.\d{1,4})?)\}|(\d)))?$/.exec(value)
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
