interface Box { x: number; y: number; right: number; bottom: number }

export function scriptDigits(text: string, sub: boolean) {
  const digits = sub ? '₀₁₂₃₄₅₆₇₈₉₊₋․' : '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻․'
  return Array.from(text, c => digits['0123456789+-.'.indexOf(c === '−' ? '-' : c)]).join('')
}

// Poppler separates e.g. u and xx, or N and eff. Keep a verified
// subscript distinct from a following word throughout line merging.
// U+FDD0 cannot occur in the decoded PDF text (see plainWord).
export const indexMark = '\ufdd0'
const indexedVariable = /^(?:[([{|/,+−=-]|[(\[]?[A-Za-z]?\(|\[\[)?[A-Za-zα-ωΑ-Ω∆]$/u

export function joinVariableIndices(words: string[], box: (i: number) => Box) {
  for (let i = 1; i < words.length; i++) {
    const base = words[i - 1], index = words[i]
    const letters = /^(?:[A-Za-z]{1,4}|(?:\d{1,2}:)?[A-Za-z](?:[+−-]\d{1,2})?)$/.test(index)
    const digit = /^\d{1,3}$/.test(index)
    if ((!letters && !digit) || (!indexedVariable.test(base) &&
        !(letters && (/^d[xyztr]$/.test(base) || base === 'uu' && /^[xyzt]{1,2}$/.test(index))))) continue
    if (digit && base.length === 1 && base !== 'L') continue // ordinary numeric scripts use numberScript
    const a = box(i - 1), b = box(i)
    let y = a.y, bottom = a.bottom
    // A calligraphic L can have an exaggerated descender. In an L_p
    // norm, two aligned words on either side give the text baseline.
    if (base === 'L' && i >= 2 && i + 1 < words.length &&
        (/^relative$/i.test(words[i - 2]) || /^-?norm\b/i.test(words[i + 1]))) {
      const left = box(i - 2), right = box(i + 1), h = left.bottom - left.y
      if (h > 0 && a.bottom - y > 1.55 * h && a.bottom - y < 2.1 * h &&
          Math.abs(a.y - left.y) < h * .15 && Math.abs(right.y - left.y) < h * .04 &&
          Math.abs(right.bottom - left.bottom) < h * .04 && left.right <= a.x && b.right <= right.x) {
        y = left.y
        bottom = left.bottom
      }
    }
    const h = bottom - y, size = b.bottom - b.y
    if (!(h > 0 && Math.abs(b.x - a.right) < h * .055 && size > h * .50 && size < h * .84 &&
        b.y > y + h * .32 && b.y < y + h * .70 && b.bottom > bottom + h * .025 &&
        b.bottom < bottom + h * .38 && b.right > b.x && b.right - b.x < h * index.length)) continue
    let value = index
    // In L_{1:T-1}, the final minus sometimes has an unusually deep
    // glyph box. The range and sign must share a lowered top and fit.
    if (/^\d{1,2}:[A-Za-z]$/.test(index) && /^−\d{1,2}$/.test(words[i + 1] ?? '')) {
      const last = box(i + 1)
      if (Math.abs(last.y - b.y) < .04 * h && last.x >= b.right && last.x - b.right < .15 * h &&
          last.right > last.x && last.right - last.x < 1.65 * h && last.bottom - last.y < 1.3 * h &&
          last.bottom >= b.bottom - .06 * h) {
        value += words[i + 1]
        words[i + 1] = ''
      }
    }
    words[i - 1] += digit ? scriptDigits(index, true) : indexMark + value.replace('−', '-') + indexMark
    words[i] = ''
  }
}

// A legacy math font may build ≳ or ≲ by superimposing a tilde on
// the comparison, then emit that tilde several chunks later in the XML.
export function joinStackedComparisons<T>(rows: { fields: T[]; content: string[] }[], box: (field: T) => Box) {
  const marks = rows.flatMap(row => row.content.flatMap((text, i) =>
    /^[<>∼]$/.test(text) ? [{ text, row, i, ...box(row.fields[i]) }] : []))
  if (marks.length > 100) return
  const pairs = marks.filter(a => a.text !== '∼').flatMap(a => {
    const w = a.right - a.x, h = a.bottom - a.y
    if (!(w > 0 && h > 0)) return []
    const matches = marks.filter(b => b.text === '∼' && Math.abs(a.x - b.x) < .02 * w &&
      Math.abs(a.right - b.right) < .02 * w && b.y - a.y > .37 * h && b.y - a.y < .68 * h &&
      b.bottom - a.bottom > .1 * h && b.bottom - a.bottom < .42 * h)
    return matches.length === 1 ? [{ a, b: matches[0] }] : []
  })
  for (const { a, b } of pairs) {
    if (pairs.some(p => p.a !== a && p.b === b)) continue
    let sign = a.text === '>' ? '≳' : '≲'
    // A trailing "∼ 100." would otherwise become an isolated numeric
    // row, which the table filter quite correctly discards in general.
    if (a.row !== b.row && b.i === 0 && b.row.content.length === 2 &&
        /^\d{1,8}(?:\.\d+)?[.,;:]?$/.test(b.row.content[1])) {
      const next = box(b.row.fields[1]), h = b.bottom - b.y
      if (a.i !== a.row.content.length - 1 || next.x < b.right || next.x - b.right > h * .7 ||
          Math.abs(next.bottom - b.bottom) > h * .32) continue
      sign += ' ' + b.row.content[1]
      b.row.content[1] = ''
    }
    a.row.content[a.i] = sign
    b.row.content[b.i] = ''
  }
}

// In legacy TeX extension fonts, a wide summation sign can be decoded
// as P and grouped with the text a line above. The same holds for J
// (circled dot). Reattach only a displaced glyph with an unambiguous
// geometric anchor. An ordinary P, a superscript or a solitary variable
// is insufficient evidence to modify either line.
export function joinOffsetOperators<T>(rows: { fields: T[]; content: string[] }[], box: (field: T) => Box) {
  const lines = rows.map(row => row.content.map((text, i) => ({ ...box(row.fields[i]), row, text, i })))
  type Word = typeof lines[number][number]
  const changes: { glyph: Word; target: Word; drop?: Word; text: string }[] = []
  const used = new Set<Word>()
  const conflict = new Set<Word>()
  for (const [index, line] of lines.entries()) {
    if (!line.some(w => w.text === 'P' || w.text === 'J')) continue
    const near = lines.slice(Math.max(0, index - 1), index + 9).flat()
    if (near.length > 320) continue
    for (const glyph of line) {
      const h = glyph.bottom - glyph.y
      const ratio = (glyph.right - glyph.x) / h
      const sum = glyph.text === 'P' && ratio > 1.62 && ratio < 1.75
      const dot = glyph.text === 'J' && ratio > 1.72 && ratio < 1.75
      if (!(h > 0 && (sum || dot))) continue
      const adjacent = near.filter(w => w.x >= glyph.right - .03 * h && w.x < glyph.right + .48 * h &&
        w.y > glyph.y - .8 * h && w.y < glyph.y + 1.17 * h && w.right > w.x)
      if (adjacent.length !== 1) continue
      const target = adjacent[0]
      if (target.row === glyph.row) continue
      const dx = (target.x - glyph.right) / h
      const dy = (target.y - glyph.y) / h
      const size = (target.bottom - target.y) / h
      let text = '', drop: Word | undefined
      if (Math.abs(dx) < .03 && dy > .85 && dy < 1.10 && size > .85 && size < 1.12 &&
          (sum ? /^[a-z]$/ : /^[a-z]=\d{1,2}\.\.\.[a-z]$/).test(target.text)) {
        text = (sum ? '∑' : '⊙') + indexMark + target.text + indexMark
      } else if (sum && dx > .28 && dx < .40 && dy > .08 && dy < .22 &&
          size > 1.65 && size < 1.9 && /^[a-zA-Z]$/.test(target.text)) {
        const mark = near.find(w => w.row === target.row && w.i === target.i + 1)
        if (!mark || !/^[α-ω]$/.test(mark.text) || Math.abs(mark.x - target.right) >= .025 * h ||
            mark.y - target.y <= .3 * h || mark.y - target.y >= .55 * h ||
            mark.bottom <= target.bottom + .06 * h || mark.bottom >= target.bottom + .26 * h) continue
        drop = mark
        text = '∑' + target.text + indexMark + mark.text + indexMark
      }
      if (!text) continue
      if (used.has(target)) conflict.add(target)
      used.add(target)
      changes.push({ glyph, target, drop, text })
    }
  }
  for (const { glyph, target, drop, text } of changes) {
    if (conflict.has(target)) continue
    glyph.row.content[glyph.i] = ''
    target.row.content[target.i] = text
    if (drop) drop.row.content[drop.i] = ''
  }
}

// Poppler can emit an upper error on a line *before* its base, and a
// lower error in the middle of a different line. Never assign a lone
// sign or a neighboring column's value based on text order alone.
export function joinUncertainties<T>(
  rows: { fields: T[]; content: string[] }[], box: (field: T) => Box,
) {
  const numbers = rows.map((row, index) => row.content.flatMap((text, i) =>
    /^[þ+−-]?\d{1,7}(?:\.\d{1,7})?$/.test(text)
      ? [{ ...box(row.fields[i]), row, index, i, text }] : []))
  type Num = typeof numbers[number][number]
  const pairs: { base: Num; upper: Num; lower: Num }[] = []
  const used = new Map<Num, number>()
  for (const [index, line] of numbers.entries()) {
    if (!line.some(n => /^\d/.test(n.text))) continue
    const near = numbers.slice(Math.max(0, index - 4), index + 5).flat()
    if (near.length > 120 || !near.some(n => /^[þ+]/.test(n.text))) continue
    for (const base of line) {
      const h = base.bottom - base.y
      if (!/^\d/.test(base.text) || !(h > 0 && base.right > base.x)) continue
      const touching = near.filter(n => Math.abs(n.x - base.right) < h * .03 && n.right > n.x &&
        n.bottom - n.y > h * .4 && n.bottom - n.y < h * 1.08)
      const up = touching.filter(n => /^[þ+]/.test(n.text) && n.y > base.y - h * .56 &&
        n.y < base.y + h * .03 && n.bottom < base.bottom - h * .23 && n.bottom > base.y + h * .23)
      const down = touching.filter(n => /^[−-]/.test(n.text) && n.y > base.y + h * .27 &&
        n.y < base.y + h * .8 && n.bottom > base.bottom + h * .03 && n.bottom < base.bottom + h * .42)
      if (up.length !== 1 || down.length !== 1 || Math.abs(up[0].x - down[0].x) > h * .025) continue
      // A separate operator or private delimiter between the two rows
      // indicates a display whose other operands are still out of order.
      const begin = Math.min(index, up[0].index, down[0].index)
      const end = Math.max(index, up[0].index, down[0].index)
      if (rows.slice(begin, end + 1).some(r => r.content.some(s => /\p{Co}/u.test(s)) ||
          r.content.length === 1 && /^[=≈≤≥]$/.test(r.content[0]))) continue
      pairs.push({ base, upper: up[0], lower: down[0] })
      for (const n of [up[0], down[0]]) used.set(n, (used.get(n) ?? 0) + 1)
    }
  }
  let legacy = false
  for (const { base, upper, lower } of pairs) {
    if (used.get(upper) !== 1 || used.get(lower) !== 1) continue
    const { content, fields } = base.row
    const i = base.i
    // Some legacy symbol fonts map plus and equals to thorn and a
    // quarter. Require both glyphs and a variable on the same baseline.
    if (upper.text.startsWith('þ') && i >= 2 && content[i - 1] === '¼' &&
        /^[a-zA-Zα-ωΑ-Ω]$/.test(content[i - 2])) {
      const op = box(fields[i - 1]), variable = box(fields[i - 2])
      const h = base.bottom - base.y
      if (Math.abs(variable.y - base.y) < h * .1 && Math.abs(op.y - base.y) < h * .1 &&
          op.right - op.x > h * .5 && op.x > variable.right && op.x - variable.right < h * .5 &&
          base.x > op.right && base.x - op.right < h * .5) {
        content[i - 1] = '='
        legacy = true
      }
    }
    content[i] += scriptDigits('+' + upper.text.slice(1), false) + scriptDigits(lower.text, true)
    upper.row.content[upper.i] = lower.row.content[lower.i] = ''
  }
  return legacy
}

// Only called after both a geometrically verified error stack and paired
// legacy delimiters were seen in this PDF. Scope substitutions to explicit
// math operands. Keep fractions in running text and ordinary equations.
export function legacyMath(text: string) {
  return text
    .replace(/ð([A-Za-zα-ωΑ-Ω0-9][A-Za-zα-ωΑ-Ω0-9 þ=]{0,12})Þ/g, '($1)')
    .replace(/(\b[A-Z]\d{3,6})þ(\d{2,6}\b)/g, '$1+$2')
    .replace(/(?<!\w)([A-Za-zα-ωΑ-Ω]\d?[₀-₉]?|\d) þ (?=[A-Za-zα-ωΑ-Ω]\d?[₀-₉]?(?!\w))/g, '$1 + ')
    .replace(/(?<!\w)([A-Z]{1,3}|[b-zα-ωΑ-Ω][₀-₉]?|[A-Z][₀-₉]) ¼ (?=\d|[A-Za-zα-ωΑ-Ω][₀-₉]?(?!\w))/g, '$1 = ')
    .replace(/\b([kM]?erg|[kMGT]?eV|[kcm]m)=([cs])(?=[²³.,; ]|$)/g, '$1/$2')
    .replace(/([a-zA-Z][²³]) =s(?=[.,; ]|$)/g, '$1/s')
}
