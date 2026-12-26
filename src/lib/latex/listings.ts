// Some scientific notebooks use regular LaTeX to typeset REPL transcripts.
// Contents can include ordinary English, comments and line breaks. Keep the
// transcript intact even if an input is closed by a combined input/output
// macro, or by a literal \end{...} in a different source file from its alias.
const notebook = /^(?:jinput|joutput|juliainput|juliaoutput|juliacode|pycode|pythoncode|pythoninput|pythonoutput|matlabcode|Sinput|Soutput|sageblock|lstlisting)$/
type Edge = { open?: string; close?: string }
export type ListingAlias = Edge & { mode: 'listing'; optional: false; required: 0 }

export function listingAlias(body: string): ListingAlias | undefined {
  const pair = /^\s*(?:\\end\s*\{([A-Za-z]+)\}\s*)?(?:\\begin\s*\{([A-Za-z]+)\}\s*)?$/.exec(body)
  if (!pair || (!pair[1] && !pair[2]) ||
      (pair[1] && !notebook.test(pair[1])) || (pair[2] && !notebook.test(pair[2]))) return
  return { close: pair[1], open: pair[2], mode: 'listing', optional: false, required: 0 }
}

export function listingRanges(visible: string, specs: ReadonlyMap<string, ListingAlias | { mode: string }>) {
  const ranges = new Map<number, number>()
  if (![...specs.values()].some(item => item.mode === 'listing') &&
      !/\\begin\s*\{(?:j(?:input|output|ulia)|py(?:thon|code)|matlabcode|Sinput|Soutput|sageblock)/.test(visible)) return ranges
  const commands = /\\(begin|end)\s*\{([A-Za-z]+)\}|\\([A-Za-z@]+|[\s\S])/g
  let start = -1, active: string | undefined
  for (const m of visible.matchAll(commands)) {
    if (m[2] === 'document' || /^(?:part|section|subsection|chapter)$/.test(m[3])) {
      start = -1
      active = undefined
      continue
    }
    let edge: Edge | undefined
    if (m[1]) {
      if (!notebook.test(m[2])) continue
      edge = m[1] === 'begin' ? { open: m[2] } : { close: m[2] }
    } else {
      const alias = specs.get(m[3])
      if (alias && 'open' in alias && alias.mode === 'listing') edge = alias
    }
    if (!edge) continue
    if (edge.close) {
      if (active !== edge.close || start < 0) {
        active = undefined
        start = -1
        continue
      }
      if (!edge.open) {
        ranges.set(start, m.index + m[0].length)
        start = -1
      }
    } else start = m.index
    active = edge.open
  }
  return ranges
}
