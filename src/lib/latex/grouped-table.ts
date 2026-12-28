import { readBraceGroup } from './lex'

type Edit = { start: number; end: number; text: string }
type Band = { title: string; start: number; end: number }
const tex = String.raw

/** A dense grid sometimes presents the same numerical series under several
 * distinct group headings. Validate the column specification, the spans, the
 * rule endpoints and the repeated headings independently before paging it.
 * Never expand user macros or split arbitrary tabular cells on an ampersand. */
const plain = /^[\p{L}\p{N} .,+/()\-]{1,36}$/u
const cellName = (s: string) => plain.test(s.replaceAll(tex`$\to$`, ' '))
const stack = /^\\shortstack\{([^{}\\]+)\\\\([^{}\\]+)\}$/
function heading(s: string) {
  if (plain.test(s)) return true
  const chunks = stack.exec(s)
  return !!chunks && plain.test(chunks[1]) && plain.test(chunks[2])
}
function cells(row: string) {
  if (!row.endsWith('\\\\') || row.includes('\\&')) return []
  return row.slice(0, -2).split('&').map(c => c.trim())
}

function columns(spec: string, top: string, rules: string, names: string[]) {
  const parts = spec.replace(/[ \t]/g, '').split(/<\{\\hspace\{(\d(?:\.\d+)?)ex\}\}/)
  const fields = parts.filter((_, i) => i % 2 === 0)
  const gaps = parts.filter((_, i) => i % 2 === 1)
  if (fields.some(f => !/^[lcr]+$/.test(f)) || gaps.length < 2 || gaps.length > 4 ||
      gaps.some(g => g !== gaps[0] || Number(g) <= 0)) return
  const format = fields.join('')
  const prefix = fields[0].length, width = fields[1].length
  if (prefix < 2 || prefix > 6 || width < 6 || width > 12 ||
      format.length < 24 || format.length > 40 || names.length !== format.length || !names.every(heading)) return
  const titles = cells(top)
  if (titles.length !== prefix + gaps.length || titles.slice(0, prefix).some(Boolean)) return
  const rulesText = rules.replace(/[ \t]/g, '')
  const bands: Band[] = []
  let at = prefix, expected = ''
  for (let i = 0; i < gaps.length; i++) {
    const name = /^\\multicolumn\{(\d{1,2})\}\{c\}\{([^{}]+)\}$/.exec(titles[prefix + i])
    if (!name || Number(name[1]) !== width || !plain.test(name[2]) || bands.some(b => b.title === name[2])) return
    const last = i === gaps.length - 1
    const group = fields[i + 1]
    if (group.slice(0, width) !== fields[1] || group.length > width + Number(last)) return
    if (names.slice(at, at + width).some((v, j) => v !== names[prefix + j])) return
    // An optional final evaluation column can qualify the last model,
    // e.g. a separate external test result. It must belong to the final rule.
    if (group.length > width && stack.exec(names[at + width])?.[1].trim() !== names[at + width - 1]) return
    const end = at + group.length
    expected += '\\cmidrule(r' + (last ? '' : '{' + gaps[0] + 'ex}') + '){' + (at + 1) + '-' + end + '}'
    bands.push({ title: name[2], start: at, end })
    at = end
  }
  if (rulesText !== expected) return
  return { bands, format, prefix, width }
}

/** The original table is still used in narrow columns. All data considered
 * here are static text, so TeX may safely skip the unselected branch. Keep
 * one caption, one label, and the original source offsets on later lines. */
export function groupedTable(source: string, at: number): Edit[] | undefined {
  const block = source.slice(at, at + 65536)
  const head = /^\s*\{table\}\s*\[[!htbp]{1,5}\]\s*\{/.exec(block)
  if (!head) return
  const start = head[0].length
  const before = block.slice(start, start + 512)
  const options = /^\s*\\setlength\s*(?:\\tabcolsep|\{\\tabcolsep\})\s*\{(?:0?\.\d+|1)pt\}\s*\\centering\s*\\tiny\s*\\begin\{adjustwidth\}\{(-(?:\d?\.\d+|\d+)(?:in|mm|cm|pt))\}\{\1\}\s*\\begin\{center\}\s*\\begin\{tabular\}\{([^\r\n]+)\}\s*\\toprule[ \t]*\r?\n/.exec(before)
  if (!options) return
  const from = start + options[0].length
  const end = block.indexOf('\\bottomrule', from)
  if (end < 0) return
  const closing = /^\\bottomrule\s*\\end\{tabular\}\s*\\end\{center\}\s*\\end\{adjustwidth\}/.exec(block.slice(end))
  if (!closing) return
  const stop = end + closing[0].length
  const caption = /^\s*\\caption\s*(?=\{)/.exec(block.slice(stop))
  if (!caption) return
  const body = readBraceGroup(block, stop + caption[0].length)
  if (!body || /\\(?:caption|label|begin|end)\b/.test(block.slice(body.cs, body.ce))) return
  const last = /^\s*\}\s*\\label\s*\{[\w:.-]+\}\s*\\end\{table\}/.exec(block.slice(body.end))
  if (!last) return
  const lines = block.slice(from, end).split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  if (lines.length < 5 || lines.length > 83 || !/\\\\\s*\\midrule$/.test(lines[2])) return
  const names = cells(lines[2].replace(/\s*\\midrule$/, ''))
  const grid = columns(options[2], lines[0], lines[1], names)
  if (!grid) return
  const { bands, format, prefix, width } = grid
  const data = lines.slice(3).map(cells)
  const required = prefix + width * bands.length
  for (const row of data) {
    if (row.length !== names.length) return
    if (!row.some(Boolean)) continue
    if (!row[0] || !row[1] || !row.slice(0, prefix).every(s => !s || cellName(s)) ||
        !row.slice(prefix).every((x, i) => (!x && prefix + i >= required) || /^\d{1,6}(?:\.\d{1,6})?$/.test(x))) return
  }
  if (!data.some(row => row[0])) return
  const panels = bands.map(({ title, start: a, end: b }, i) => {
    const subset = (row: string[]) => row.slice(0, prefix).concat(row.slice(a, b)).join('&') + '\\\\'
    return tex`\centering\scriptsize\setlength{\tabcolsep}{2pt}\renewcommand{\arraystretch}{.88}` +
      (i ? tex`\textbf{\tablename~\thetable}\par\smallskip` : '') +
      '\\begin{tabular}{' + format.slice(0, prefix) + format.slice(a, b) + '}\\toprule ' +
      '&'.repeat(prefix) + '\\multicolumn{' + width + '}{c}{' + title + '}\\\\' +
      '\\cmidrule(r){' + (prefix + 1) + '-' + (prefix + b - a) + '} ' +
      subset(names) + '\\midrule ' + data.map(subset).join('') + '\\bottomrule\\end{tabular}\\par'
  })
  const extra = panels.slice(1).map(p => '\\begin{table}[!htbp]{' + p + '}\\end{table}').join('')
  if (extra.length > 16000) return
  const narrow = '\\ifdim\\columnwidth<390pt\\relax'
  const insert = at + body.end + last[0].length
  return [
    { start: at + start, end: at + start, text: narrow },
    { start: at + stop, end: at + stop, text: '\\else ' + panels[0] + '\\fi' },
    { start: insert, end: insert, text: narrow + '\\else ' + extra + '\\fi{}' },
  ]
}
