import type { ProtectedToken, Segment } from '../types'
import { visibleSource } from './lex'

// Only the current scan can attest a literal macro. In particular a
// serialized display label, an alias or a cloned token is not evidence.
const literalNames = new WeakMap<ProtectedToken, { raw: string; name: string }>()

export function verifyPaperNames(sources: Map<string, string>, main: string) {
  const master = sources.get(main)
  if (!master?.includes('\\newcommand{')) return
  const visible = visibleSource(master)
  const head = visible.split(/\\(?:begin\s*\{document\}|if[A-Za-z@]*\b)/, 1)[0]
  const names = new Map<string, string>()
  let depth = 0
  for (const m of head.matchAll(/^[ \t]*\\newcommand\{(\\[A-Za-z]+)\}\{(?:\{([A-Za-z]{4,48})\}|([A-Za-z]{4,48}))(?:\\xspace)?\}[ \t]*\r?$|\\[\s\S]|[{}]/gm)) {
    if (m[0] === '{') depth++
    else if (m[0] === '}') depth--
    else if (!depth && m[1] && /[a-z][A-Z]/.test(m[2] ?? m[3])) names.set(m[1], m[2] ?? m[3])
  }
  if (!names.size) return
  // A competing declaration anywhere in the source bundle makes the
  // result uncertain. Even apparently unused files count here.
  const seen = new Set<string>()
  for (const [file, text] of sources) {
    const source = file === main ? visible : visibleSource(text)
    if (/\\(?:csname|catcode|expandafter|ExplSyntaxOn)\b/.test(source)) return
    for (const m of source.matchAll(/\\(?:newcommand|renewcommand|providecommand|DeclareRobustCommand|(?:New|Renew|Provide|Declare)DocumentCommand|[egx]?def|let)\*?\s*(?:\{\s*)?(\\[A-Za-z]+)\b/g)) {
      if (seen.has(m[1])) names.delete(m[1])
      else if (names.has(m[1])) seen.add(m[1])
    }
  }
  return (token: ProtectedToken) => {
    const name = names.get(token.raw.replace(/\{\}$/, ''))
    if (name && token.display === name) literalNames.set(token, { raw: token.raw, name })
  }
}

// "ModelName⟦n⟧" duplicates a single named subject after TeX expansion.
// Limit repair to that exact spelling at an unambiguous sentence start.
export function withoutNameEcho(row: Segment, value: string, old?: Segment) {
  if (row.reviewed || (row.kind !== 'para' && row.kind !== 'abstract') || !row.origLatex ||
      (old && (old.reviewed || old.status !== 'done' || old.zhPayload !== value))) return
  for (const [i, token] of row.tokens.entries()) {
    const literal = literalNames.get(token)
    if (!literal || token.raw !== literal.raw || token.kind !== 'cmd' || token.display !== literal.name ||
        (old && (old.tokens[i]?.display !== literal.name || old.tokens[i].kind !== 'cmd'))) continue
    const { name } = literal
    const mark = '⟦' + i + '⟧'
    const at = value.indexOf(name)
    if (at < 0 || at !== value.lastIndexOf(name) || !value.startsWith(mark, at + name.length)) continue
    const src = row.payload.indexOf(mark), before = row.payload.slice(0, src)
    if (src < 0 || row.payload.lastIndexOf(mark) !== src || !/(?:^|[.!?] )$/.test(before) ||
        !/^ [a-z]{2,}\b/.test(row.payload.slice(src + mark.length)) ||
        !/(?:^|[。！？])$/.test(value.slice(0, at)) || !/^ *\p{Script=Han}/u.test(value.slice(at + name.length + mark.length))) continue
    if (row.payload.includes(name) || row.origLatex.includes(name) || row.enText?.split(name).length !== 2 ||
        row.origLatex.split(token.raw).length !== 2 || row.tokens.some(t => t !== token && t.display?.includes(name)) ||
        row.payload.match(/⟦\d+⟧/g)?.join() !== value.match(/⟦\d+⟧/g)?.join() ||
        before.match(/[.!?] /g)?.length !== value.slice(0, at).match(/[。！？]/g)?.length) continue
    return value.slice(0, at) + value.slice(at + name.length)
  }
}

// Recognize small, complete API signatures without treating an arbitrary
// parenthesized description as code. A tuple may contain identifiers only.
const tuple = /(?<![\w.])\([ \t]*[A-Za-z_]\w*(?:[ \t]*,[ \t]*[A-Za-z_]\w*)+[ \t]*\)/g
const argument = /^(?:[A-Za-z_]\w*[ \t]*=[ \t]*)?(?:[A-Za-z_]\w*|\.\.\.|[+-]?\d+(?:\.\d+)?|'[\w./+-]+'|"[\w./+-]+")$/
const alternatives = /^(?:[A-Za-z_]\w*[ \t]*=[ \t]*\|[ \t]*)+[A-Za-z_]\w*[ \t]*=$/
function codeName(raw: string) {
  const text = raw.replace(/\\_/g, '_')
  if (/^[\w./:+-]+$/.test(text) && /[a-zA-Z0-9]/.test(text)) return text
  if (text.length > 384 || !text.endsWith(')')) return
  const call = text.replace(/\\l?dots(?![a-zA-Z])/g, '...').replace(/\\textquotesingle(?![a-zA-Z])[ \t]?/g, "'")
  const match = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*\(([^\r\n]*)\)$/.exec(call)
  if (!match) return
  const args = match[1].trim().replace(tuple, 'tuple')
  if (!args || args.split(',').every(s => argument.test(s.trim()) || alternatives.test(s.trim()))) return call
}

/** A complete monospace field is an identifier. Keep actual descriptions,
 * including multiword instructions in the same font, in the translation. */
export function codeLabel(text: string, allowCalls = false) {
  if (!text.trimStart().startsWith('\\texttt{')) return false
  return text.trim().split(/[,;/|]\s*(?=\\texttt\{)/).every(part => {
    const field = /^\\texttt\{([^{}\r\n]+)\}$/.exec(part.trimEnd())
    return !!field && (allowCalls || !field[1].includes('(')) && !!codeName(field[1])
  })
}

/** Table labels often pair a checkpoint ID and an optional variant with a
 * literal reasoning level. The decimal point in a version is not prose. */
export function modelSettingLabel(latex: string) {
  return /^[A-Z][\w.+-]{0,42}\d[\w.+-]{0,28}(?:[ \t~]+[A-Z][A-Za-z0-9-]{1,20})?[ \t~]*\(\\texttt\{(?:minimal|none|low|medium|high|xhigh|max)\}\)$/.test(latex.trim())
}

// Earlier versions translated fragments inside an identifier, then put the
// identifier back. A dangling verb outside it (e.g. 把foo_bar) is not part of
// the source. Keep manual edits, annotations and the original snapshot.
export function strayCodeText(row: Segment) {
  if (row.kind !== 'cell' || !row.zhPayload || row.reviewed || !row.origLatex) return false
  if (modelSettingLabel(row.origLatex)) return row.status === 'done' && /\p{Script=Han}/u.test(row.zhPayload)
  if (!row.origLatex.includes('\\_') || !codeLabel(row.origLatex)) return false
  const parts = row.zhPayload.split(row.payload)
  if (parts.length !== 2) return false
  return (!parts[1] && /^(?:把|使|将|从|对|在|往|向|由|至|给|让|用|为)$/.test(parts[0].trim())) ||
    (!parts[0] && /^进行\p{Script=Han}{1,3}$/u.test(parts[1].trim()))
}

// A legacy translator could translate a command or its argument names as
// prose. Use the fully parsed *source* call, never a guessed API signature.
// Only a separate code cell can have translated argument names. In prose
// require an exact argument list, so explanatory words cannot disappear.
const callPunctuation = (text: string) => text.replace(/（/g, '(').replace(/）/g, ')').replace(/，/g, ',')
const callParts = (text: string): string[] => callPunctuation(text).match(/⟦\d+⟧|[A-Za-z_]\w*|\p{Script=Han}+|\S/gu) ?? []

export function cachedCallPayload(row: Segment) {
  const target = row.zhPayload
  if (row.reviewed || row.status !== 'done' || !target || !row.payload.includes('(') ||
      !row.origLatex?.includes('\\texttt{') || !/\p{Script=Han}/u.test(target)) return
  const cell = row.kind === 'cell' && codeLabel(row.origLatex, true)
  const edits: Array<{ start: number; end: number; original: string }> = []
  compactCode(row.payload, row.tokens, (original, name) => {
    if (!name.endsWith(')')) return original
    const first = /^⟦\d+⟧/.exec(original)![0], last = /⟦\d+⟧$/.exec(original)![0]
    const start = target.indexOf(first), stop = target.indexOf(last)
    if (start < 0 || stop <= start || target.lastIndexOf(first) !== start || target.lastIndexOf(last) !== stop) return original
    const end = stop + last.length
    const value = target.slice(start, end)
    if (value === original || !/\p{Script=Han}/u.test(value) || value.length > 768) return original
    const from = callParts(original), to = callParts(value)
    const open = from.indexOf('(')
    if (open < 1 || from.length !== to.length || !from.every((word, i) => word === to[i] ||
        ((cell || i < open) && /^[A-Za-z_]+$/.test(word) && /^\p{Script=Han}{1,8}$/u.test(to[i])))) return original
    edits.push({ start, end, original })
    return original
  })
  if (!edits.length) return
  let result = target
  let last = target.length
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    if (edit.end > last) return
    result = result.slice(0, edit.start) + edit.original + result.slice(edit.end)
    last = edit.start
  }
  if (!cell) return result
  // Account for paired code cells separated by a localized comma, but
  // never remove an explanation, extra call, number or out-of-order token.
  if (callPunctuation(result).replace(/\s/g, '') === row.payload.replace(/\s/g, '')) return row.payload
}

/** Collapse a complete *source* identifier into one temporary prompt marker.
 * Never change the stored source spans: an older draft or a cached translation
 * can still refer to the original underscore and brace marker numbers. */
export function compactCode(payload: string, tokens: ProtectedToken[],
  replace: (original: string, display: string) => string, simple = false) {
  if (!tokens.some(t => t.raw === '\\texttt{')) return payload
  let start = 0
  const parts: string[] = []
  for (const m of payload.matchAll(/⟦(\d+)⟧/g)) {
    const i = Number(m[1])
    if (m.index! < start || tokens[i]?.raw !== '\\texttt{') continue
    let end = m.index! + m[0].length
    let body = ''
    for (let j = i + 1; j < tokens.length; j++) {
      const next = payload.indexOf('⟦', end)
      if (next < 0 || next - end > 256) break
      const marker = '⟦' + j + '⟧'
      if (!payload.startsWith(marker, next)) break
      const chunk = payload.slice(end, next)
      if (/[\\⟧{}\r\n]/.test(chunk)) break
      body += chunk
      end = next + marker.length
      const raw = tokens[j].raw
      if (/^\\(?:_|l?dots|textquotesingle)$/.test(raw)) { body += raw; continue }
      if (raw !== '}') break
      const name = codeName(body)
      if (!name || (!simple && !/[_/.:(]/.test(name))) break
      parts.push(payload.slice(start, m.index), replace(payload.slice(m.index, end), name))
      start = end
      break
    }
  }
  return parts.length ? parts.join('') + payload.slice(start) : payload
}
