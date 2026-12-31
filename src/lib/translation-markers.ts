import { compactCode } from './latex/identifiers'
import type { ProtectedToken, Segment } from './types'

// Some replies substitute two ASCII or full-width square brackets for
// each mathematical double bracket. Never interpret single brackets,
// citation numbers, JSON examples or partially matching IDs as TeX tokens.
export function normalizeMarkers(source: string, reply: string) {
  const normalized = reply.replace(/⟦[\t\p{Zs}]*([0-9０-９]+)[\t\p{Zs}]*⟧/gu,
    (_, n) => '⟦' + n.normalize('NFKC') + '⟧')
  if (!source.includes('⟦') || /[\[\]［］]/.test(source) || !/\[\[|［［/.test(normalized)) return normalized
  const candidate = normalized.replace(/(\[\[|［［)[\t\p{Zs}]*([0-9０-９]{1,6})[\t\p{Zs}]*(\]\]|］］)/gu,
    (raw, left, n, right) => (left === '[[') === (right === ']]') ? '⟦' + n.normalize('NFKC') + '⟧' : raw)
  if (/[\[\]［］]/.test(candidate)) return normalized
  const expected = source.match(/⟦\d+⟧/g)
  return expected && candidate.match(/⟦\d+⟧/g)?.join() === expected.join() ? candidate : normalized
}

function adjacentPair(source: string, value: string) {
  const a = source.match(/⟦\d+⟧/g) ?? [], b = value.match(/⟦\d+⟧/g) ?? []
  const i = a.findIndex((id, index) => id !== b[index])
  if (i < 0 || !a[i + 1] || a.length !== b.length || new Set(a).size !== a.length) return
  const left = a[i], right = a[i + 1]
  if (b[i] !== right || b[i + 1] !== left || a.slice(i + 2).join() !== b.slice(i + 2).join()) return
  return [left, right]
}

// Two occurrences of the very same citation or rendered name can trade
// places in Chinese. Canonicalize only a single adjacent transposition.
// The compiled text and the reader's text are byte-for-byte unchanged.
export function repeatedPair(source: string, value: string, tokens: ProtectedToken[]) {
  const pair = adjacentPair(source, value)
  if (!pair) return
  const [left, right] = pair
  const x = tokens[Number(left.slice(1, -1))], y = tokens[Number(right.slice(1, -1))]
  if (!x || !y || x.kind !== y.kind || x.raw !== y.raw || x.display !== y.display) return
  const cite = x.kind === 'cite' && /^\\cite\{[\w.:/-]+\}$/.test(x.raw)
  const name = x.kind === 'cmd' && /^\\[a-zA-Z]+\{\}$/.test(x.raw) && /^[A-Za-z][\w.+ -]{0,95}$/.test(x.display)
  if (!cite && !name) return
  const boundary = (text: string, id: string) => text.slice(0, text.indexOf(id)).match(/[.!?;。！？；]/g)?.length ?? 0
  const sentence = boundary(source, left)
  if (sentence !== boundary(source, right) || sentence !== boundary(value, right) || sentence !== boundary(value, left)) return
  return value.replace(/⟦\d+⟧/g, id => id === left ? right : id === right ? left : id)
}

function sameLabel(raw: string, ref: string, en: string, zh: string) {
  const key = /^\\ref\{(tab(?:le)?|sec(?:tion)?|fig(?:ure)?|app(?:endix)?)[:_.-][\w.:/-]+\}$/i.exec(raw)?.[1].toLowerCase()
  const label = /\b(?:see|in) (table|section|sec|figure|fig|appendix) *$/i.exec(en.slice(0, en.indexOf(ref)))?.[1].toLowerCase()
  const at = zh.indexOf(ref)
  const cue = /(?:在|见) *(表|图|附录|第) *$/.exec(zh.slice(0, at))?.[1]
  if (!label || !key || !cue) return false
  if (label === 'table') return cue === '表' && key.startsWith('tab')
  if (label === 'appendix') return cue === '附录' && /^(app|sec)/.test(key)
  if (label.startsWith('fig')) return cue === '图' && key.startsWith('fig')
  return cue === '第' && key.startsWith('sec') && /^ *节/.test(zh.slice(at + ref.length))
}

// Bind a single citation to a verbatim, unique mixed-case or versioned
// name. A version number may travel only with that complete name.
function citedName(text: string, ref: string) {
  const before = text.slice(0, text.indexOf(ref)).trimEnd().replace(/（/g, ' (').replace(/）/g, ')')
  const name = /(?<![\w./+(-])([A-Z][A-Za-z0-9-]{1,46}[A-Za-z0-9]|\([A-Z][A-Za-z]{1,30}[A-Z]\))$/.exec(before)?.[1]
  if (!name || !/[a-z][A-Z]|^[A-Z]{2,}-v\d+$/.test(name)) return
  const bare = name.replace(/[()]/g, '')
  if ((text.match(/[\w-]+/g) ?? []).filter(word => word === bare).length !== 1) return
  return { name, text: before.slice(0, -name.length) + text.slice(text.indexOf(ref)) }
}

function clauseSignature(text: string) {
  return text.replace(/⟦\d+⟧/g, '').match(/\d+(?:\.\d+)?|[.!?;。！？；]/g)
    ?.map(item => item.replace(/^[.!?。！？]$/, '.').replace('；', ';')).join('|') ?? ''
}

// "We compare \method{} in Table~\ref{tab:...}" often puts the table
// first in Chinese. Require matching labels or an intact name-citation
// pair. Other markers, numbers and clauses stay fixed.
function namedReferenceOrder(source: string, target: string, tokens: ProtectedToken[]) {
  const pair = adjacentPair(source, target)
  if (!pair) return false
  const token = (mark: string) => tokens[Number(mark.slice(1, -1))]
  const [ref, name] = token(pair[0])?.kind === 'cmd' ? [pair[1], pair[0]] : pair
  const section = token(ref), method = token(name)
  if (method?.kind !== 'cmd' || !/^\\[a-zA-Z]+(?:\{\})?$/.test(method.raw) ||
      !/^[A-Z][A-Za-z\d._+-]{1,62}[A-Za-z\d]$/.test(method.display) ||
      source.includes(method.display) || target.includes(method.display)) return false
  const clean = (s: string) => s.replace(/[~\s]+/g, ' ').replace(/\b(Fig|Sec)\.(?=\s*⟦)/gi, '$1')
  let en = clean(source), zh = clean(target)
  if (section?.kind === 'cite' && /^\\cite\{[\w.:/-]+\}$/.test(section.raw)) {
    const a = citedName(en, ref), b = citedName(zh, ref)
    if (!a || !b || a.name !== b.name) return false
    en = a.text
    zh = b.text
  } else if (section?.kind !== 'ref' || !sameLabel(section.raw, ref, en, zh)) return false
  const fence = (s: string, id: string) => clauseSignature(s.slice(0, s.indexOf(id)))
  const anchor = fence(en, ref)
  return anchor === fence(en, name) && anchor === fence(zh, ref) && anchor === fence(zh, name)
}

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
        !/(?:^[A-Z]{3,24}$|[a-z][A-Z]|[A-Za-z][\w.+-]*\d|[A-Z][a-z]+ [A-Z][a-z]+)/.test(name)) continue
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

// In Chinese the hardware specification often precedes the elapsed time.
// Accept just a single exchange of complete, distinct measurements. Keep
// the decimal spelling, unit, spacing ID and optional approximation together.
// All other markers and all sentence boundaries are barriers.
function measuredPair(source: string, target: string, tokens: ProtectedToken[]) {
  if (!tokens.some(t => t.raw === '\\,')) return false
  function units(text: string) {
    const spans = new Map<string, string>()
    const pattern = /(?<![\w.+−/-])(\d+(?:\.\d+)?)(⟦(\d+)⟧)(ns|ms|s|[KMGT]i?B|[kMGT]Hz)(?![\w/])/g
    const compact = text.replace(pattern, (whole, _value, mark, id, unit) => {
      if (tokens[Number(id)]?.raw !== '\\,') return whole
      spans.set(mark, unit + ':' + whole)
      return mark
    })
    // Collapse an immediately attached approximation only if the *same*
    // original marker stays on the same measurement in the other text.
    const grouped = compact.replace(/(⟦(\d+)⟧)\s*(?=⟦(\d+)⟧)/g, (raw, mark, id, next) => {
      const key = '⟦' + next + '⟧'
      if (!spans.has(key) || tokens[Number(id)]?.kind !== 'math' ||
          !/^\$\\(?:sim|approx)\$$/.test(tokens[Number(id)]?.raw)) return raw
      spans.set(key, spans.get(key) + ':' + mark)
      return ''
    })
    return { grouped, spans }
  }
  const a = units(source), b = units(target)
  const pair = adjacentPair(a.grouped, b.grouped)
  if (!pair || a.spans.size !== b.spans.size || a.spans.size < 2) return false
  for (const [key, unit] of a.spans) if (unit !== b.spans.get(key)) return false
  const [left, right] = pair
  if (!a.spans.has(left) || !a.spans.has(right) ||
      a.spans.get(left)!.split(':')[0] === a.spans.get(right)!.split(':')[0]) return false
  // A leading relation could apply to the newly adjacent operand.
  for (const { grouped } of [a,b]) for (const id of pair) {
    if (/(?:⟧|[+<>=≤≥±−-])\s*$/.test(grouped.slice(0,grouped.indexOf(id)))) return false
  }
  const boundary = (text: string, id: string) => text.slice(0, text.indexOf(id))
    .match(/[。！？；;!?]|\.(?!\d)|\b(?:if|unless|when|otherwise)\b|如果|除非|否则/gi)?.length ?? 0
  const before = boundary(a.grouped, left)
  return before === boundary(a.grouped, right) && before === boundary(b.grouped, right) &&
    before === boundary(b.grouped, left)
}

// "72% of its run() calls" often becomes "run() 调用中有 72%".
// Require one exact, complete call. No other rate, clause, condition or
// formatting token may cross it, and the measured value cannot change.
function rateOfCalls(source: string, target: string, tokens: ProtectedToken[]) {
  if (!/\bof (?:(?:its|the|all) )?⟦\d+⟧/.test(source) || !target.includes('调用')) return false
  const calls = new Map<string, string>()
  const en = compactCode(source, tokens, (span, name) => {
    if (!name.includes('(')) return span
    const mark = span.match(/^⟦\d+⟧/)![0]
    calls.set(mark, span)
    return mark
  }, true)
  if (!calls.size) return false
  const zh = compactCode(target, tokens, span => {
    const mark = span.match(/^⟦\d+⟧/)![0]
    return calls.get(mark) === span ? mark : span
  }, true)
  const pair = adjacentPair(en, zh)
  if (!pair || !calls.has(pair[1]) || tokens[Number(pair[0].slice(1, -1))]?.raw !== '\\%') return false
  const [unit, call] = pair
  const value = /(?<![\w.+−/-])(\d+(?:\.\d+)?)$/.exec(en.slice(0, en.indexOf(unit)))?.[1]
  if (!value || !/^ of (?:(?:its|the|all) )?$/.test(en.slice(en.indexOf(unit) + unit.length, en.indexOf(call))) ||
      !/^ calls\b/.test(en.slice(en.indexOf(call) + call.length))) return false
  const between = zh.slice(zh.indexOf(call) + call.length, zh.indexOf(unit))
  const rate = /^\s*(?:的)?调用(?:中)?(?:在\s*[A-Z][A-Za-z0-9.-]{1,40}\s*上)?(?:中)?(?:有|为|占|的正确率为)?\s*(\d+(?:\.\d+)?)$/.exec(between)
  return rate?.[1] === value
}

// Caption labels such as "error (%) of \textbf{ensembles}" naturally put
// the parenthesized unit after the styled name in Chinese. Only a single
// unit may cross complete, nonnumeric text styles. All other IDs stay fixed.
function captionUnitOrder(source: string, target: string, tokens: ProtectedToken[]) {
  if (!tokens.some(t => /^\\(?:caption|tablecaption)\{$/.test(t.raw))) return false
  const spans = (text: string) => [...text.matchAll(/⟦(\d+)⟧/g)]
  const before = spans(source), after = spans(target)
  const units = before.filter(m => tokens[Number(m[1])]?.raw === '\\%')
  if (units.length !== 1 || before.length !== after.length) return false
  const mark = units[0][0]
  const start = before.indexOf(units[0]), end = after.findIndex(m => m[0] === mark)
  if (end < 0 || end === start) return false
  const enclosed = (text: string, m: RegExpMatchArray) =>
    /[(（]\s*$/.test(text.slice(0, m.index)) && /^\s*[)）]/.test(text.slice(m.index! + mark.length))
  if (!enclosed(source, units[0]) || !enclosed(target, after[end])) return false
  before.splice(start, 1)
  after.splice(end, 1)
  if (before.some((m, i) => m[0] !== after[i][0] || m[0] === mark)) return false
  // An ablation label such as "(-Mask)" is a single term. A
  // parenthesized unit may follow the list, but a subtraction, a signed
  // measurement or a minus attached to a different label is not a label.
  const crossed = before.slice(Math.min(start, end), Math.max(start, end))
  if (crossed.length && crossed.every(m => tokens[Number(m[1])]?.raw === '$-$')) {
    const labels = new Set<string>()
    for (const m of crossed) {
      const label = (text: string) => {
        const at = text.indexOf(m[0])
        if (!/[(（]\s*$/.test(text.slice(0, at))) return
        return /^([A-Z][A-Za-z0-9-]{1,35})(?=[,，、)）])/.exec(text.slice(at + m[0].length))?.[1]
      }
      const name = label(source)
      if (!name || labels.has(name) || name !== label(target)) return false
      labels.add(name)
    }
    return true
  }
  if ((start - end) % 2) return false
  for (let i = Math.min(start, end); i < Math.max(start, end); i += 2) {
    if (!/^\\(?:textbf|emph|textit|textsf|textsc|textnormal)\{$/.test(tokens[Number(before[i][1])]?.raw) ||
        tokens[Number(before[i + 1][1])]?.raw !== '}') return false
    for (const [text, ids] of [[source, before], [target, after]] as const) {
      const body = text.slice(ids[i].index! + ids[i][0].length, ids[i + 1].index!)
      if (!/\p{L}/u.test(body) || /[\d⟦⟧]/.test(body)) return false
    }
  }
  return true
}

// “row \textbf{(ii)} of Table X” puts the table before its row in Chinese.
// Normalize just this complete phrase for comparison. The styled number,
// its table label, the sentence and all other marker positions must agree.
function tableRowOrder(source: string, target: string, tokens: ProtectedToken[]) {
  const row = /\brows?[ ~]+(⟦\d+⟧)(\((?:[ivxlcdm]{1,12}|\d{1,4})\))(⟦\d+⟧)[ ~]+of[ ~]+Table[ ~]+(⟦\d+⟧)/i.exec(source)
  if (!row) return false
  const moved = /表[ ~]*(⟦\d+⟧)[ ~]*(?:的[ ~]*)?第[ ~]*(⟦\d+⟧)(\((?:[ivxlcdm]{1,12}|\d{1,4})\))(⟦\d+⟧)[ ~]*行/i.exec(target)
  if (!moved || row[1] !== moved[2] || row[2] !== moved[3] || row[3] !== moved[4] || row[4] !== moved[1]) return false
  const token = (key: string) => tokens[Number(key.slice(1, -1))]
  if (token(row[1])?.raw !== '\\textbf{' || token(row[3])?.raw !== '}' ||
      token(row[4])?.kind !== 'ref' || !/^\\ref\{tab(?:le)?[:_.-][^{}]+\}$/i.test(token(row[4]).raw)) return false
  const sentence = (s: string, pos: number) => s.slice(0, pos).match(/[.!?](?![a-zA-Z0-9])|[。！？]/g)?.length ?? 0
  if (sentence(source, row.index) !== sentence(target, moved.index)) return false
  const before = source.match(/⟦\d+⟧/g) ?? []
  const after = target.replace(moved[0], row[0]).match(/⟦\d+⟧/g) ?? []
  return new Set(before).size === before.length && before.join() === after.join()
}

export function combineSentences(items: readonly string[]) {
  return items.reduce((out, item) =>
    out + (/[.!?]$/.test(out) && /^[A-Za-z0-9]/.test(item) ? ' ' : '') + item, '')
}

// A translated item may expand into multiple sentences. Each new clause
// then needs its own evidence, not just an opening or closing text style.
function unanchoredClause(en: string, zh: string, tokens: ProtectedToken[]) {
  const pieces = zh.split(/[。！？；;]|[.!?](?=\s|$)/).filter(p => /\p{L}/u.test(p))
  if (pieces.length <= 1 + (en.match(/;/g)?.length ?? 0)) return false
  return pieces.some(piece => ![...piece.matchAll(/⟦(\d+)⟧/g)].some(m => {
    const t = tokens[Number(m[1])]
    return t && (t.kind === 'ref' || t.kind === 'cite' || t.kind === 'math' || t.kind === 'verb' ||
      (t.kind === 'cmd' && !t.raw.endsWith('{') && /[A-Za-z0-9]/.test(t.display)))
  }))
}

function localBoundaries(text: string, until?: string) {
  // Identify abbreviated labels before slicing off their reference.
  const clean = text.replace(/\b(?:Fig|Sec)\.(?=[~\s]*⟦)/gi, '')
  const part = until ? clean.slice(0, clean.indexOf(until)) : clean
  return part.replace(/⟦\d+⟧/g, '').match(/\d+(?:\.\d+)?|[.!?,;:。！？，；：、]/g)
    ?.join('|').normalize('NFKC').replaceAll('。', '.') ?? ''
}

// An abbreviation, reordered number or extra full stop in a different
// sentence can change the paragraph-wide count before an otherwise valid
// table/section reference. Use exact, verified sentence boundaries only
// for that one move. Never infer boundaries from the translated prose.
export function sentenceReferenceOrder(source: string, target: string, tokens: ProtectedToken[],
  originals: readonly string[], approved: readonly string[]) {
  if (originals.length < 2 || originals.length !== approved.length ||
      originals.join(' ') !== source || combineSentences(approved) !== target) return false
  let moved = false
  for (const [i, en] of originals.entries()) {
    const zh = approved[i]
    if (!en || !zh || unanchoredClause(en, zh, tokens)) return false
    // A leading condition must not disappear from its own item, even if
    // the condition has no markers or numbers to identify it.
    const qualifier = /^(?:if|unless|when(?:ever)?|provided|assuming|except|only (?:if|when|under|with|after|before)|as long as|in case|subject to)\b/i.test(en)
    const condition = /^(?:若|如果|除非|仅当|只有|只要|只在|仅在|假设|一旦|(?:当|遇到)[^，。；]{1,48}时|在[^，。；]{1,48}(?:时|后|条件下|前提下|情况下))/.test(zh)
    if (qualifier && !condition) return false
    const a = en.match(/⟦\d+⟧/g) ?? [], b = zh.match(/⟦\d+⟧/g) ?? []
    if (a.length !== b.length) return false
    const at = a.findIndex((id, j) => b[j] !== id)
    if (at < 0) continue
    if (moved || [...a].sort().join() !== [...b].sort().join() ||
        !a.some((id, j) => b[j] !== id && tokens[Number(id.slice(1, -1))]?.kind === 'ref')) return false
    if (qualifier || condition || /\b(?:if|unless|when(?:ever)?|provided|otherwise|assuming|except)\b/i.test(en) ||
        /(?:若|如果|除非|否则|仅当|只有|前提|条件|情况下)/.test(zh)) return false
    if (localBoundaries(en) !== localBoundaries(zh) || localBoundaries(en, a[at]) !== localBoundaries(zh, b[at])) return false
    if (!tableRowOrder(en, zh, tokens) && !namedReferenceOrder(en, zh, tokens)) return false
    moved = true
  }
  return moved
}

/** "Calls foo_bar in Sec. 2" naturally becomes "在第 2 节调用 foo_bar".
 * A reference may cross an intact code span or a parenthesized percent
 * unit. It cannot enter a span, cross an actual measurement, formula,
 * command or another reference, or move between JSON items. */
export function referenceOrder(source: string, target: string, tokens: ProtectedToken[]) {
  if (captionUnitOrder(source, target, tokens) || measuredPair(source, target, tokens) ||
      rateOfCalls(source, target, tokens)) return true
  if (!tokens.some(t => t.kind === 'cite' || t.kind === 'ref')) return false
  if (tableRowOrder(source, target, tokens) || namedReferenceOrder(source, target, tokens) ||
      namedCitationOrder(source, target, tokens)) return true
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

// A response may both spell out a code signature and include its placeholder.
// Remove just the one adjacent, identical spelling of a unique compacted
// code span. Never edit a path component, a number, a caption or a citation.
export function trimCodeEcho(text: string, aliases: ReadonlyMap<string, string>, originals: string[]) {
  if (!aliases.size) return text
  for (const mark of text.match(/⟦\d+⟧/g) ?? []) {
    const name = aliases.get(mark)
    if (!name || !/[_/.:()]/.test(name) || !originals[Number(mark.slice(1, -1))]?.startsWith('⟦')) continue
    const at = text.indexOf(name)
    if (at < 0 || at !== text.lastIndexOf(name)) continue
    const left = text.slice(0, at), right = text.slice(at + name.length)
    if (/[\w./+%\-−]$/.test(left) || /^(?:[\w/+%\-]|\.\w)/.test(right)) continue
    if (left.trimEnd().endsWith(mark)) text = left.trimEnd() + right
    else if (right.trimStart().startsWith(mark)) text = left + right.trimStart()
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
