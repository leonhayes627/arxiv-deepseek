import type { Segment } from '../types'
import { cachedCallPayload, strayCodeText, withoutNameEcho } from './identifiers'
import { restorePayload, toReadable } from './restore'
import { activeSource, inactiveRanges } from './inputs'
import { documentOrder } from './document'
import { argumentStart, readBraceGroup } from './lex'
import { afterTableRule, extendedTables, readTableArguments } from './table-arguments'
import { boxedParagraph } from './table-content'

export function sameSource(old: Segment, row: Segment | undefined, allowReclassification = false) {
  return !!row && old.file === row.file && old.start === row.start && old.end === row.end &&
    (old.kind === row.kind || allowReclassification && old.kind === 'para' && (row.kind === 'caption' || row.kind === 'cell')) &&
    old.payload === row.payload && old.origLatex === row.origLatex &&
    Array.isArray(old.tokens) && old.tokens.length === row.tokens.length &&
    old.tokens.every((token, i) => token?.raw === row.tokens[i].raw)
}

/**
 * Older scans included run-in headings and page breaks in prose. Reuse the
 * prose on either side only if the source, tokens and boundaries still match.
 * The new scanner's ranges and restorePayload remain authoritative.
 */
export function splitAtBoundaries(old: Segment, source: string): Segment[] {
  const table = /\\tabularnewline\b/.test(old.origLatex ?? '') &&
    old.tokens.some(t => t.kind === 'cmd' && /^\\tabularnewline\b/.test(t.raw))
  const literal = table && !old.zhPayload && old.enText && old.zhText === old.enText &&
    (old.status === 'done' || (old.status === 'fallback' && !old.reviewed && old.zhLatex === old.origLatex))
  if (!old.origLatex || (!old.zhPayload && !literal) ||
      (old.kind !== 'para' && old.kind !== 'abstract' && !(table && old.kind === 'cell')) ||
      (!table && !/\\(?:subparagraph|paragraph|parabf|clearpage|cleardoublepage|newpage|par)\b/.test(old.origLatex)) ||
      old.origLatex !== source.slice(old.start, old.end)) return []
  const parts: Segment[] = []
  let start = old.start
  let tokenStart = 0
  let en = old.payload
  let zh = old.zhPayload ?? old.payload
  const renumber = (value: string) => value.trim().replace(/⟦(\d+)⟧/g, (_, n) => '⟦' + (Number(n) - tokenStart) + '⟧')
  const add = (end: number, tokenEnd: number, english: string, chinese: string) => {
    if (!english.trim() || !chinese.trim()) return
    parts.push({ ...old, start, end, origLatex: source.slice(start, end),
      tokens: old.tokens.slice(tokenStart, tokenEnd), payload: renumber(english), zhPayload: literal ? undefined : renumber(chinese) })
  }
  for (const [i, token] of old.tokens.entries()) {
    if (!/^\\(?:subparagraph|paragraph|parabf|clearpage|cleardoublepage|newpage|par|tabularnewline)\b/.test(token.raw)) continue
    if (token.kind !== 'cmd' && /^\\tabularnewline\b/.test(token.raw)) continue
    const offset = old.origLatex.indexOf(token.raw, start - old.start)
    if (offset < 0) return []
    const at = old.start + offset
    const marker = '⟦' + i + '⟧'
    const a = en.indexOf(marker)
    const b = zh.indexOf(marker)
    if (at < start || at + token.raw.length > old.end || a < 0 || b < 0) return []
    add(at, i, en.slice(0, a), zh.slice(0, b))
    en = en.slice(a + marker.length)
    zh = zh.slice(b + marker.length)
    tokenStart = i + 1
    start = at + token.raw.length
    while (start < old.end && /\s/.test(source[start])) start++
  }
  if (tokenStart) add(old.end, old.tokens.length, en, zh)
  return parts
}

// A previous scan of a table fragment could join the first column of
// the next row to the current one. Never split a protected line break
// inside a cell, or silently discard text on either side of a boundary.
function legacyCells(old: Segment, source: string) {
  if (!old.origLatex?.includes('\\tabularnewline') ||
      (old.kind !== 'para' && old.kind !== 'cell')) return
  const breaks = old.tokens.filter(t => /^\\tabularnewline\b/.test(t.raw))
  if (breaks.length !== 1 || breaks[0].kind !== 'cmd' || breaks[0].raw !== '\\tabularnewline') return
  const parts = splitAtBoundaries(old, source)
  const head = parts[0]
  if (!head || head.start !== old.start || parts.length > 2 ||
      !source.startsWith(breaks[0].raw, head.end)) return
  const tail = source.slice(head.end + breaks[0].raw.length, old.end).trimStart()
  if (tail ? parts[1]?.origLatex !== tail : parts.length !== 1) return
  const marker = '⟦' + old.tokens.indexOf(breaks[0]) + '⟧'
  for (const payload of [old.payload, old.zhPayload ?? old.payload]) {
    const pair = payload.split(marker)
    if (pair.length !== 2 || !pair[0].trim() || !!pair[1].trim() !== !!tail) return
  }
  // A purely numeric row identifier such as M12\_A01 can be absent
  // from a text scan. It stays verbatim in the source. Do not suppress
  // edited identifiers, a translated suffix, or words following the ID.
  const id = parts[1]
  if (id && !old.reviewed && /^[A-Z]{1,6}\d{1,8}\\_[A-Z]\d{1,8}$/.test(tail.trimEnd()) &&
      id.tokens.length === 1 && id.tokens[0].raw === '\\_' &&
      id.payload === tail.trimEnd().replace('\\_', '⟦0⟧') &&
      (!id.zhPayload || id.zhPayload.replace(/\s*⟦0⟧\s*/, '⟦0⟧') === id.payload)) return [head]
  return parts
}

// Only an explicit local rebuild (or its read-only preview) can invoke
// this. Normal loading, paid retries and draft checks keep their signatures.
export function repairCachedCalls(cached: Segment[], scanned: Segment[]) {
  const saved = new Map(cached.map(row => [row.file + ':' + row.start, row]))
  let count = 0
  for (const row of scanned) {
    if (row.reviewed || !row.zhPayload || !row.tokens.length) continue
    const old = saved.get(row.file + ':' + row.start)
    if (!old || old.status !== 'done' || old.reviewed || old.zhPayload !== row.zhPayload || !sameSource(old, row, true)) continue
    const fixed = cachedCallPayload(row) ?? withoutNameEcho(row, row.zhPayload, old)
    if (!fixed || fixed === row.zhPayload) continue
    const restored = restorePayload(fixed, row.tokens, row.origLatex)
    if (!restored.ok) continue
    row.zhPayload = fixed
    row.zhLatex = fixed === row.payload ? row.origLatex : restored.latex
    row.zhText = toReadable(fixed, row.tokens, 'zh')
    count++
  }
  return count
}

// Only the offline migration accepts newly visible paragraphs inside
// equation groups and obsolete preamble fragments in package tables.
function changedRegions(text: string) {
  const src = activeSource(text)
  const ranges: { start: number; end: number; setup: boolean }[] = []
  const marks = /\\(begin|end)\s*\{\s*([A-Za-z*]+)\s*\}|\\(?:(?:short)?intertext|fbox|framebox)(?![A-Za-z@])|\\[\s\S]/g
  let start = -1, m: RegExpExecArray | null
  while ((m = marks.exec(src))) {
    if (m[2] === 'subequations') {
      if (m[1] === 'begin') start = marks.lastIndex
      else if (start >= 0) {
        ranges.push({ start, end: m.index, setup: false })
        start = -1
      }
    } else if (start < 0 && (m[0].endsWith('intertext') || m[0].endsWith('box'))) {
      const g = readBraceGroup(src, argumentStart(src, marks.lastIndex))
      if (g && src[g.ce] === '}') {
        const note = m[0].endsWith('box') ? boxedParagraph(text, g.cs, g.ce) : g
        if (note) {
          ranges.push({ start: note.cs, end: note.ce, setup: false })
          marks.lastIndex = g.end
        }
      }
    } else if (m[1] === 'begin' && extendedTables.has(m[2])) {
      const args = readTableArguments(src, m[2], marks.lastIndex)
      if (args) {
        ranges.push({ start: marks.lastIndex, end: args.end, setup: true })
        marks.lastIndex = args.end
      }
    }
  }
  return ranges
}

/** Older readers could mistake the last argument of \rowcolors for
 * paragraph text. Discard it only when its exact unmodified position
 * is still a colour declaration and it never carried a translation. */
function oldColour(row: Segment, text?: string) {
  if (!text || row.kind !== 'para' || row.status !== 'done' || row.zhPayload || row.reviewed ||
      row.tokens.length || row.enText !== row.zhText || !/^[a-zA-Z]{3,30}$/.test(row.payload) ||
      text.slice(row.start, row.end) !== row.origLatex || row.origLatex.trim() !== row.payload) return false
  const around = text.slice(Math.max(0, row.start - 180), row.start)
  return /\\rowcolors\*?\s*\{\d+\}\s*\{[a-zA-Z0-9! ]*\}\s*\{\s*$/.test(around) && text[row.end] === '}'
}

/** Local edits can be applied after discovery of previously skipped
 * captions and cells. Match the retained rows in order using their source
 * offsets, tokens and text, never by numeric ID. Paid retries use the
 * stricter, one-to-one check in the pipeline. */
export function matchLocalScan(cached: Segment[], scanned: Segment[], sources: Map<string, string>,
  afterCleanup = false, legacyMain?: string) {
  let at = 0, added = 0, removed = 0
  const changes = new Map<string, ReturnType<typeof changedRegions>>()
  const within = (row: Segment, setup: boolean) => {
    if (row.kind !== 'para' || (setup && (row.reviewed || row.zhPayload ||
      (row.zhLatex && row.zhLatex !== row.origLatex) || (row.zhText && row.zhText !== row.enText)))) return false
    const text = sources.get(row.file)
    if (!text || text.slice(row.start, row.end) !== row.origLatex) return false
    let ranges = changes.get(row.file)
    if (!ranges) changes.set(row.file, ranges = changedRegions(text))
    return ranges.some(r => r.setup === setup && r.start <= row.start && row.end <= r.end)
  }
  // A literal filename continued through a comment or resolved with
  // Windows casing could conceal a whole chapter in the old scan. Accept
  // only files unreachable using the old rules, never a new paragraph in
  // a known file. Paid resume still requires one-to-one matching.
  let newlyReached: Set<string> | undefined
  const newFile = (row: Segment) => {
    if (!legacyMain || !cached.length || row.file === legacyMain || !sources.has(legacyMain)) return false
    if (!newlyReached) {
      const oldOrder = documentOrder(legacyMain, sources, scanned, { legacyPaths: true })
      newlyReached = new Set(documentOrder(legacyMain, sources, scanned).map(r => r.file))
      for (const r of oldOrder) newlyReached.delete(r.file)
      for (const r of cached) newlyReached.delete(r.file)
    }
    return newlyReached.has(row.file) && !!row.origLatex &&
      sources.get(row.file)?.slice(row.start, row.end) === row.origLatex
  }
  // Only unedited, untranslated rows strictly inside a disabled literal
  // branch can disappear in the older scanner's free rescan. Preserve paid
  // and reviewed content behind the normal changed-source/backup checks.
  const disabled = new Map<string, ReturnType<typeof inactiveRanges>>()
  const hiddenDraft = (row: Segment) => {
    if (!legacyMain || row.reviewed || row.zhPayload || !row.origLatex ||
        (row.zhLatex && row.zhLatex !== row.origLatex) || (row.zhText && row.zhText !== row.enText)) return false
    const text = sources.get(row.file)
    if (!text || text.slice(row.start, row.end) !== row.origLatex) return false
    let ranges = disabled.get(row.file)
    if (!ranges) {
      ranges = inactiveRanges(text).filter(r => /^\\ifx?[ \t]*\d[ \t]*\d/.test(text.slice(r.start, r.start + 160)))
      disabled.set(row.file, ranges)
    }
    return ranges.some(r => r.start < row.start && row.end < r.end)
  }
  const newDisclosure = (row: Segment) => {
    if (row.kind !== 'footnote' || !row.origLatex) return false
    const source = sources.get(row.file)
    if (!source || source.slice(row.start, row.end) !== row.origLatex || source[row.end] !== '}') return false
    return /\\(?:noindent|tiny|scriptsize|footnotesize|small|normalsize)\{(?:\s*\\(?:small|footnotesize|itshape|noindent|scriptsize)\b)*\s*$/
      .test(source.slice(Math.max(0, row.start - 160), row.start))
  }
  const addedRow = (row: Segment) => newDisclosure(row) || row.kind === 'keywords' || row.kind === 'caption' || row.kind === 'cell' ||
    (row.kind === 'heading' && row.optionalCaption) || within(row, false) || newFile(row) ||
    (row.templateText && !!row.origLatex && sources.get(row.file)?.slice(row.start, row.end) === row.origLatex)
  for (const saved of cached.flatMap(row => legacyCells(row, sources.get(row.file) ?? '') ?? row)) {
    const field = afterTableRule(saved, sources.get(saved.file) ?? '')
    const old = field ?? saved
    if (!sameSource(old, scanned[at], true)) {
      // A booktabs rule once produced a spurious cell when followed by
      // whitespace or a protected header macro. Retain the macro in TeX.
      // Reject edited rows, other macros and any missing visible words.
      if (field && !saved.reviewed && !saved.zhPayload && saved.status === 'done' &&
          saved.zhText === saved.enText && saved.zhLatex === saved.origLatex &&
          ((field.start === field.end && !field.payload && !field.tokens.length) ||
           (field.payload === '⟦0⟧⟦1⟧' && field.origLatex.trim() === '{}' && field.tokens.length === 2 &&
            field.tokens[0].raw === '{' && field.tokens[1].raw === '}') ||
           (field.payload === '⟦0⟧' && field.tokens.length === 1 && field.origLatex.trim() === field.tokens[0].raw &&
            (field.tokens[0].kind === 'math' && /^\$\\[a-zA-Z]+\$$/.test(field.tokens[0].raw) ||
             field.tokens[0].kind === 'cmd' && /^\\tbf\{[A-Za-z -]{1,48}\}$/.test(field.tokens[0].raw))))) {
        removed++
        continue
      }
      if (oldColour(old, sources.get(old.file)) || within(old, true) || hiddenDraft(old)) {
        removed++
        continue
      }
      while (at < scanned.length && !sameSource(old, scanned[at], true)) {
        if (!addedRow(scanned[at++])) return
        added++
      }
    }
    if (at === scanned.length) return
    const next = scanned[at]
    if (old.zhPayload && old.zhPayload !== next.zhPayload &&
        !(afterCleanup && ((next.reviewed && next.zhPayload) ||
          (next.zhPayload && (cachedCallPayload(old) === next.zhPayload ||
            withoutNameEcho(next, old.zhPayload, old) === next.zhPayload)) ||
          (strayCodeText(old) && !next.zhPayload && next.zhLatex === old.origLatex)))) return
    at++
  }
  while (at < scanned.length) {
    if (!addedRow(scanned[at++])) return
    added++
  }
  return { added, removed }
}
