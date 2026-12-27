import type { Segment } from '../types'
import { strayCodeText } from './identifiers'

export function sameSource(old: Segment, row: Segment | undefined, allowCaption = false) {
  return !!row && old.file === row.file && old.start === row.start && old.end === row.end &&
    (old.kind === row.kind || allowCaption && old.kind === 'para' && row.kind === 'caption') &&
    old.payload === row.payload && old.origLatex === row.origLatex &&
    Array.isArray(old.tokens) && old.tokens.length === row.tokens.length &&
    old.tokens.every((token, i) => token?.raw === row.tokens[i].raw)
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
  const addedRow = (row: Segment) => row.kind === 'keywords' || row.kind === 'caption' || row.kind === 'cell' ||
    (row.kind === 'heading' && row.optionalCaption)
  for (const old of cached) {
    if (oldColour(old, sources.get(old.file)) && !sameSource(old, scanned[at])) {
      removed++
      continue
    }
    while (at < scanned.length && !sameSource(old, scanned[at], true)) {
      if (!addedRow(scanned[at++])) return
      added++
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
