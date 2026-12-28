import { readBraceGroup } from './lex'

type Edit = { start: number; end: number; text: string }
type Basis = 'linewidth' | 'textwidth' | 'columnwidth'
const dimensions = { linewidth: 'LongLine', textwidth: 'LongText', columnwidth: 'LongColumn' }

/** A longtable must be able to split across pages. Only adjust relative
 * paragraph columns with known padding and rules. Leave natural widths,
 * arbitrary inserts, custom column types and repeated rules to the author. */
function columns(spec: string, offset: number) {
  const field = /\s*(\|?)\s*(?:>\s*\{\s*\\(?:raggedright|raggedleft|centering)\s*\\arraybackslash\s*\}\s*)?[pmb]\s*\{\s*(0?\.\d{1,7})\s*\\(linewidth|textwidth|columnwidth)\s*\}/y
  const left = /^\s*@\s*\{\s*\}/.exec(spec)
  const changes: Edit[] = []
  const sums = { linewidth: 0, textwidth: 0, columnwidth: 0 }
  let at = left?.[0].length ?? 0, rules = 0
  while (changes.length < 12) {
    field.lastIndex = at
    const m = field.exec(spec)
    if (!m) break
    const width = Number(m[2])
    if (!width) return
    const basis = m[3] as Basis
    sums[basis] += width
    rules += m[1].length
    const start = offset + at + m[0].lastIndexOf('\\')
    changes.push({ start, end: start + basis.length + 1, text: '\\ArxivZh' + dimensions[basis] })
    at = field.lastIndex
  }
  const right = /^\s*(\|?)\s*(@\s*\{\s*\})?\s*$/.exec(spec.slice(at))
  const sum = sums.linewidth + sums.textwidth + sums.columnwidth
  if (!right || changes.length < 2 || sum < .75 || sum > 1.15) return
  rules += right[1].length
  const pads = 2 * changes.length - Number(!!left) - Number(!!right[2])
  const args = [sums.linewidth.toFixed(6), pads, rules, sums.textwidth.toFixed(6), sums.columnwidth.toFixed(6)]
  const hook = '\\AddToHookNext{env/longtable/begin}{\\ArxivZhLongTable{' + args.join('}{') + '}}'
  return { changes, hook }
}

export function fitLongTables(masked: string, source: string, edits: Edit[]) {
  for (const m of masked.matchAll(/\\begin\s*\{longtable\}\s*(?:\[\s*[lcr]\s*\]\s*)?(?=\{)/g)) {
    const start = m.index + m[0].length
    const header = masked.slice(start, start + 4096)
    const group = readBraceGroup(header, 0)
    if (!group || header[group.ce] !== '}') continue
    const spec = header.slice(group.cs, group.ce)
    const offset = start + group.cs
    const original = source.slice(offset, offset + spec.length)
    if (original !== spec && original.replace(/%[^\r\n]*/g, c => ' '.repeat(c.length)) !== spec) continue
    const plan = columns(spec, offset)
    if (plan) edits.push({ start: m.index, end: m.index, text: plan.hook }, ...plan.changes)
  }
}
