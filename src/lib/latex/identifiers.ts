import type { ProtectedToken, Segment } from '../types'

/** A complete monospace field is an identifier. Keep actual descriptions,
 * including multiword instructions in the same font, in the translation. */
export function codeLabel(text: string) {
  if (!text.trimStart().startsWith('\\texttt{')) return false
  return text.trim().split(/[,;/|]\s*(?=\\texttt\{)/).every(part =>
    /^\\texttt\{(?:[A-Za-z0-9./:+_-]|\\_)+\}$/.test(part.trimEnd()) && /[a-zA-Z0-9]/.test(part.slice(8)))
}

// Earlier versions translated fragments inside an identifier, then put the
// identifier back. A dangling verb outside it (e.g. 把foo_bar) is not part of
// the source. Keep manual edits, annotations and the original snapshot.
export function strayCodeText(row: Segment) {
  if (row.kind !== 'cell' || !row.zhPayload || row.reviewed ||
      !row.origLatex?.includes('\\_') || !codeLabel(row.origLatex)) return false
  const parts = row.zhPayload.split(row.payload)
  if (parts.length !== 2) return false
  return (!parts[1] && /^(?:把|使|将|从|对|在|往|向|由|至|给|让|用|为)$/.test(parts[0].trim())) ||
    (!parts[0] && /^进行\p{Script=Han}{1,3}$/u.test(parts[1].trim()))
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
    let name = ''
    for (let j = i + 1; j < tokens.length; j++) {
      const next = payload.indexOf('⟦', end)
      if (next < 0 || next - end > 256) break
      const marker = '⟦' + j + '⟧'
      if (!payload.startsWith(marker, next)) break
      const chunk = payload.slice(end, next)
      if (!/^[\w./:+-]*$/.test(chunk)) break
      name += chunk
      end = next + marker.length
      if (tokens[j].raw === '\\_') { name += '_'; continue }
      if (tokens[j].raw !== '}' || !/[a-zA-Z0-9]/.test(name) ||
        (!simple && !/[_/.:]/.test(name))) break
      parts.push(payload.slice(start, m.index), replace(payload.slice(m.index, end), name))
      start = end
      break
    }
  }
  return parts.length ? parts.join('') + payload.slice(start) : payload
}
