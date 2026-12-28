import { compactCode } from './latex/identifiers'
import type { ProtectedToken } from './types'

// Compare explicit pairings, not the order of the sentences. An absent or
// ambiguous pairing is not proof that the translation is wrong.
type Links = Map<string, string>

function attach(links: Links, key: string, value: string) {
  // Repeated references to the same paper, or several values assigned to x,
  // cannot reliably be distinguished by their order in the source.
  links.set(key, links.has(key) ? '' : value)
}

// A closed permutation of three (or more) owners can change every assignment
// without swapping any two directly. Compare only matched, unambiguous keys.
export function permutedValues(original: Links, translated: Links) {
  const changes = new Set<string>()
  const balance = new Map<string, number>()
  for (const [key, before] of original) {
    const after = translated.get(key)
    if (!before || !after || before === after) continue
    // Both sides must use the same category and unit. In particular, the
    // apparently exchanged 100 cm and 1 m may be legitimate conversions.
    if (before.includes(':') && before.slice(0, before.indexOf(':')) !== after.slice(0, after.indexOf(':'))) continue
    if (changes.has(after + '\0' + before)) return true
    changes.add(before + '\0' + after)
    balance.set(before, (balance.get(before) ?? 0) + 1)
    balance.set(after, (balance.get(after) ?? 0) - 1)
  }
  return changes.size > 2 && [...balance.values()].every(n => n === 0)
}

const numeric = /[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/
const unit = /%|ms|milliseconds?|毫秒|s|seconds?|秒|mm|毫米|cm|厘米|km|千米|m|米|Hz|赫兹|KB|MB|GB/
const measurement = new RegExp('(?<![\\w.+-])(' + numeric.source + ')[\\s~]*(' + unit.source + ')$')
const assignedUnit = new RegExp('^[\\s~]*(' + unit.source + ')(?![a-zA-Z])')
const unitAliases: Record<string, string> = {
  millisecond: 'ms', milliseconds: 'ms', 毫秒: 'ms', second: 's', seconds: 's', 秒: 's',
  毫米: 'mm', 厘米: 'cm', 千米: 'km', 米: 'm', 赫兹: 'Hz',
}
const assignment = new RegExp('^[\\s~]*(to|is|was|equals?|:=|=|设为|设置为|定为|初始化为|取值为|等于|为|取)[\\s~]*(' +
  numeric.source + ')(?!\\d|[.,]\\d)', 'i')

function quantity(number: string, name = '') {
  return 'value-' + (unitAliases[name] ?? name) + ':' + number
}

function anchor(prefix: string, code: Links, tokens: ProtectedToken[]) {
  const before = prefix.replace(/[\s~]+$/, '')
  const mark = before.match(/⟦(\d+)⟧$/)
  if (mark) {
    if (code.has(mark[0])) return 'code:' + code.get(mark[0])
    const t = tokens[Number(mark[1])]
    if (t?.kind === 'math') return 'math:' + t.raw
    return
  }
  const amount = measurement.exec(before)
  if (amount) return quantity(amount[1], amount[2])
  const name = before.match(/(?<![\w./+-])[A-Za-z][A-Za-z0-9]*(?:[-._][A-Za-z0-9]+)*$/)?.[0]
  if (name && /\d|[a-z][A-Z]/.test(name)) return 'model:' + name.toLowerCase()
}

function bindings(text: string, tokens: ProtectedToken[]) {
  const code: Links = new Map(), references: Links = new Map(), formulas: Links = new Map()
  const compact = compactCode(text, tokens, (original, name) => {
    const mark = original.match(/^⟦\d+⟧/)![0]
    code.set(mark, name)
    return mark
  }, true).replace(/⟦(\d+)⟧/g, (mark, id) => {
    const raw = tokens[Number(id)]?.raw
    return raw === '\\%' ? '%' : raw === '\\,' ? ' ' : mark
  }).replace(/[０-９．＋－％]/g, c => c.normalize('NFKC')).replace(/[−﹣]/g, '-')
  for (const m of compact.matchAll(/⟦(\d+)⟧/g)) {
    const t = tokens[Number(m[1])]
    if (t?.kind === 'cite' || t?.kind === 'ref') {
      const bound = anchor(compact.slice(Math.max(0, m.index - 128), m.index), code, tokens)
      attach(references, t.raw, bound ?? '')
    } else if (t?.kind === 'math') {
      const end = m.index + m[0].length
      const tail = compact.slice(end, end + 100)
      const value = assignment.exec(tail)
      if (!value) continue
      if (/^to$/i.test(value[1]) && !/\b(?:set|sets|setting|assign(?:s|ed|ing)?|fix(?:ed|es)?)\b/i.test(
        compact.slice(Math.max(0, m.index - 130), m.index))) continue
      const rest = tail.slice(value[0].length)
      const suffix = assignedUnit.exec(rest)?.[1]
      // Treat a bare number as such only at a clear phrase boundary.
      // An unknown unit may be a valid conversion, e.g. 2 kg and 2000 g.
      if (!suffix && !/^[\s~]*(?:$|[⟦,.;:!?、，。；：！？)）]|和|与|及|且|并|而|而且|and\b|or\b|but\b)/i.test(rest)) continue
      attach(formulas, t.raw, quantity(value[2], suffix))
    }
  }
  return { references, formulas }
}

export function bindingProblem(source: string, value: string, tokens: ProtectedToken[]): string | null {
  if (!tokens.some(t => t.kind === 'cite' || t.kind === 'ref' || t.kind === 'math')) return null
  const from = bindings(source, tokens)
  if (from.references.size === 0 && from.formulas.size < 2) return null
  const to = bindings(value, tokens)
  // A citation directly following a complete code identifier on both sides
  // has an explicit owner. A section reference in nearby prose does not.
  for (const [key, before] of from.references) {
    const after = to.references.get(key)
    if (before.startsWith('code:') && after?.startsWith('code:') && before !== after) {
      return '引用所紧跟的代码标识符发生变化，请核对引用和代码的对应关系'
    }
  }
  if (permutedValues(from.references, to.references)) return '引用对应的对象发生对调，请保留引用与原对象的对应关系'
  if (permutedValues(from.formulas, to.formulas)) return '公式或变量对应的数值发生对调，请核对各自的赋值'
  return null
}
