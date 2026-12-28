import type { Segment } from '../types'
import { strayCodeText } from './identifiers'
import { activeSource } from './inputs'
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
export function matchLocalScan(cached: Segment[], scanned: Segment[], sources: Map<string, string>, afterCleanup = false) {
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
  const addedRow = (row: Segment) => row.kind === 'keywords' || row.kind === 'caption' || row.kind === 'cell' ||
    (row.kind === 'heading' && row.optionalCaption) || within(row, false)
  for (const old of cached) {
    if (!sameSource(old, scanned[at], true)) {
      if (oldColour(old, sources.get(old.file)) || within(old, true)) {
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
          (strayCodeText(old) && !next.zhPayload && next.zhLatex === old.origLatex)))) return
    at++
  }
  while (at < scanned.length) {
    if (!addedRow(scanned[at++])) return
    added++
  }
  return { added, removed }
}
