import { activeSource } from './inputs'

/** Split only a small-font, tightly spaced matrix of per-class scores.
 * The first two columns identify a row. Repeat them for navigation but
 * emit each metric exactly once. Leave complex cells, rules, counters,
 * nested tables and externally resized boxes to the regular width pass. */
export function readableMetricTables(source: string) {
  if (!source.includes('\\begin{tabular*}') || !source.includes('\\tiny')) return source
  const visible = activeSource(source)
  const head = /\\begin\{table\}(?:\[[!htbp]+\])?\s*\\(?:ssmall|tiny|scriptsize)\s*\\centering\s*\\setlength\{\\tabcolsep\}\{(?:[01](?:\.\d{1,3})?|2(?:\.0{1,3})?)pt\}\s*/g
  const opening = /\\begin\{tabular\*\}\{\\textwidth\}\{l\|c\|c\|(c{17,23})\}/y
  const close = '\\end{tabular*}'
  let pos = 0, out = ''
  for (const title of visible.matchAll(head)) {
    const start = title.index + title[0].length
    if (start < pos) continue
    opening.lastIndex = start
    const match = opening.exec(visible)
    if (!match || !source.startsWith(match[0], start)) continue
    const end = visible.indexOf(close, opening.lastIndex)
    if (end < 0 || end - start > 24000 || !/^\s*\\caption\b/.test(visible.slice(end + close.length, end + close.length + 200))) continue
    const body = source.slice(opening.lastIndex, end)
    const split = divideScores(body, match[1].length + 1)
    if (!split) continue
    out += source.slice(pos, start) + split
    pos = end + close.length
  }
  return pos ? out + source.slice(pos) : source
}

function divideScores(body: string, metrics: number) {
  const size = Math.ceil(metrics / 2)
  const first = ['\\begin{tabular}{@{}l|c|c|' + 'c'.repeat(size - 1) + '@{}}']
  const last = ['\\begin{tabular}{@{}l|c|' + 'c'.repeat(metrics - size) + '@{}}']
  let rows = 0
  for (const line of body.split('\n')) {
    const text = line.trim()
    if (!text || text.startsWith('%')) {
      if (text) first.push(line)
      continue
    }
    if (/^\\(?:hline|noalign\{\\smallskip\})$/.test(text)) {
      first.push(line)
      last.push(line)
      continue
    }
    if (!text.endsWith('\\\\') || ++rows > 13) return
    const cells = text.slice(0, -2).split('&').map(cell => cell.trim())
    if (cells.length !== metrics + 2) return
    if (rows === 1) {
      if (!cells.every(cell => /^(?:\\tiny\s+)?[A-Za-z0-9\u4e00-\u9fff.+/-]{1,12}$/.test(cell)) ||
          !cells.slice(2).every(cell => cell.startsWith('\\tiny '))) return
    } else {
      // A copied label, footnote or counter would duplicate a destination.
      if (!cells.slice(0, 2).every(cell => /^(?:\\tiny\s+)?[A-Za-z0-9.+/-]{1,28}(?:~?\\cite\{[\w.:+-]{1,80}\})?$/.test(cell))) return
      if (!cells.slice(2).every(cell => /^(?:\d{1,3}\.\d{1,3}|\\textbf\{\d{1,3}\.\d{1,3}\})$/.test(cell))) return
    }
    first.push(cells.slice(0, size + 2).join(' & ') + '\\\\')
    last.push([...cells.slice(0, 2), ...cells.slice(size + 2)].join(' & ') + '\\\\')
  }
  if (rows < 5) return
  return '\\begingroup\\scriptsize\\let\\tiny\\scriptsize\n' + first.join('\n') + '\n\\end{tabular}\n' +
    '\\par\\vspace{3pt}\\noindent\n' + last.join('\n') + '\n\\end{tabular}\\endgroup'
}
