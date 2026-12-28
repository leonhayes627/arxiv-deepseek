import type { ProtectedToken } from './types'

const limit = 16_384
const numericLiteral = Symbol('JSON number')
const prefix = /^(?:json(?: (?:input|output|example))?|(?:(?:sample|example) )?(?:input|output)(?: json)?|(?:示例|样例)?(?:输入|输出)(?:示例|样例)?|json(?:示例|样例|输入|输出))\s*[:：]\s*/i

// JSON in a paper is data, even when a key happens to be "translation".
// Do not search arbitrary prose for braces or treat TeX grouping as JSON.
export function exampleBody(text: string) {
  return text.trim().replace(prefix, '')
}

function shape(candidate: string) {
  const body = exampleBody(candidate).replace(/[.。]$/, '').trimEnd()
  if (!/^[\[{]/.test(body) || !body.includes('"') || !/[\]}]$/.test(body)) return
  // Bound the parser before calling it. Count keys outside strings so a
  // duplicate key silently discarded by JSON.parse cannot appear valid.
  let depth = 0, fields = 0, size = 0, string = false
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (string) {
      if (ch === '\\') i++
      else if (ch === '"') string = false
    } else if (ch === '"') string = true
    else if (ch === '{' || ch === '[') { depth++; size++ }
    else if (ch === '}' || ch === ']') depth--
    else if (ch === ':') fields++
    else if (ch === ',') size++
    if (depth < 0 || depth > 12 || size > 512) return
  }
  if (depth || string) return
  function signature(x: unknown): unknown {
    if (Array.isArray(x)) return ['array', x.map(signature)]
    if (x && typeof x === 'object') {
      if (numericLiteral in x) return ['number', x[numericLiteral]]
      const keys = Object.keys(x).sort()
      fields -= keys.length
      return ['object', keys.map(k => [k, signature((x as Record<string, unknown>)[k])])]
    }
    if (typeof x === 'string') return x.trim() ? 'text' : 'empty'
    return x
  }
  try {
    // Compare numbers at their own keys, before IEEE 754 rounding can
    // collapse adjacent IDs. Node 22+ provides the original JSON literal.
    const result = signature(JSON.parse(body, (_key, value, context?: { source?: string }) =>
      typeof value === 'number' ? { [numericLiteral]: context?.source ?? String(value) } : value))
    if (!fields) return JSON.stringify(result)
  } catch { /* A fragment or informal notation is not a JSON example. */ }
}

function examples(text: string, tokens: ProtectedToken[]) {
  const samples = new Map<number, string>()
  if (text.length > limit || !text.includes('"')) return samples
  const visible = text.replace(/⟦(\d+)⟧/g, (mark, id) => {
    const raw = tokens[Number(id)]?.raw
    return raw === '\\{' || raw === '\\}' ? raw[1] : mark
  })
  const root = shape(visible)
  if (root) samples.set(-1, root)
  // Inline examples require an explicit monospace span. Plain quoted words
  // and lists inside a sentence may be reordered or punctuated in Chinese.
  let code: { id: number; start: number } | undefined
  for (const mark of visible.matchAll(/⟦(\d+)⟧/g)) {
    const id = Number(mark[1])
    const raw = tokens[id]?.raw
    if (raw === '\\texttt{') code = { id, start: mark.index! + mark[0].length }
    else if (code && raw === '}') {
      const value = shape(visible.slice(code.start, mark.index))
      if (value) samples.set(code.id, value)
      code = undefined
    } else if (raw?.endsWith('{')) code = undefined
  }
  return samples
}

export function jsonExampleProblem(source: string, value: string, tokens: ProtectedToken[]) {
  if (!source.includes('"') || !/[\[{⟦]/.test(source)) return null
  const original = examples(source, tokens)
  if (!original.size) return null
  const translated = examples(value, tokens)
  for (const [span, schema] of original) {
    if (translated.get(span) !== schema) return '请保留 JSON 示例的原有字段名、值类型和数组项数'
  }
  return null
}
