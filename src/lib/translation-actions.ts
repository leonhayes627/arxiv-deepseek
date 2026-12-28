import { readBraceGroup, skipSpaces, visibleSource } from './latex/lex'

// These verbs are only unambiguous with a matching object and an explicit
// task column. In particular, "Open" alone can denote a model or a status.
const actions = new Map<string, [string, Record<string, string>]>([
  ['pour', ['倒', { water: '水', milk: '牛奶', tea: '茶', juice: '果汁' }]],
  ['make', ['做', { breakfast: '早餐', lunch: '午餐', dinner: '晚餐' }]],
  ['fold', ['折叠', { shirt: '衬衫', towel: '毛巾', napkin: '餐巾', clothes: '衣物' }]],
  ['stack', ['堆叠', { blocks: '积木', bowls: '碗', cups: '杯子' }]],
  ['open', ['打开', { door: '门', drawer: '抽屉', box: '盒子' }]],
  ['close', ['关上', { door: '门', drawer: '抽屉', box: '盒子' }]],
])

function taskName(text: string) {
  const match = /^([A-Za-z][a-z]+) (?:(?:a|the) )?([a-z]+)$/.exec(text)
  const action = match && actions.get(match[1].toLowerCase())
  if (!action || !Object.hasOwn(action[1], match[2])) return
  return action[0] + action[1][match[2]]
}

function collectTable(source: string, start: number, end: number, labels: Map<number, string>) {
  const spec = readBraceGroup(source, skipSpaces(source, start))
  if (!spec || spec.end > end) return
  const layout = source.slice(spec.cs, spec.ce).replace(/[pmb]\{[^{}]*\}/g, 'l').replace(/[|\s]/g, '')
  if (!/^[lcr]{2,16}$/.test(layout)) return
  const body = source.slice(spec.end, end).replace(/\\(?:toprule|midrule|bottomrule|hline)\b/g, s => ' '.repeat(s.length))
  let at = spec.end
  let column = -1, robot = false
  const candidates: [number, string][] = []
  const tasks = new Set<string>()
  for (const row of body.split('\\\\')) {
    const offset = at
    at += row.length + 2
    if (!row.trim()) continue
    // No guesses across macros, spanning cells, nested rows or math.
    if (/[\\{}$]/.test(row)) return
    const fields = row.split('&')
    if (fields.length !== layout.length) return
    if (column < 0) {
      const header = fields.map(c => c.trim().toLowerCase())
      column = header.indexOf('task')
      if (column < 0 || header.lastIndexOf('task') !== column) return
      robot = header.some(s => /^(?:robot|arm|body|embodiment)$/.test(s))
      continue
    }
    const cell = fields[column]
    const text = cell.trim()
    const label = taskName(text)
    if (label) tasks.add(label)
    else if (!(robot && /^[Dd]raw$/.test(text))) continue
    const pos = offset + fields.slice(0, column).reduce((n, s) => n + s.length + 1, 0)
    candidates.push([pos + cell.indexOf(text), label ?? '绘画'])
  }
  // Verify two different physical tasks before treating short names as
  // instructions. Check the entire grid before returning any one result.
  if (tasks.size >= 2) for (const [pos, name] of candidates) labels.set(pos, name)
}

/** Source offsets, never wording alone, identify a cell eligible for free
 * localization. Nested grids invalidate the enclosing and enclosed tables. */
export function taskLabels(source: string) {
  const labels = new Map<number, string>()
  if (!source.includes('\\begin{tabular}') || !/\btask\b/i.test(source)) return labels
  const visible = visibleSource(source)
  let depth = 0, start = -1
  for (const tag of visible.matchAll(/\\(begin|end)\s*\{(tabular\*?|tabularx|longtable|array|tabu|tblr)\}/g)) {
    if (tag[1] === 'begin') {
      start = depth === 0 && tag[2] === 'tabular' ? tag.index + tag[0].length : -1
      depth++
    } else if (depth > 0 && --depth === 0) {
      if (start >= 0 && tag[2] === 'tabular' && tag.index - start <= 32768) collectTable(visible, start, tag.index, labels)
      start = -1
    }
  }
  return labels
}
