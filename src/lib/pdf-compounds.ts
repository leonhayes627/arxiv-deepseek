interface Box { x: number; right: number; y: number; bottom: number }

// Ln denotes a lanthanide and A may denote a generic crystal site in a
// longer composition, e.g. ACu₃Ti₄O₁₂. Never accept A as an isolated ion.
const names = new Set(('H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr ' +
  'Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os ' +
  'Ir Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv Ts Og Ln A').split(' '))
const elements = /^(?:[A-Z][a-z]?){1,5}$/
const index = /^\d{1,3}(?:\/\d{1,3})?$/
const charge = /^\d{1,2}[+−-]$/

function countElements(s: string) {
  if (!elements.test(s)) return 0
  const symbols = s.match(/[A-Z][a-z]?/g)!
  return symbols.every(part => names.has(part)) ? symbols.length : 0
}

/** A lowered, touching, smaller number is evidence of a subscript. Keep
 * baseline values and lists apart. Do not infer stoichiometry from prose. */
export function joinCompounds(words: string[], box: (i: number) => Box) {
  for (let i = 0; i + 1 < words.length; i++) {
    if (!(index.test(words[i + 1]) || charge.test(words[i + 1])) || !countElements(words[i])) continue
    const base = box(i), h = base.bottom - base.y
    if (!(h > 0)) continue
    let right = base.x, out = '', atoms = 0, marks = 0, ion = false, j = i
    while (j < words.length && j - i < 20) {
      const n = countElements(words[j])
      const sub = index.test(words[j])
      const sup = charge.test(words[j])
      if (!n && !(sub || sup)) break
      const part = box(j), gap = (part.x - right) / h
      if (!(gap > -.12 && gap < .15)) break
      const ratio = (part.bottom - part.y) / h, drop = (part.y - base.y) / h
      if (n) {
        if (!(ratio > .8 && ratio < 1.18 && Math.abs(drop) < .2)) break
        atoms += n
        out += words[j]
      } else {
        if (!(ratio > .38 && ratio < .87) || !countElements(words[j - 1])) break
        if (sub ? !(drop > .25 && drop < .77) : !(drop < -.03 && part.bottom < base.bottom - .21 * h)) break
        const digits = sub ? '₀₁₂₃₄₅₆₇₈₉⁄' : '⁰¹²³⁴⁵⁶⁷⁸⁹⁄⁺⁻'
        out += Array.from(words[j], ch => digits['0123456789/+-'.indexOf(ch === '−' ? '-' : ch)]).join('')
        ion = sup
        marks++
      }
      right = part.right
      j++
      if (ion) break
    }
    if (!marks || (atoms < 3 && /^A(?![a-z])/.test(out)) || (atoms < 2 && !(ion && words[i].length === 2)) || atoms > 12 || out.length > 48) continue
    words[i] = out
    words.fill('', i + 1, j)
    i = j - 1
  }
}

/** Emit a single protected math span only for validated chemical symbols
 * and script digits. Everything else goes through ordinary PDF escaping. */
export function typesetCompounds(text: string, plain: (s: string) => string) {
  if (!/[₀-₉⁺⁻]/u.test(text)) return plain(text)
  const compounds = /(?<![\w₀-₉])(?:[A-Z][a-z]?(?:[₀-₉]{1,3}(?:⁄[₀-₉]{1,3})?|[⁰¹²³⁴⁵⁶⁷⁸⁹]{1,2}[⁺⁻])?){1,12}(?![\w₀-₉])/gu
  let out = '', cursor = 0
  for (const match of text.matchAll(compounds)) {
    const raw = match[0]
    if (!/[₀-₉⁺⁻]/u.test(raw)) continue
    const parts = [...raw.matchAll(/([A-Z][a-z]?)([₀-₉⁄⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻]*)/gu)]
    if (!parts.every(p => names.has(p[1])) || (parts.length < 3 && parts.some(p => p[1] === 'A')) ||
        (parts.length < 2 && !(parts[0][1].length === 2 && /[⁺⁻]$/u.test(raw)))) continue
    const formula = parts.map(([, symbol, script]) => {
      const suffix = script.normalize('NFKC').replace('⁄', '/').replace('−', '-')
      return '\\mathrm{' + symbol + '}' + (suffix ? (/[⁺⁻]$/u.test(script) ? '^' : '_') + '{' + suffix + '}' : '')
    }).join('')
    out += plain(text.slice(cursor, match.index)) + '\\(' + formula + '\\)'
    cursor = match.index + raw.length
  }
  return out + plain(text.slice(cursor))
}
