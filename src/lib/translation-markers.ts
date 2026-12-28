import { compactCode } from './latex/identifiers'
import type { ProtectedToken, Segment } from './types'

// A citation and its explicit proper name form one unit. Moving the unit
// across another such pair (or a section reference) is unambiguous when
// both texts contain the same distinct names immediately before the same
// markers. A lone citation, formula or format boundary stays fixed.
function namedCitationOrder(source: string, target: string, tokens: ProtectedToken[]) {
  if (!tokens.some(t => t.kind === 'cite')) return false
  const a = source.match(/⟦\d+⟧/g) ?? []
  const b = target.match(/⟦\d+⟧/g) ?? []
  if (a.length !== b.length || new Set(a).size !== a.length ||
      [...a].sort().join() !== [...b].sort().join()) return false
  const kind = (mark: string) => tokens[Number(mark.slice(1, -1))]?.kind
  const clean = (s: string) => s.replace(/[~\s]+/g, ' ')
  const en = clean(source), zh = clean(target)
  const anchored = new Set<string>()
  for (const mark of a) {
    if (kind(mark) !== 'cite') continue
    const before = en.slice(0, en.indexOf(mark)).trimEnd()
    const name = before.match(/(?<![\w./+-])(?:[A-Z][\w.+-]* ){0,3}[A-Z][\w.+-]*$/)?.[0]
    if (!name || name.length < 3 || name.length > 96 || /[.-]$/.test(name) ||
        !/(?:[a-z][A-Z]|[A-Za-z][\w.+-]*\d|[A-Z][a-z]+ [A-Z][a-z]+)/.test(name)) continue
    if (/^(?:Fig|Tab|Table|Example|Section|Chapter|Appendix|Figure|Algorithm|Step|Equation)(?=$|[-.\s]*\d)/i.test(name) ||
        en.indexOf(name) !== en.lastIndexOf(name) || zh.indexOf(name) !== zh.lastIndexOf(name)) continue
    const prefix = zh.slice(0, zh.indexOf(mark)).trimEnd()
    if (prefix.endsWith(name) && !/[\w./+-]$/.test(prefix.slice(0, -name.length))) anchored.add(mark)
  }
  if (!anchored.size) return false
  const signature = (marks: string[]) => {
    let boundary = 0
    const fixed: string[] = [], pairs: string[] = []
    for (const mark of marks) {
      if (anchored.has(mark)) pairs.push(boundary + ':' + mark)
      else {
        if (kind(mark) !== 'ref') boundary++
        fixed.push(mark)
      }
    }
    return JSON.stringify([fixed, pairs.sort()])
  }
  return signature(a) === signature(b)
}

/** "Calls foo_bar in Sec. 2" naturally becomes "在第 2 节调用 foo_bar".
 * A reference may cross an intact code span or a parenthesized percent
 * unit. It cannot enter a span, cross an actual measurement, formula,
 * command or another reference, or move between JSON items. */
export function referenceOrder(source: string, target: string, tokens: ProtectedToken[]) {
  if (!tokens.some(t => t.kind === 'cite' || t.kind === 'ref')) return false
  if (namedCitationOrder(source, target, tokens)) return true
  function signature(value: string) {
    const codes: string[] = []
    const compact = compactCode(value, tokens, original => {
      codes.push(original)
      return original.match(/^⟦\d+⟧/)![0]
    }, true)
    const atoms = new Set(codes.map(x => x.match(/^⟦\d+⟧/)![0]))
    for (const m of compact.matchAll(/[(（]\s*(⟦(\d+)⟧)\s*[)）]/g)) {
      if (tokens[Number(m[2])]?.raw === '\\%') atoms.add(m[1])
    }
    if (!atoms.size) return
    const fixed: string[] = [], refs: string[] = []
    let fence = 0
    for (const m of compact.matchAll(/⟦(\d+)⟧/g)) {
      const t = tokens[Number(m[1])]
      if (t?.kind === 'ref' || t?.kind === 'cite') refs.push(fence + ':' + m[0])
      else {
        if (!atoms.has(m[0])) fence++
        fixed.push(m[0])
      }
    }
    if (!refs.length) return
    return JSON.stringify([codes, [...atoms], fixed, refs])
  }
  const original = signature(source)
  return !!original && original === signature(target)
}

/** Numbered values are mandatory. When the service spells out an exact
 * *unique* identifier instead, replace this literal in place before running
 * the normal sentence, order, data, structural and length checks. A number,
 * formula, citation, or natural phrase is never inferred from a gap. */
export function recoverLiterals(text: string, sentence: string, aliases: ReadonlyMap<string, string>) {
  if (!aliases.size) return text
  // Resolve complete known aliases before their substrings. Otherwise the
  // "5%" in "15%" makes an independent "5%" look like a repeated literal.
  // Do not reorder the output or infer a value if the longer alias is absent.
  const keys = (sentence.match(/⟦\d+⟧/g) ?? []).filter(mark => aliases.has(mark))
  keys.sort((a, b) => aliases.get(b)!.length - aliases.get(a)!.length)
  for (const mark of keys) {
    const name = aliases.get(mark)
    if (!name || text.includes(mark)) continue
    const at = text.indexOf(name)
    if (at === -1 || at !== text.lastIndexOf(name)) continue
    const left = text.slice(0, at)
    const right = text.slice(at + name.length)
    if (/[\w./+%\-−]$/.test(left) || /^(?:[\w/+%\-]|\.\w)/.test(right)) continue
    text = left + mark + right
  }
  return text
}

/** A missing emphasis around an entire JSON item has a unique insertion
 * point. Styles on part of a sentence do not. Also allow a caption command
 * wrapping the entire array. Preserve any supplied boundaries in order. */
export function recoverEnvelope(text: string, sentence: string, segment: Segment) {
  if (!text || (!sentence.startsWith('⟦') && !sentence.endsWith('⟧'))) return text
  let piece = sentence
  const prefix: string[] = []
  const suffix: string[] = []
  const command = (mark: string) => segment.tokens[Number(mark.slice(1, -1))]?.raw ?? ''
  function wrapper(input: string) {
    const open = input.match(/^⟦\d+⟧/)?.[0]
    const close = input.match(/⟦\d+⟧$/)?.[0]
    if (!open || !close || !/^\\(?:caption|tablecaption|textbf|emph|textit|textsf|textsc|textnormal)\{$/.test(command(open)) ||
        command(close) !== '}') return
    // Two sibling styles at opposite ends are not an outer wrapper.
    let depth = 0
    for (const mark of input.match(/⟦\d+⟧/g) ?? []) {
      const raw = command(mark)
      if (raw.endsWith('{')) depth++
      else if (raw === '}') depth--
      else if (raw.startsWith('}')) return
      if (depth <= 0 && mark !== close) return
    }
    if (!depth) return { open, close }
  }
  if (segment.payload !== sentence) {
    const whole = wrapper(segment.payload)
    if (whole && segment.payload.startsWith(sentence)) {
      prefix.push(whole.open)
      piece = piece.slice(whole.open.length)
    }
    if (whole && segment.payload.endsWith(sentence)) {
      suffix.push(whole.close)
      piece = piece.slice(0, -whole.close.length)
    }
  }
  for (let i = 0; i < 4; i++) {
    const pair = wrapper(piece)
    if (!pair) break
    prefix.push(pair.open)
    suffix.unshift(pair.close)
    piece = piece.slice(pair.open.length, -pair.close.length)
  }
  if (!prefix.length && !suffix.length) return text
  let inner = text
  for (const mark of prefix) {
    if (inner.startsWith(mark)) inner = inner.slice(mark.length).trimStart()
    else if (inner.includes(mark)) return text
  }
  for (const mark of [...suffix].reverse()) {
    if (inner.endsWith(mark)) inner = inner.slice(0, -mark.length).trimEnd()
    else if (inner.includes(mark)) return text
  }
  if (!inner || [...prefix, ...suffix].some(mark => inner.includes(mark))) return text
  return prefix.join('') + inner + suffix.join('')
}
