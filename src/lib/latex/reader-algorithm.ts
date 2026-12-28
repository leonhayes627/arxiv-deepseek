import { activeSource } from './inputs'
import { readBraceGroup, skipSpaces } from './lex'
import { splitMath } from './math-delimiters'
import type { Segment } from '../types'

// In ordinary prose a command named \Comment can be a private annotation.
// Require a matched algorithmic block and the original span, since older
// cached segments can have stale offsets.
export function algorithmRows(sources: ReadonlyMap<string, string>, rows: readonly Segment[]) {
  const result = new Map<number, string>()
  for (const [file, source] of sources) {
    if (!source.includes('algorithmic')) continue
    const text = activeSource(source)
    if (text.length !== source.length) continue
    const spans: { start: number; end: number }[] = []
    let depth = 0, start = 0
    for (const m of text.matchAll(/(?<!\\)\\(begin|end)\s*\{algorithmic\}/g)) {
      if (m[1] === 'begin') {
        if (++depth === 1) start = m.index + m[0].length
      } else if (depth && --depth === 0) spans.push({ start, end: m.index })
    }
    if (!spans.length) continue
    const candidates = rows.filter(r => r.file === file && r.id >= 0).sort((a, b) => a.start - b.start)
    let i = 0
    for (const r of candidates) {
      while (i < spans.length && spans[i].end <= r.start) i++
      if (!spans[i]) break
      if (r.start < spans[i].start || r.end > spans[i].end || !r.origLatex ||
          source.slice(r.start, r.end) !== r.origLatex) continue
      const before = text.slice(Math.max(spans[i].start, r.start - 80), r.start)
      const prefix = /(?:^|\n)[ \t]*\\(Require|Ensure|REQUIRE|ENSURE|Comment|COMMENT)[ \t]*$/.exec(before)
      const name = prefix?.[1].toLowerCase()
      result.set(r.id, name === 'comment' ? '// ' : name ? name + ' ' : '')
    }
  }
  return result
}

const simple = new Map([
  ['state', '\n'], ['else', '\nelse '], ['endif', '\nend if'], ['endfor', '\nend for'],
  ['endwhile', '\nend while'], ['endfunction', '\nend function'], ['return', '\nreturn '],
  ['require', '\nrequire '], ['ensure', '\nensure '], ['comment', ' // '], ['repeat', '\nrepeat '],
])
const headers = new Map([
  ['for', 'for'], ['forall', 'for all'], ['if', 'if'], ['elsif', 'else if'], ['while', 'while'],
  ['until', 'until'], ['comment', '//'], ['call', ''], ['function', 'function'],
])

// Keep mathematical operands inside their own delimiters and leave
// unsupported instructions to the source PDF.
export function algorithmToken(raw: string, formula: (math: string) => string) {
  if (!raw.startsWith('\\') || raw.length > 1500) return
  const match = /^\\([A-Za-z]+)\s*/.exec(raw)
  if (!match) return
  const command = match[1].toLowerCase()
  if (raw.length === match[0].length) return simple.get(command)
  const keyword = headers.get(command)
  if (keyword === undefined) return
  const call = command === 'call' || command === 'function'
  const args: string[] = []
  let start = match[0].length
  while (args.length < (call ? 2 : 1)) {
    const group = readBraceGroup(raw, start)
    if (!group || raw[group.ce] !== '}') return
    let body = ''
    for (const p of splitMath(raw.slice(group.cs, group.ce))) {
      if (p.type === 'math') {
        if (p.display || /\\(?:input|include|begin|end|write|def|csname|catcode)\b/.test(p.value)) return
        body += formula('\\(' + p.value + '\\)')
      } else {
        const label = p.value.replace(/\\([#_&% ])/g, '$1')
        if (/[\\{}$]/.test(label)) return
        body += label.replace(/\s+/g, ' ')
      }
    }
    if (!args.length && !body.trim()) return
    args.push(body.trim())
    start = skipSpaces(raw, group.end)
  }
  if (start !== raw.length) return
  const label = keyword ? (command === 'comment' ? ' ' : '\n') + keyword + ' ' : ''
  return label + args[0] + (call ? '(' + args[1] + ')' : '')
}
