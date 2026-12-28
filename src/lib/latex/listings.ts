import { readBraceGroup } from './lex'

// Some scientific notebooks use regular LaTeX to typeset REPL transcripts.
// Contents can include ordinary English, comments and line breaks. Keep the
// transcript intact even if an input is closed by a combined input/output
// macro, or by a literal \end{...} in a different source file from its alias.
const notebook = /^(?:jinput|joutput|juliainput|juliaoutput|juliacode|pycode|pythoncode|pythoninput|pythonoutput|matlabcode|Sinput|Soutput|sageblock|lstlisting)$/
type Edge = { open?: string; close?: string }
export type ListingAlias = Edge & { mode: 'listing'; optional: false; required: 0; literal?: string }

// Only the inner JSS blocks are verbatim. CodeChunk and Schunk can also
// contain real floating tables, captions and paragraphs. Class files are
// not translation inputs, so identify the standard class explicitly.
export function literalEnvironments() {
  const names = new Set<string>(), conflicts = new Set<string>()
  return {
    read(source: string) {
      if (/\\documentclass\s*(?:\[[^\]]*\]\s*)?\{\s*jss\s*\}/.test(source)) {
        for (const name of ['Code', 'CodeInput', 'CodeOutput', 'Scode']) names.add(name)
      }
      const defs = /\\((?:Define|Recustom)VerbatimEnvironment|(?:re)?newenvironment|(?:New|Renew|Declare|Provide)DocumentEnvironment)\*?\s*\{([A-Za-z][A-Za-z0-9@:_-]{0,62}\*?)\}/g
      for (const m of source.matchAll(defs)) {
        const name = m[2]
        if (!m[1].endsWith('VerbatimEnvironment')) { conflicts.add(name); continue }
        const after = m.index + m[0].length
        const args = source.slice(after, after + 1024)
        const base = /^\s*\{\s*[BL]?Verbatim\*?\s*\}\s*/.exec(args)
        const options = base && readBraceGroup(args, base[0].length)
        if (options && args[options.ce] === '}' && !/^(?:document|figure|table|CodeChunk|Schunk)\*?$/.test(name)) names.add(name)
        else conflicts.add(name)
      }
    },
    names: () => [...names].filter(name => !conflicts.has(name)),
  }
}

export function listingAlias(body: string): ListingAlias | undefined {
  const pair = /^\s*(?:\\end\s*\{([A-Za-z]+)\}\s*)?(?:\\begin\s*\{([A-Za-z]+)\}\s*)?$/.exec(body)
  if (!pair || (!pair[1] && !pair[2]) ||
      (pair[1] && !notebook.test(pair[1])) || (pair[2] && !notebook.test(pair[2]))) return
  return { close: pair[1], open: pair[2], mode: 'listing', optional: false, required: 0 }
}

export function listingRanges(visible: string, specs: ReadonlyMap<string, ListingAlias | { mode: string }>) {
  const ranges = new Map<number, number>()
  const literals = new Set<string>()
  let aliases = false
  for (const item of specs.values()) {
    if (item.mode !== 'listing') continue
    if ('literal' in item && item.literal) literals.add(item.literal)
    else aliases = true
  }
  if (!aliases && !literals.size &&
      !/\\begin\s*\{(?:j(?:input|output|ulia)|py(?:thon|code)|matlabcode|Sinput|Soutput|sageblock)/.test(visible)) return ranges
  const commands = /\\(begin|end)\s*\{([A-Za-z][A-Za-z0-9@:_-]{0,62}\*?)\}|\\([A-Za-z@]+|[\s\S])/g
  let start = -1, active: string | undefined
  for (const m of visible.matchAll(commands)) {
    if (m[2] === 'document' || /^(?:part|section|subsection|chapter)$/.test(m[3]) ||
        active && literals.has(active) && (/^(?:figure|table|CodeChunk|Schunk)\*?$/.test(m[2]) || m[3] === 'caption')) {
      start = -1
      active = undefined
      continue
    }
    let edge: Edge | undefined
    if (m[1]) {
      if (literals.has(m[2])) {
        // FancyVerb requires a complete line. An inline example of
        // \end{...} in a string must not terminate the protected block.
        const tail = visible.slice(m.index + m[0].length, m.index + m[0].length + 1024)
        if (m[1] === 'begin') {
          if (!/^[ \t]*(?:\[[^\n]*\][ \t]*)?\r?\n/.test(tail)) continue
        } else if (!/(?:^|\n)[ \t]*$/.test(visible.slice(Math.max(0, m.index - 256), m.index)) ||
            !/^[ \t]*(?:\r?\n|$)/.test(tail)) continue
      } else if (!notebook.test(m[2])) continue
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
