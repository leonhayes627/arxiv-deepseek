import { argumentStart, readBraceGroup } from './lex'

type Intertext = { start: number; cs: number; ce: number; end: number }

/** amsmath intertext is ordinary paragraph material between rows. Match
 * top-level commands only, never a literal example or a macro parameter.
 * Work on the masked input so a commented-out line cannot split a display. */
export function equationIntertext(visible: string, env: string, start: number, end: number) {
  if (!/^(?:align|alignat|flalign|gather|multline)\*?$/.test(env)) return
  const body = visible.slice(start, end)
  if (!body.includes('intertext') || /\\(?:[gex]?def|let|newcommand|renewcommand|providecommand)\b/.test(body)) return
  const prefix = env.startsWith('alignat') ? /^\s*\{\s*\d+\s*\}/.exec(body)?.[0] : ''
  if (prefix === undefined) return
  const ranges: Intertext[] = []
  const token = /\\(?:begin|end)\s*\{[A-Za-z0-9*@]+\}|\\[A-Za-z@]+|\\[\s\S]|[{}]/g
  let braces = 0, nested = 0
  let m: RegExpExecArray | null
  while ((m = token.exec(body))) {
    if (m[0] === '{') braces++
    else if (m[0] === '}') braces--
    else if (!braces) {
      if (m[0].startsWith('\\begin') && m[0].endsWith('}')) nested++
      else if (m[0].startsWith('\\end') && m[0].endsWith('}')) nested--
      else if (!nested && (m[0] === '\\intertext' || m[0] === '\\shortintertext')) {
        const group = readBraceGroup(body, argumentStart(body, token.lastIndex))
        if (!group || body[group.ce] !== '}') return
        ranges.push({ start: start + m.index, cs: start + group.cs, ce: start + group.ce, end: start + group.end })
        token.lastIndex = group.end
      }
    }
    if (braces < 0 || nested < 0) return
  }
  if (ranges.length && !braces && !nested) return { ranges, prefix }
}
