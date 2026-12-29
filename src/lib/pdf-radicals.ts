import { indexMark } from './pdf-source-scripts'

interface Box { x: number; y: number; right: number; bottom: number }
interface Row<T> { fields: T[]; content: string[] }

// TeX draws the root sign above the baseline. Poppler can put that glyph
// on the preceding line, or emit a denominator's index in a block of its own.
// Recover only a complete, indexed atom aligned with adjacent prose.
export function joinIndexedRadicals<T>(rows: Row<T>[], box: (field: T) => Box, tail?: Row<T>) {
  const input = tail ? [...rows, tail] : rows
  if (input.reduce((n, r) => n + r.content.length, 0) > 1600) return false
  const lines = input.map((row, line) => row.content.map((text, i) => {
    const bounds = box(row.fields[i])
    return { ...bounds, h: bounds.bottom - bounds.y, text, i, row, line }
  }))
  const words = lines.flat()
  const signs = words.filter(w => w.text === '√')
  if (signs.length > 32) return false
  type Word = typeof words[number]
  const changes: { sign: Word; atom: Word; sub: Word; top?: Word }[] = []
  const claimed = new Set<Word>(), conflict = new Set<Word>()
  for (const sign of signs) {
    const h = sign.h, width = sign.right - sign.x
    if (!(h > 0 && width > .72 * h && width < 1.16 * h)) continue
    const touching = words.filter(w => Math.abs(w.x - sign.right) < .035 * h &&
      w.y > sign.y + .60 * h && w.y < sign.y + 1.025 * h)
    if (touching.length !== 1) continue
    const atom = touching[0], size = atom.h
    if (!/^[A-Za-z]$/.test(atom.text) || atom.line < sign.line || atom.line > sign.line + 1 ||
        !(size > .60 * h && size < 1.08 * h && atom.right > atom.x && atom.right - atom.x < 1.30 * size)) continue
    const lowered = words.filter(w => Math.abs(w.x - atom.right) < .04 * size &&
      w.y > atom.y + .32 * size && w.y < atom.y + .68 * size)
    if (lowered.length !== 1) continue
    const sub = lowered[0]
    if (!/^(?:[A-Za-z]{1,6}|[0-9]{1,3})$/.test(sub.text) ||
        !(sub.h > .50 * size && sub.h < .84 * size && sub.bottom > atom.bottom + .02 * size &&
          sub.bottom < atom.bottom + .35 * size && sub.right > sub.x && sub.right - sub.x < size * sub.text.length)) continue
    // A long index moves the numerator's center past the start of the
    // denominator. Poppler may then emit the base before the numerator.
    const reversed = sign.row === atom.row && atom.i === sign.i + 1 &&
      /^[1-9]\d?$/.test(atom.row.content[atom.i + 1] ?? '') && (sub.row !== atom.row || sub.i === atom.i + 2)
    if (sub.row === atom.row ? sub.i !== atom.i + (reversed ? 2 : 1) :
      sub.line !== atom.line + 1 || sub.row.content.length !== 1) continue

    // In a tight line, both denominator glyphs may form a separate block.
    // Such a block must fit entirely under a numerator in the line above.
    const detached = sign.row !== atom.row && atom.row === sub.row && atom.row.content.length === 2
    if (atom.row === tail && !detached) continue
    const line = lines[detached ? sign.line : atom.line]
    const start = detached || sign.row === atom.row ? sign.i : atom.i
    const end = detached ? sign.i + 1 : sub.row === atom.row ? sub.i : reversed ? atom.i + 1 : atom.i
    const prev = line[start - 1], next = line[end + 1]
    const anchor = prev ?? next
    if (!anchor || !(anchor.h > 0)) continue
    const body = anchor.h
    if (prev && !(/[A-Za-z]{2,}$/.test(prev.text) && sign.x >= prev.right && sign.x - prev.right < .65 * body)) continue
    if (next && !(/^(?:[.,;:!?)]|[A-Za-z]{2})/.test(next.text) && next.x >= sub.right && next.x - sub.right < .65 * body &&
        Math.abs(next.y - anchor.y) < .12 * body && Math.abs(next.h - body) < .12 * body)) continue
    if ((!prev || !next) && (detached || line.length < 5 || !/[A-Za-z]{2,}/.test(anchor.text))) continue

    // A small numerator must be centered above the *entire* radical.
    // A baseline number or a separate power must stay outside the root.
    const top = reversed ? line[start + 2] : detached || start === atom.i - 2 ? line[start + 1] : undefined
    if (detached || top) {
      if (!top || !/^[1-9]\d?$/.test(top.text) || !(size > .55 * body && size < .82 * body &&
          top.h > .90 * size && top.h < 1.10 * size && top.x >= sign.x && top.right <= sub.right &&
          top.right > top.x && Math.abs(top.x + top.right - sign.x - sub.right) < .24 * size &&
          atom.y > top.y + 1.1 * size && atom.y < top.y + 1.66 * size &&
          top.y < anchor.y - .12 * body && atom.y > anchor.y + .45 * body && atom.y < anchor.y + .90 * body)) continue
    } else if ((start !== atom.i && start !== atom.i - 1) ||
               !(size > .84 * h && Math.abs(size - body) < .12 * body && Math.abs(atom.y - anchor.y) < .12 * body)) continue
    // Other glyphs in the expression's slot can mean a compound operand,
    // another line, or an additional part of the fraction.
    if (words.some(w => w !== sign && w !== atom && w !== sub && w !== top &&
        w.x < sub.right && w.right > sign.x && w.y < anchor.bottom && w.bottom > anchor.y)) continue
    if (claimed.has(atom)) conflict.add(atom)
    claimed.add(atom)
    changes.push({ sign, atom, sub, top })
  }
  let consumed = false
  for (const { sign, atom, sub, top } of changes) {
    if (conflict.has(atom)) continue
    const location = top ? sign : atom
    sign.row.content[sign.i] = atom.row.content[atom.i] = sub.row.content[sub.i] = ''
    location.row.content[location.i] = indexMark + '√' + (top?.text ?? '') + ':' + atom.text + ':' + sub.text + indexMark
    if (top) top.row.content[top.i] = ''
    if (sub.row === tail) consumed = true
  }
  return consumed
}

// Some layouts split one physical line at the radical into two or more
// blocks. Rebuild a candidate only from complete neighboring rows. The
// original rows are changed only after the full formula passes validation.
export function stitchRadicalLines<T>(lines: (Row<T> & Box)[], box: (field: T) => Box) {
  type Line = typeof lines[number]
  const unique = (items: Line[]) => items.length === 1 ? items[0] : undefined
  if (lines.length > 1000) return
  for (const [i, row] of lines.entries()) {
    const k = row.content.indexOf('√')
    if (k < 0 || (k !== row.content.length - 2 && row.content.length !== 1)) continue
    const near = lines.slice(Math.max(0, i - 4), i + 5).filter(l => l !== row && l.content.some(Boolean))
    const sign = box(row.fields[k]), h = sign.bottom - sign.y
    if (!(h > 0)) continue
    const alone = row.content.length === 1
    const left = alone ? unique(near.filter(l => l.right <= sign.x && l.right > sign.x - .72 * h &&
      l.y > sign.y + .45 * h && l.y < sign.y + 1.16 * h)) : row
    if (!left || left.content.length < 3 || left.content.indexOf('√') !== (alone ? -1 : k)) continue
    const prev = box(left.fields[alone ? left.fields.length - 1 : k - 1])
    const right = unique(near.filter(l => l.x >= sign.right - .04 * h && l.x < sign.right + 6 * h &&
      Math.abs(l.y - prev.y) < .15 * h && (alone ? /^[a-zA-Z]$/.test(l.content[0]) : /^[,.;:!?]$/.test(l.content[0]))))
    if (!right || right === left || right.content.includes('√')) continue
    const fragments = [row, right]
    const parts: Line[] = [left]
    if (alone) parts.push(row)
    else if (/^[1-9]\d?$/.test(row.content[k + 1])) {
      const denominator = unique(near.filter(l => l.content.length === 2 && Math.abs(l.x - sign.right) < .04 * h &&
        l.y > sign.y + .6 * h && l.y < sign.y + h))
      if (!denominator) continue
      parts.push(denominator)
      fragments.push(denominator)
    } else {
      const top = unique(near.filter(l => l.content.length === 1 && /^[1-9]\d?$/.test(l.content[0]) &&
        l.x >= sign.x && l.right < right.x && l.y < prev.y && l.bottom > prev.y))
      const sub = unique(near.filter(l => l.content.length === 1 && Math.abs(l.x - left.right) < h * .04 &&
        l.y > prev.y && l.right < right.x))
      if (!top || !sub) continue
      parts.push(top, sub)
      fragments.push(top, sub)
    }
    parts.push(right)
    const combined = { content: parts.flatMap(l => l.content), fields: parts.flatMap(l => l.fields) }
    joinIndexedRadicals([combined], box)
    const expected = alone ? left.content.length + 1 : k
    if (!combined.content[expected]?.startsWith(indexMark + '√')) continue
    Object.assign(left, combined, { right: right.right, bottom: Math.max(...parts.map(l => l.bottom)) })
    for (const other of fragments) if (other !== left) other.content.fill('')
  }
}

// Input PDF strings cannot supply indexMark. Validate the isolated atoms
// again here before writing a single protected math run to the reader.
export function typesetRadicals(text: string, plain: (s: string) => string) {
  if (!text.includes(indexMark + '√')) return plain(text)
  let result = '', cursor = 0
  for (const m of text.matchAll(/\ufdd0√([1-9]\d?)?:([A-Za-z]):([A-Za-z]{1,6}|\d{1,3})\ufdd0/g)) {
    const root = '\\sqrt{' + m[2] + '_{' + m[3] + '}}'
    result += plain(text.slice(cursor, m.index)) + '\\(' + (m[1] ? '\\frac{' + m[1] + '}{' + root + '}' : root) + '\\)'
    cursor = m.index + m[0].length
  }
  return result + plain(text.slice(cursor))
}
