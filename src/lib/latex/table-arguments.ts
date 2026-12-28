import { argumentStart, readBraceGroup, readOptional } from './lex'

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
