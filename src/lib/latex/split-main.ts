import path from 'node:path'
import { texExtension } from './document'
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
  const text = visibleSource(source)
  const header = !declaration.test(text)
  if (header !== begin.test(text)) return
  const ref = collectFileInputs(source).at(header ? 0 : -1)
  if (!ref || ref.dynamic || ref.name !== 'input' || !/^\\input\b/.test(text.slice(ref.start, ref.end))) return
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
  const active = activeSource(part)
  if (ref.header) {
    if (!/^\s*\\documentclass\b/.test(active) || begin.test(active) || end.test(active)) return text
  } else if (declaration.test(active) || !begin.test(active) || !end.test(active)) return text
  const visible = visibleSource(part)
  const stop = /\\endinput\b/.exec(visible)
  if (stop) {
    if (active.slice(stop.index).trim() ||
        visible.slice(visible.lastIndexOf('\n', stop.index) + 1, stop.index).trim() ||
        !/^\\endinput[ \t]*(?:\r?\n|$)/.test(visible.slice(stop.index))) return text
    part = part.slice(0, stop.index)
  }
  return text.slice(0, ref.start) + '\n' + part + '\n' + text.slice(ref.end)
}
