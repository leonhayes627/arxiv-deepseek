import type { Segment } from '../types'
import { argumentStart, readBraceGroup, readOptional, skipSpaces } from './lex'

// These packages consume more than a tabular preamble. A single translated
// key in a colour, width or column specification can invalidate the table.
export const extendedTables = new Set(['tblr', 'longtblr', 'talltblr', 'NiceTabular', 'NiceTabular*', 'NiceTabularX', 'xltabular'])

type Caption = { cs: number; ce: number }

function tableCaption(src: string, start: number, end: number) {
  let at = start
  while (at < end) {
    at = argumentStart(src, at)
    const key = /^caption\s*=\s*/.exec(src.slice(at, Math.min(end, at + 80)))
    if (key) {
      const group = readBraceGroup(src, argumentStart(src, at + key[0].length))
      if (group && group.end <= end && src[group.ce] === '}') {
        const next = argumentStart(src, group.end)
        if (next === end || src[next] === ',') return { cs: group.cs, ce: group.ce }
      }
    }
    // Only a top-level caption=... entry is printed. In particular, an
    // apparent caption inside a note, label or macro argument is not one.
    while (at < end && src[at] !== ',') {
      if (src[at] === '{') at = readBraceGroup(src, at)!.end
      else if (src[at] === '%') at = argumentStart(src, at)
      else at += src[at] === '\\' ? 2 : 1
    }
    at++
  }
}

export function readTableArguments(src: string, env: string, start: number) {
  let at = start, caption: Caption | undefined
  const width = /^(?:NiceTabular[X*]|xltabular)$/.test(env)
  const ray = env.endsWith('tblr')
  for (let n = 0; n < (width ? 2 : 1); n++) {
    at = argumentStart(src, at)
    const option = readOptional(src, at)
    if (option !== null) {
      if (ray) caption = tableCaption(src, at + 1, option - 1)
      at = argumentStart(src, option)
    }
    const group = readBraceGroup(src, at)
    if (!group || src[group.ce] !== '}') return
    at = group.end
  }
  // nicematrix uses !O{} following the column specification. A space
  // before a bracket makes that bracket literal first-cell content.
  if (env.startsWith('NiceTabular')) at = readOptional(src, at) ?? at
  return { end: at, caption }
}

// \SetCell[r=2]{...} and its siblings are table setup, not cell prose.
export function tableDirectiveEnd(src: string, name: string, end: number) {
  // booktabs accepts \cmidrule[width](l{trim}r{trim}){first-last}.
  // Stop at the range itself, even if the following cell is braced.
  if (name === 'cmidrule') {
    let at = argumentStart(src, end)
    at = argumentStart(src, readOptional(src, at) ?? at)
    if (src[at] === '(') {
      at = argumentStart(src, at + 1)
      while (src[at] === 'l' || src[at] === 'r') {
        at = argumentStart(src, at + 1)
        if (src[at] === '{') {
          const trim = readBraceGroup(src, at)
          if (!trim || src[trim.ce] !== '}') return
          at = argumentStart(src, trim.end)
        }
      }
      if (src[at] !== ')') return
      at = argumentStart(src, at + 1)
    }
    const range = readBraceGroup(src, at)
    if (range && src[range.ce] === '}' && /^\s*\d+\s*-\s*\d+\s*$/.test(src.slice(range.cs, range.ce))) return range.end
    return
  }
  if (!/^Set(?:Cell|Column|Row|[HV]line)s?$/.test(name)) return
  let at = argumentStart(src, end)
  at = readOptional(src, at) ?? at
  for (let n = 0; n < (name.includes('line') ? 2 : 1); n++) {
    const arg = readBraceGroup(src, argumentStart(src, at))
    if (!arg || src[arg.ce] !== '}') return
    at = arg.end
  }
  return at
}

// Old booktabs cells could start inside \cmidrule(lr){...}. Strip an
// exact, unchanged prefix only. No translated word or marker may move
// across the boundary, even when the same header occurs more than once.
export function afterTableRule(old: Segment, source: string) {
  const command = '\\cmidrule'
  if (old.kind !== 'cell' || old.start < command.length || !old.origLatex?.startsWith('(') ||
      source.slice(old.start - command.length, old.start) !== command ||
      source.slice(old.start, old.end) !== old.origLatex) return
  let start = old.start
  for (;;) {
    const end = tableDirectiveEnd(source, 'cmidrule', start)
    if (!end || end > old.end) return
    start = Math.min(skipSpaces(source, end), old.end)
    if (start === old.end || !source.startsWith(command, start)) break
    start += command.length
  }
  const prefix = source.slice(old.start, start).replace(/\s+/g, ' ').trimEnd()
  let count = 0, consumed = 0, n = 0
  while (consumed < prefix.length) {
    const mark = '⟦' + count + '⟧'
    const isToken = old.payload.startsWith(mark, n)
    const raw = isToken ? old.tokens[count++]?.raw : old.payload[n]
    if (!raw || !prefix.startsWith(raw, consumed)) return
    consumed += raw.length
    n += isToken ? mark.length : 1
  }
  if (!count || (old.zhPayload && !old.zhPayload.startsWith(old.payload.slice(0, n)))) return
  const body = (s: string) => s.slice(n).trim().replace(/⟦(\d+)⟧/g, (_, i) => '⟦' + (Number(i) - count) + '⟧')
  // A translation consisting only of the rule cannot be salvaged.
  if (old.zhPayload && !body(old.zhPayload)) return
  return { ...old, start, origLatex: source.slice(start, old.end), tokens: old.tokens.slice(count),
    payload: body(old.payload), zhPayload: old.zhPayload && body(old.zhPayload) }
}
