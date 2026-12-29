import type { ProtectedToken } from '../types'

/** Single stylized framework names such as OpenRUA, XGBoost or
 * PagedAttention. A capitalized word or a multiword phrase is prose. */
export function methodName(text: string) {
  return /^[A-Za-z][A-Za-z0-9.+-]{1,78}[A-Za-z0-9+]$/.test(text) &&
    (/[a-z][A-Z]/.test(text) || /^[A-Z]{2,}[a-z]{2,}/.test(text))
}

// A saved monospace field can have acquired adjacent prose along with
// the name. Only undo short word-for-word spellings. In particular never
// drop a suffix, number, negation or delimiter when rebuilding a draft.
function simpleCodeSpelling(original: string, field: string) {
  if (field.trim() === original) return true
  if (/[未没无不否非禁勿]/.test(field)) return false
  const source = original.split(/([A-Za-z]+)/)
  const target = field.split(/([A-Za-z]+|\p{Script=Han}+)/u)
  return target.length === source.length && source.every((part, i) => part === target[i] ||
    (i % 2 === 1 && /^\p{Script=Han}{1,4}$/u.test(target[i])))
}

/** Only new model output and layout samples should pin stylized names.
 * A cached translation may have an intentionally reviewed spelling. */
export function preserveIdentifiers(source: string, translated: string, tokens: ProtectedToken[],
  options: { methodNames?: boolean; cached?: boolean } = {}) {
  for (let i = 0; i < tokens.length; i++) {
    const mono = tokens[i].raw === '\\texttt{'
    if (!mono && (!options.methodNames || !/^\\(?:emph|textit|textbf|textsf|textsc)\{$/.test(tokens[i].raw))) continue
    let j = i + 1
    while (tokens[j]?.raw === '\\_') j++
    if (tokens[j]?.raw !== '}') continue
    const open = '⟦' + i + '⟧'
    const close = '⟦' + j + '⟧'
    const first = source.indexOf(open)
    if (first < 0) continue
    const last = source.indexOf(close, first + open.length)
    if (last < 0) continue
    const original = source.slice(first + open.length, last)
    if (!original || (mono ? !/^[\w./:+-]+$/.test(original.replace(/⟦\d+⟧/g, '_')) : !methodName(original))) continue
    const start = translated.indexOf(open)
    const end = translated.indexOf(close)
    if (start < 0 || end <= start) continue
    // Never delete unrelated markers to repair a moved or damaged span.
    const inner = translated.slice(start + open.length, end)
    if (/[⟦⟧]/.test(inner) && (!mono || /[⟦⟧]/.test(inner.replace(/⟦\d+⟧/g, '')) ||
        inner.match(/⟦\d+⟧/g)?.join() !== original.match(/⟦\d+⟧/g)?.join())) continue
    if (options.cached && !simpleCodeSpelling(original, inner)) continue
    translated = translated.slice(0, start + open.length) + original + translated.slice(end)
  }
  return translated
}

/** 编译关键的结构性哨兵：花括号必须保持相对顺序，否则配对会乱 */
const structural = (raw: string) => raw.startsWith('}') || raw.endsWith('{')

export interface RestoreResult {
  ok: boolean
  latex?: string
  reason?: string
  /** 哨兵顺序发生了变化（不一定是错误，但可用于降权重试） */
  reordered?: boolean
}

/** 允许标记内多余空格，方括号形式的普通编号保持原样。 */
function normalizeSentinels(s: string): string {
  return s
    .replace(/⟦\s*(\d+)\s*⟧/g, '⟦$1⟧')
    .replace(/\uFFFD/g, '')
}

/**
 * 对"纯文本片段"做安全处理。注意：**只对哨兵之间的散文调用**，
 * 绝不能对还原后的 latex 整体调用，否则会把 `\cite{key}` 的花括号也转义掉。
 */
export function sanitizeText(input: string): string {
  // A slice between two formula markers is not a Markdown paragraph.
  // Its leading sign, "[data](73)" or "__init__" may be literal data.
  let s = input.replace(/\\/g, '')

  // 半角 LaTeX 特殊字符转义（全角字符 ctex 能直接处理，不动）
  s = s.replace(/([%&#${}_])/g, '\\$1')
  s = s.replace(/\^/g, '\\textasciicircum{}')
  s = s.replace(/~/g, '\\textasciitilde{}')

  // 清理控制字符与零宽字符
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '')

  // 必须保持单段（一段拆两段会让左右对照整体错位）
  s = s.replace(/\s+/g, ' ')

  return s
}

/**
 * 把模型译文里的哨兵换回原始 LaTeX。
 *
 * 关键：按哨兵**切片**处理，只对文本片段转义，哨兵还原的内容原样放回。
 */
export function restorePayload(zhPayload: string, tokens: ProtectedToken[], original?: string): RestoreResult {
  const normalized = normalizeSentinels(zhPayload).replace(/~(?=\s*⟦)|(?<=[A-Za-z])~(?=\d)/g, ' ')
  const parts = normalized.split(/(⟦\d+⟧)/)
  const sourceTies = original && /(?<!\\)~/.test(original)

  const seen: number[] = []
  const structuralSeq: number[] = []
  const out: string[] = []
  /** 上一段是否以控制词结尾（\vs / \emph 这类） */
  let prevEndedWithControlWord = false

  const pushText = (t: string) => {
    if (!t) return
    if (prevEndedWithControlWord && /^\p{L}/u.test(t)) {
      // XeTeX 里汉字是 catcode 11，`\vs左` 会被咽成一个未定义控制序列
      out.push(' ')
    }
    out.push(t)
    prevEndedWithControlWord = false
  }

  for (const part of parts) {
    const m = /^⟦(\d+)⟧$/.exec(part)
    if (m) {
      const idx = Number(m[1])
      if (String(idx) !== m[1] || !Number.isInteger(idx) || idx < 0 || idx >= tokens.length) {
        return { ok: false, reason: '编号标记无效，请保留原有编号' }
      }
      seen.push(idx)
      if (structural(tokens[idx].raw)) structuralSeq.push(idx)
      out.push(tokens[idx].raw)
      prevEndedWithControlWord = /\\[A-Za-z]+$/.test(tokens[idx].raw)
    } else if (part) {
      if (/[⟦⟧]/.test(part)) return { ok: false, reason: '占位标记格式错误' }
      // An author may have tied a unit or an equality to a formula,
      // e.g. $x$~=~-0.84. Keep the ties instead of printing tildes.
      // A newly written range such as 10~20 is still literal prose.
      if (sourceTies && part.includes('~')) {
        pushText(part.split(/(?<!\d)~|~(?!\d)/g).map(sanitizeText).join('~'))
      } else pushText(sanitizeText(part))
    }
  }

  // 多重集必须严格等于 {0..n-1}
  const sorted = [...seen].sort((a, b) => a - b)
  const expected = tokens.map((_, k) => k)
  if (sorted.length !== expected.length || sorted.some((v, k) => v !== expected[k])) {
    const missing = expected.filter((k) => !seen.includes(k))
    const dup = seen.filter((v, k) => seen.indexOf(v) !== k)
    return {
      ok: false,
      reason: missing.length
        ? `标记缺失：${missing.slice(0, 3).map((k) => `⟦${k}⟧`).join(' ')}`
        : `标记重复：${dup.slice(0, 3).map((k) => `⟦${k}⟧`).join(' ')}`,
    }
  }

  // 结构性哨兵（花括号）必须保持原有相对顺序
  const expectedStructural = tokens
    .map((t, k) => (structural(t.raw) ? k : -1))
    .filter((k) => k >= 0)
  for (let k = 0; k < expectedStructural.length; k++) {
    if (structuralSeq[k] !== expectedStructural[k]) {
      return { ok: false, reason: '花括号位置被改动，可能破坏括号配对' }
    }
  }

  const latex = out.join('').trim()
  if (!latex) return { ok: false, reason: '译文为空' }

  // 前缀平衡校验：任何时候都不允许右括号多于左括号
  if (braceBalance(latex) !== (original ? braceBalance(original) : '0,0')) {
    return { ok: false, reason: '回填后花括号不平衡' }
  }

  return { ok: true, latex, reordered: seen.some((v, i) => v !== i) }
}

/** 花括号前缀平衡检查（跳过转义与注释） */
function braceBalance(s: string): string {
  let depth = 0
  let min = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\\') {
      i++
      continue
    }
    if (c === '%') {
      const nl = s.indexOf('\n', i)
      if (nl < 0) break
      i = nl
      continue
    }
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      min = Math.min(min, depth)
    }
  }
  return [min, depth].join(',')
}

/** A declared inline wrapper keeps its original invocation in the PDF.
 * The reader needs delimiters even if the author hid them inside a macro. */
export function readableMath(t: ProtectedToken) {
  return /^\\[a-zA-Z@]+\s*\{/.test(t.raw) && t.display?.startsWith('\\(') ? t.display : t.raw
}

/** 从 payload / 译文生成可读文本（公式保留 $...$ 交给前端渲染） */
export function toReadable(payload: string, tokens: ProtectedToken[], lang: 'en' | 'zh',
  reference = defaultReference, names?: Map<string, string>): string {
  const parts = normalizeSentinels(payload)
    .replace(/~(?=\s*⟦)|(?<=[A-Za-z])~(?=\d)|(?<=⟧)~|~(?=[=<>])|(?<=[=<>])~|(?<=\d)~(?=[A-Za-z])/g, ' ')
    .split(/(⟦\d+⟧)/)
  const out: string[] = []
  const pieces: string[] = []
  // Only unescape prose. In math, \{ and \} are visible delimiters and
  // \%, \# and \& are data, not a comment, a parameter or an alignment tab.
  function flushProse() {
    if (!out.length) return
    pieces.push(out.join('')
      .replace(/(\d[–—])[ \t]+(?=\d)/g, '$1')
      .replace(/\\textasciicircum\{\}/g, '^')
      .replace(/\\textasciitilde\{\}/g, '~')
      .replace(/\\([%&#{}_])/g, '$1')
      .replace(/[ \t]+/g, ' '))
    out.length = 0
  }
  for (const part of parts) {
    const m = /^⟦(\d+)⟧$/.exec(part)
    if (m) {
      const t = tokens[Number(m[1])]
      if (!t) continue
      if (t.kind === 'math') { flushProse(); pieces.push(readableMath(t)) }
      else if (t.kind === 'cite' || t.kind === 'ref') out.push(reference(t) ?? defaultReference(t) ?? '')
      else if (t.kind === 'align' || t.raw === '&') out.push(' ')
      else if (t.raw === '\\,') out.push('\u2009')
      else if (/^\\textendash(?:\{\})?$/.test(t.raw)) out.push('–')
      else if (/^\\textemdash(?:\{\})?$/.test(t.raw)) out.push('—')
      else if (/^\\graycircle\{[1-9]\}$/.test(t.raw)) out.push(String.fromCharCode(0x245f + Number(t.raw.at(-2))))
      else if (/^\\[%&#{}_ ]$/.test(t.raw)) out.push(t.raw.slice(1))
      else if (t.raw === '\\$') out.push('\\$')
      else if (t.kind === 'verb') out.push(t.raw.replace(/^\\(?:verb|lstinline)\*?(?:\[[^\]]*\])?(.)([\s\S]*)\1$/, '$2'))
      else {
        const url = /\\(?:url|nolinkurl|path)\{([^{}]+)\}/.exec(t.raw)
        const macro = /^\\([A-Za-z]+)(?:\{\})?$/.exec(t.raw)?.[1]
        const abbreviations: Record<string, string> = lang === 'zh'
          ? { eg: '例如', ie: '即', etal: '等', LaTeX: 'LaTeX', TeX: 'TeX' }
          : { eg: 'e.g.', ie: 'i.e.', etal: 'et al.', LaTeX: 'LaTeX', TeX: 'TeX' }
        out.push(url?.[1] ?? (macro ? abbreviations[macro] ?? names?.get(macro) : undefined) ?? t.display ?? '')
      }
    } else {
      out.push(part)
    }
  }
  flushProse()
  return pieces.join('').trim()
}

function defaultReference(token: ProtectedToken): string | undefined {
  if (/^\\nocite\b/.test(token.raw)) return ''
  const key = /\{([^}]+)\}/.exec(token.raw)?.[1]
  return key && (token.kind === 'cite' ? '[' + key + ']' : key)
}
