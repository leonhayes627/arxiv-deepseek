// Poppler may place a whole column of prose in one block, while each
// row name gets its own block. Only pair cells when their geometry agrees
// with a numbered caption, a heading row and a run of complete text rows.
interface Box { x: number; y: number; right: number; bottom: number; text: string }
const middle = (b: Box) => (b.y + b.bottom) / 2
const center = (b: Box) => (b.x + b.right) / 2
const caption = /^table\s+(?:[a-z]?\d+(?:\.\d+)*|[ivxl]+)\s*[.:\u2013\u2014-]\s*[A-Z]/i
const label = /^(?:item|attribute|feature|term|component|aspect|category|criterion|criteria|characteristic|parameter|property|dimension|factor|type|metric|method|concept|name|task|stage|approach|field|variable|symbol|operation|key|function|step|description|definition|meaning|explanation)s?$/i
const cellText = /^[a-zA-Z0-9][a-zA-Z0-9, .:?()/+'’&\-\u2010\u2013→↔]{0,160}$/
type Join = (a: string, b: string) => string
type TextRow = Box & { heading: false; tableRow: boolean }

function recover<T extends Box>(all: T[], title: T, width: number, body: number, join: Join) {
  const central = Math.abs(center(title) - width * .5) <= width * .10
  const left = central || center(title) < width / 2 ? 0 : width / 2
  const right = central || center(title) >= width / 2 ? width : width / 2
  if (title.x < left || title.right > right) return
  const nearby = all.filter(line => line.y >= title.bottom - body * .08 && line.x >= left && line.right <= right)
  if (!nearby.length || nearby[0].y - title.bottom > body * 2.4) return
  const h = nearby[0].bottom - nearby[0].y
  if (h < body * .58 || h > body * 1.25) return
  const head = nearby.filter(line => Math.abs(middle(line) - middle(nearby[0])) < h * .22).sort((a, b) => a.x - b.x)
  if (head.length < 2 || head.length > 6 || !head.some(t => label.test(t.text)) ||
      !head.every(t => t.text.length <= 46 && /[a-z].*[a-z]/i.test(t.text) && cellText.test(t.text)) ||
      head.some((t, i) => i && t.x - head[i - 1].right < h * 1.5) ||
      center(head[0]) > center(title) || center(head.at(-1)!) < center(title)) return
  const columns: T[][] = head.map(() => [])
  const edges = head.map(t => [t.x, t.right])
  const used = new Set([...head, title])
  let prev = head[0].bottom
  for (const line of nearby) {
    if (used.has(line)) continue
    const c = head.findIndex(l => Math.abs(center(l) - center(line)) < h * .42)
    if (c < 0 || line.y - prev > 2 * h || caption.test(line.text)) break
    if (line.y < head[0].bottom - h * .12 || !cellText.test(line.text) || !/[a-z]{2}/i.test(line.text) ||
        Math.abs(line.bottom - line.y - h) > h * .18 || columns[c].length >= 160) return
    const last = columns[c].at(-1)
    if (last && line.y < last.bottom - h * .12) return
    edges[c][0] = Math.min(edges[c][0], line.x)
    edges[c][1] = Math.max(edges[c][1], line.right)
    columns[c].push(line)
    used.add(line)
    prev = Math.max(prev, line.bottom)
  }
  // Intersecting column extents, a missing cell or a complex math fragment
  // means a linearization might change the meaning. Leave the page alone.
  if (columns.some(col => col.length < 2) ||
      edges.some(([x], i) => i && x - edges[i - 1][1] < .32 * h) ||
      nearby.some(b => !used.has(b) && b.y < prev - h * .12)) return
  const rows: TextRow[] = [{ ...title, heading: false, tableRow: false }]
  function append(cells: string[], top: number, bottom: number) {
    rows.push({ x: edges[0][0], right: edges.at(-1)![1], y: top, bottom,
      text: cells.join(' | '), heading: false, tableRow: true })
  }
  append(head.map(t => t.text), head[0].y, head[0].bottom)
  const pos = head.map(() => 0)
  while (pos[0] < columns[0].length) {
    const first = columns.map((col, i) => col[pos[i]])
    if (first.some(cell => !cell)) return
    // A single-line cell sits at the vertical center of the row. Its
    // baseline anchors wrapped cells to either side, regardless of draw order.
    const target = Math.max(...first.map(middle))
    const top = Math.min(...first.map(c => c.y))
    if (top < rows.at(-1)!.bottom - h * .12) return
    let bottom = top
    const cells: string[] = []
    for (const [i, col] of columns.entries()) {
      const start = first[i]
      let end = col[pos[i]++], text = end.text
      while ((start.y + end.bottom) / 2 < target - h * .22) {
        const next = col[pos[i]++]
        if (!next || next.y - end.bottom > h * .65 || next.y - start.y > h * 4) return
        text = join(text, next.text)
        end = next
      }
      if (Math.abs((start.y + end.bottom) / 2 - target) > h * .22) return
      bottom = Math.max(bottom, end.bottom)
      cells.push(text)
    }
    if (cells.join('').length > 650 || cells[0].length > 80 || !/[a-z]{3}/i.test(cells[0])) return
    append(cells, top, bottom)
  }
  if (rows.length < 4 || pos.some((n, i) => n !== columns[i].length)) return
  return { used, rows }
}

export function textTables<T extends Box>(all: T[], width: number, body: number, join: Join) {
  const used = new Set<T>(), rows: TextRow[] = []
  if (all.length > 2800 || !all.some(l => caption.test(l.text))) return { used, rows }
  const sorted = [...all].sort((a, b) => a.y - b.y || a.x - b.x)
  for (const title of sorted.filter(l => caption.test(l.text)).slice(0, 12)) {
    const table = recover(sorted, title, width, body, join)
    if (!table || [...table.used].some(t => used.has(t))) continue
    for (const t of table.used) used.add(t)
    rows.push(...table.rows)
  }
  return { used, rows }
}
