import path from 'node:path'
import { literalInput, texExtension } from './document'
import { activeSource, collectFileInputs } from './inputs'
import { visibleSource } from './lex'

const begin = /\\begin\s*\{document\}/
const end = /\\end\s*\{document\}/
const declaration = /\\documentclass\b/

// Only a literal, top-level input can supply the missing half of a root.
// Restrict this to the very first (header) or last (body) command. In
// particular, never inline an include, conditional, or computed filename.
export function splitMainInput(rel: string, source: string) {
  if (!source.includes('\\input')) return
  const structure = activeSource(source)
  const header = !declaration.test(structure)
  if (header !== begin.test(structure)) return
  const input = collectFileInputs(source).at(header ? 0 : -1)
  // An inactive old class does not define the manuscript. For the position
  // check retain conditional delimiters so an input in a branch stays put.
  const text = visibleSource(source)
  if (!input || input.dynamic || input.name !== 'input' || !/^\\input\b/.test(text.slice(input.start, input.end))) return
  const ref = literalInput(source, input)
  if (header ? text.slice(0, ref.start).trim() : text.slice(ref.end).trim()) return
  const name = ref.target
  if (!name || /[\\:{}\0]/.test(name) || name.startsWith('/') || name.split('/').includes('..')) return
  const part = path.posix.join(path.posix.dirname(rel), texExtension.test(name) ? name : name + '.tex')
  if (part !== rel) return { part, header, start: ref.start, end: ref.end }
}

// The original files keep their offsets for edits, retries, and translation
// memory. Combine only after assembly, so both the language package and the
// sample watermark see the real document start.
export function joinSplitMain(rel: string, text: string, lookup: (name: string) => string | undefined) {
  const ref = splitMainInput(rel, text)
  if (!ref) return text
  let part = lookup(ref.part)
  if (!part) return text
  // A BOM marks the start of a file. Once inlined it is no longer at the
  // start and would become part of the document. Never change stored offsets.
  part = part.replace(/^\ufeff/, '')
  const active = activeSource(part)
  if (ref.header) {
    if (!/^\s*\\documentclass\b/.test(active) || begin.test(active) || end.test(active)) return text
  } else if (declaration.test(active) || !begin.test(active) || !end.test(active)) return text
  if (part.includes('\\endinput')) {
    const visible = visibleSource(part)
    // activeSource hides a real \endinput as well as disabled branches.
    // Mask only branches in a second, equal-length view. Cutting inside
    // \iffalse would drop its closing \fi and hide the entire manuscript.
    const terminator = /\\endinput\b/g
    const branches = activeSource(visible.replace(terminator, '\\Endinput'))
    for (const stop of visible.matchAll(terminator)) {
      if (branches[stop.index] !== '\\') continue
      if (active.slice(stop.index).trim() ||
          visible.slice(visible.lastIndexOf('\n', stop.index) + 1, stop.index).trim() ||
          !/^\\endinput[ \t]*(?:\r?\n|$)/.test(visible.slice(stop.index))) return text
      part = part.slice(0, stop.index)
      break
    }
  }
  return text.slice(0, ref.start) + '\n' + part + '\n' + text.slice(ref.end)
}
