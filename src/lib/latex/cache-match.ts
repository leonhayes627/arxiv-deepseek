import type { Segment } from '../types'
import { cachedCallPayload, strayCodeText, withoutNameEcho } from './identifiers'
import { restorePayload, toReadable } from './restore'
import { activeSource, inactiveRanges } from './inputs'
import { documentOrder } from './document'
import { argumentStart, readBraceGroup } from './lex'
import { extendedTables, readTableArguments } from './table-arguments'
import { boxedParagraph } from './table-content'

export function sameSource(old: Segment, row: Segment | undefined, allowReclassification = false) {
  return !!row && old.file === row.file && old.start === row.start && old.end === row.end &&
    (old.kind === row.kind || allowReclassification && old.kind === 'para' && (row.kind === 'caption' || row.kind === 'cell')) &&
    old.payload === row.payload && old.origLatex === row.origLatex &&
    Array.isArray(old.tokens) && old.tokens.length === row.tokens.length &&
    old.tokens.every((token, i) => token?.raw === row.tokens[i].raw)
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
  const addedRow = (row: Segment) => row.kind === 'keywords' || row.kind === 'caption' || row.kind === 'cell' ||
    (row.kind === 'heading' && row.optionalCaption) || within(row, false) || newFile(row)
  for (const old of cached) {
    if (!sameSource(old, scanned[at], true)) {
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
