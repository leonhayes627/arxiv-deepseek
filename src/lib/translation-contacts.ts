import type { ProtectedToken, Segment } from './types'

type Candidate = Pick<Segment, 'kind' | 'payload' | 'tokens'>

// Project only printed escapes into an address. A formula, reference or
// unknown command must break the match, even inside a group of aliases.
const escaped = new Map([['\\_', '_'], ['\\%', '%'], ['\\{', '{'], ['\\}', '}'], ['\\#', '#'], ['\\&', '&'], ['\\$', '$']])
const mailbox = /(?<![\w.%+@/\\!#&$-])(?<![\w.]['’])(?:\{[\w.%+'!#&$\-, \t]{3,512}\}|[\w%+-][\w.%+'!#&$-]{0,63})@(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.){1,8}[a-z]{2,63}(?![\w@/-]|\.+[a-z\d])/gi

function addresses(payload: string, tokens: ProtectedToken[], replace: (s: string) => string) {
  if (!payload.includes('@')) return payload
  let text = payload
  const offsets = [0]
  if (payload.includes('⟦')) {
    text = ''
    for (const part of payload.matchAll(/⟦(\d+)⟧|[\s\S]/g)) {
      text += part[1] ? escaped.get(tokens[Number(part[1])]?.raw) ?? '\0' : part[0]
      offsets.push(part.index! + part[0].length)
    }
  }
  let start = 0
  let out = ''
  for (const match of text.matchAll(mailbox)) {
    const local = match[0].split('@')[0]
    const names = local.startsWith('{') ? local.slice(1, -1).split(',').map(s => s.trim()) : [local]
    if ((local.startsWith('{') && names.length < 2) || names.some(name =>
      !/^[\w%+-][\w.%+'!#&$-]{0,63}$/.test(name) || /\.$|\.\./.test(name))) continue
    const from = offsets[match.index!] ?? match.index!
    const end = match.index! + match[0].length
    const to = offsets[end] ?? end
    out += payload.slice(start, from) + replace(payload.slice(from, to))
    start = to
  }
  return out + payload.slice(start)
}

// A lone address in a footnote or title needs no request. Keep even short
// labels ("Contact:", "Email:") and any unrecognised material translatable.
export function addressOnly({ payload, tokens }: Candidate) {
  if (!payload.includes('@')) return false
  const rest = addresses(payload, tokens, () => '')
  if (rest === payload) return false
  return !/[^\s,;().]/.test(rest.replace(/⟦(\d+)⟧/g, (mark, id) =>
    /^(?:\\texttt\{|\\?[{}]|\\href\{mailto:[\w.%+-]+@[\w.-]+\})$/.test(tokens[Number(id)]?.raw) ? '' : mark))
}

// Protect a complete, signed author list only. Never infer author names
// from capitalization alone or take a partial match out of a prose list.
export function signatureStart(row: Candidate) {
  if (!['title', 'footnote', 'para'].includes(row.kind) || !/\bauthors?\b/i.test(row.payload)) return
  const { payload, tokens } = row
  const first = tokens.findIndex(t => t.raw === '\\mbox{')
  if (first < 0) return
  const start = payload.indexOf('⟦' + first + '⟧')
  if (start < 0) return
  const before = payload.slice(0, start)
  if (row.kind === 'para') {
    // Some templates put a front-matter footnote and the byline in a
    // single paragraph. Require both the footnote and a style boundary.
    if (tokens[0].raw !== '\\footnote{' || !/^⟦0⟧(?:The )?Authors (?:are )?listed\b/i.test(before)) return
    let last = first - 1
    while (last > 0 && /^\\(?:bf|bfseries|small|footnotesize|newline)$/.test(tokens[last].raw)) last--
    if (last === first - 1 || tokens[last].raw !== '}' ||
        before.slice(before.lastIndexOf('⟦' + last + '⟧')).replace(/⟦\d+⟧|\s/g, '')) return
  } else if (!/\bauthors\s*:\s*$/i.test(before)) return
  const list = payload.slice(start).split(/,\s*/)
  if (list.length < 3) return
  for (const [i, item] of list.entries()) {
    const m = /^⟦(\d+)⟧([^⟦⟧]{3,100})⟦(\d+)⟧⟦(\d+)⟧$/.exec(item)
    const id = first + i * 3
    if (!m || Number(m[1]) !== id || Number(m[3]) !== id + 1 || Number(m[4]) !== id + 2 ||
        tokens[id]?.raw !== '\\mbox{' || tokens[id + 1]?.kind !== 'math' ||
        !/^\$\^(?:\*|\\dag(?:ger)?|\d|\{\d{1,2}\})\$$/.test(tokens[id + 1].raw) ||
        tokens[id + 2]?.raw !== '}') return
    if (!/^\p{Lu}[\p{L}\p{M}'’-]+(?: (?:\p{Lu}\.?|\p{Lu}[\p{L}\p{M}'’-]+)){0,3} \p{Lu}[\p{L}\p{M}'’-]+$/u.test(m[2]) ||
        /\b(?:Dr|Prof|Sir|Mrs?|Ms|Authors?|Contributions?|Corresponding|Equal|Writing|Research|University|Institute|Team)\b/i.test(m[2])) return
  }
  return start
}

export function compactContacts(row: Candidate, lock: (s: string, display: string) => string) {
  const start = signatureStart(row)
  const body = addresses(row.payload.slice(0, start), row.tokens, s => lock(s, '邮箱地址，勿展开'))
  return start === undefined ? body : body + lock(row.payload.slice(start), '作者署名及上标，勿展开')
}

export function hasAddress(text: string) {
  return /@[\w.-]+\.[A-Za-z]{2,}/.test(text)
}

// A temporary mailbox has no permanent marker in the stored source. Keep
// it in its original wrapper and in the same order as any other addresses.
// Reordering data or references on the same side remains possible.
export function contactsMatch(prompt: string, value: string, contacts: Set<string>, originals: string[]) {
  if (!contacts.size) return true
  if (hasAddress(value) && !hasAddress(prompt)) return false
  const order: string[] = []
  const anchors = new Map<string, number>()
  for (const m of prompt.matchAll(/⟦(\d+)⟧/g)) {
    if (contacts.has(m[0])) order.push(m[0])
    else if (originals[Number(m[1])].includes('⟦')) anchors.set(m[0], order.length)
  }
  let seen = 0
  for (const m of value.matchAll(/⟦(\d+)⟧/g)) {
    if (contacts.has(m[0])) {
      if (order[seen++] !== m[0]) return false
      if (originals[Number(m[1])].includes('@')) {
        const before = value.slice(Math.max(0, m.index! - 2), m.index)
        const end = m.index! + m[0].length
        if (/(?:[\w.%+@/\\!#&$-]|[\w.]['’])$/.test(before) ||
            /^(?:[\w@/-]|\.[a-z\d])/i.test(value.slice(end, end + 2))) return false
      } else if (!value.endsWith(m[0])) return false
    } else if (anchors.has(m[0]) && anchors.get(m[0]) !== seen) return false
  }
  return seen === order.length
}
