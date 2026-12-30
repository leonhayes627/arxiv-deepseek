import type { ProtectedToken, Segment } from './types'
import { codeLabel, compactCode } from './latex/identifiers'
import { preserveIdentifiers } from './latex/restore'
import { bindingProblem } from './translation-bindings'
import { dataProblem, disambiguateD, explicitRelationIssue, lengthPowers, normalizeNegatedBounds, operationText, operationUnits, proseNumberDash, singleItemRate } from './translation-values'

// The reader deals with historic translations, including deliberate Chinese
// number and unit conversions. Review exact contradictions without applying
// the stricter new-completion policy, changing a segment or requesting a retry.
interface Unit {
  kind: string
  exponent: number
  factor: number
}
const units = new Map<string, Unit>()
function register(kind: string, exponent: number, names: string, factor = 1) {
  const unit = { kind, exponent, factor }
  for (const alias of names.split(' ')) units.set(alias, unit)
}

for (const [name, power] of operationUnits) register(name.endsWith('FLOPS') ? 'FLOPS' : 'FLOPs', power, name)
register('', 3, 'K k thousand 千')
register('', 4, '万')
register('', 6, 'M million 百万')
register('', 7, '千万')
register('', 8, '亿')
register('', 9, 'B billion 十亿')
register('', 10, '百亿')
register('', 11, '千亿')
register('', 12, 'T trillion 万亿')
register('%', 0, '% percent')
register('time', -9, 'ns nanoseconds nanosecond 纳秒')
register('time', -6, 'µs μs microseconds microsecond 微秒')
register('time', -3, 'ms msec milliseconds millisecond 毫秒')
register('time', 0, 's sec secs second seconds 秒 秒钟')
register('time', 0, 'min mins minutes minute 分钟', 60)
register('time', 0, 'h hr hrs hours hour 小时 个小时', 3600)
register('time', 0, 'days day 天', 86400)
register('length', -9, 'nm nanometers nanometer 纳米')
register('length', -6, 'µm μm micrometers micrometer 微米')
register('length', -3, 'mm millimeter millimeters millimetre millimetres 毫米')
register('length', -2, 'cm centimeter centimeters centimetre centimetres 厘米')
register('length', 0, 'm meter meters metre metres 米')
register('length', 3, 'km kilometer kilometers kilometre kilometres 千米 公里')
register('mass', -3, 'mg milligram milligrams 毫克')
register('mass', 0, 'g gram grams 克')
register('mass', 3, 'kg kilogram kilograms 千克 公斤')
register('force', 0, 'N Newton newton newtons 牛顿')
register('pressure', 0, 'Pa pascal pascals 帕斯卡')
register('pressure', 3, 'kPa 千帕')
register('pressure', 6, 'MPa 兆帕')
register('pixel', 0, 'px pixel pixels 像素 个像素')
register('dimension', 0, 'D dimensional dimensions dimension 维 维度 个维度')
register('freq', 0, 'Hz hertz 赫兹')
register('freq', 3, 'kHz KHz 千赫兹')
register('freq', 6, 'MHz 兆赫兹')
register('freq', 9, 'GHz 吉赫兹')
register('data', 0, 'bit bits 比特')
register('data', 0, 'byte bytes 字节', 8)
register('data', 3, 'KB kB 千字节', 8)
register('data', 6, 'MB 兆字节', 8)
register('data', 9, 'GB 吉字节', 8)
register('data', 12, 'TB 太字节', 8)
register('data', 3, 'kb Kb')
register('data', 6, 'Mb')
register('data', 9, 'Gb')
register('data', 0, 'KiB', 8 * 1024)
register('data', 0, 'MiB', 8 * 1024 ** 2)
register('data', 0, 'GiB', 8 * 1024 ** 3)

for (const [alias, unit] of [...units]) {
  if (unit.kind !== 'length') continue
  register('area', unit.exponent * 2, alias + '²')
  register('volume', unit.exponent * 3, alias + '³')
}

const aliases = [...units.keys()].sort((a, b) => b.length - a.length).join('|')
const scalar = /[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/
const measured = new RegExp('(?<![A-Za-z0-9._])(' + scalar.source +
  ')(?:[\\s~]*(' + aliases + ')(?:(?![A-Za-z])|(?<=[\\u4e00-\\u9fff]))|(?![A-Za-z0-9]))', 'g')
const chineseDigit = '零一二三四五六七八九十'

function visible(s: string, tokens: ProtectedToken[]) {
  return operationText(normalizeNegatedBounds(lengthPowers(disambiguateD(s))).replace(/⟦\s*(\d+)\s*⟧/g, (_, index) => {
    const raw = tokens[Number(index)]?.raw
    if (raw === '\\%') return '%'
    return raw && /^\\(?:,|;| |thinspace)$/.test(raw) ? ' ' : '|'
  }).replace(/[０-９．％＋－]/g, c => c.normalize('NFKC')))
    .replace(/(?<=\d)[,，\u00a0\u2009\u202f](?=\d{3}(?!\d))/g, '')
    .replace(/(\d)(?=(?:fps|frames?|tokens?|samples?)\b)/gi, '$1 ')
    .replace(proseNumberDash, ' ')
    .replace(/(?<=\d)---(?=\.?\d)/g, ' -- -')
    .replace(/---/g, ' ')
    .replace(/\b(\d+)(?:st|nd|rd|th)\b/gi, '$1')
    .replace(/(\d)-[dD]\b/g, '$1D')
    .replace(/(\d)-(?=minute\b|hour\b|day\b|second\b|millisecond\b|pixel\b|dimensional\b)/g, '$1 ')
    .replace(/(?<![某一二三四五六七八九十])([一二三四五六七八九])维(?!度)/g,
      (_, digit) => String(chineseDigit.indexOf(digit)) + '维')
    .replace(/\bbetween\s+([+-]?\d+(?:\.\d+)?)\s+and\b/gi, '$1 to')
    .replace(/(?<=\d[KkMBT%]?)\s*(?:--?|[–—~～])\s*(?=\d)/g, '至')
    .replace(/[−﹣]/g, '-').replace(/([+-])\s+(?=\d)/g, '$1')
    .replace(/百分之\s*(\d+(?:\.\d+)?)/g, '$1%')
    .replace(/负\s*(?=\d)/g, '-')
    .replace(/(?<![零一二三四五六七八九十百千万亿两\d])([一二三四五六七八九两])(?=(?:[十百千]?亿|万亿|[百千]?万))/g,
      (_, digit) => String(digit === '两' ? 2 : chineseDigit.indexOf(digit)))
}

// Base-ten coefficient and exponent, with no floating-point rounding.
// 5.5B and 55 亿 become 55e8. 1500 ms and 1.5 秒 become 15e-1.
function magnitude(raw: string, unit?: Unit) {
  if (raw.length > 96) return
  const [n, e] = raw.split(/[eE]/)
  const [integer, fraction = ''] = n.replace(/^[+-]/, '').split('.')
  const power = Number(e ?? 0) - fraction.length + (unit?.exponent ?? 0)
  if (!Number.isSafeInteger(power) || Math.abs(power) > 9999) return
  const digits = String(BigInt(integer + fraction) * BigInt(unit?.factor ?? 1))
  if (digits === '0') return '0'
  const significant = digits.replace(/0+$/, '')
  return (raw.startsWith('-') ? '-' : '') + significant + 'e' + (power + digits.length - significant.length)
}

function measures(text: string) {
  return [...text.matchAll(measured)].flatMap(m => {
    const raw = m[1], unit = units.get(m[2]), kind = unit?.kind ?? ''
    const amount = magnitude(raw, unit)
    if (!amount) return []
    const name = raw + (m[2] ?? '')
    return [{ raw, name, kind, unit, amount, key: kind + ':' + amount, index: m.index, end: m.index + m[0].length }]
  })
}
type Measure = ReturnType<typeof measures>[number]

// Compare unambiguous rates per hour using exact integer arithmetic.
function itemRate(text: string, values: Measure[], item: 'frame' | 'token' | 'sample') {
  const rate = singleItemRate(text, item)
  if (!rate) return
  const time = units.get(rate.time)
  const matches = values.filter(m => !m.unit && m.raw.toLowerCase() === rate.value)
  if (time?.kind !== 'time' || 3600 % time.factor || matches.length !== 1) return
  const amount = magnitude(rate.value, { kind: item, exponent: -time.exponent, factor: 3600 / time.factor })
  if (amount) return { measure: matches[0], amount }
}

function difference<T extends { key: string }>(a: T[], b: T[], by = (x: T) => x.key) {
  const counts = new Map<string, number>()
  for (const item of b) counts.set(by(item), (counts.get(by(item)) ?? 0) + 1)
  return a.filter(item => {
    const remaining = counts.get(by(item)) ?? 0
    if (!remaining) return true
    counts.set(by(item), remaining - 1)
    return false
  })
}

function mathComparison(row: Segment) {
  const operators = /(⟦(\d+)⟧)\s*(<=?|>=?|≥|≤|小于|大于|高于|低于)\s*⟦(\d+)⟧/g
  const pairs = (s: string) => [...s.matchAll(operators)].flatMap(([, , left, op, right]) => {
    const a = row.tokens[Number(left)], b = row.tokens[Number(right)]
    if (a?.kind !== 'math' || b?.kind !== 'math' || a.raw === b.raw) return []
    return [/^[>≥高大]/.test(op) ? right + ':' + left : left + ':' + right]
  })
  const source = pairs(row.payload)
  if (!source.length) return
  const target = pairs(row.zhPayload!)
  if (source.some(k => !target.includes(k) && target.includes(k.split(':').reverse().join(':')))) {
    return '请核对两个公式的大小关系，译文中的比较方向可能相反。'
  }
}

// Only a missing AND a newly introduced identifier constitute evidence.
// Punctuation variants such as GPT4V/GPT-4V are common in older papers.
const product = /\b([A-Za-z]{2,30})([-_~ ]?)([vV]?\d+(?:\.\d+)*[A-Za-z]*)(?:-([A-Z0-9][A-Za-z0-9]+))?(?![A-Za-z0-9])/g
const family = /^(?:GPT|Claude|Sonnet|Opus|Qwen|Llama|Gemini|Gemma|Mistral|Vicuna|Phi|Grok|Whisper|Falcon)$/i
function products(text: string) {
  return [...text.matchAll(product)].flatMap(m => {
    const known = family.test(m[1]) || /[A-Z].*[A-Z]/.test(m[1])
    if (!known && !/^[A-Z][a-z]{2,}$/.test(m[1])) return []
    if (/^\s*(?:%|percent|个?百分点)/.test(text.slice(m.index + m[0].length))) return []
    const name = m[1].toLowerCase()
    const version = (m[3] + (m[4] ?? '')).toLowerCase()
    return [{ key: name + version, name, version, label: m[0], known }]
  })
}

function comparison(source: string, target: string, a: Measure[], b: Measure[]) {
  for (const n of a) {
    const before = source.slice(Math.max(0, n.index - 24), n.index).trimEnd()
    const upper = /(?:\b(?:at most|(?:no|not) (?:more|greater) than|(?<!no |not )(?:less|fewer) than)|<=?|≤)$/i.test(before)
    const lower = /(?:\b(?:at least|(?:no|not) (?:less|fewer) than|(?<!no |not )(?:more|greater) than)|>=?|≥)$/i.test(before)
    if (!upper && !lower) continue
    const match = b.filter(m => m.key === n.key)
    if (match.length !== 1 || a.filter(m => m.key === n.key).length !== 1) continue
    const m = match[0]
    const left = target.slice(Math.max(0, m.index - 18), m.index).trimEnd()
      .replace(/每(?:微秒|毫秒|秒钟?|分钟|小时)$/, '')
      .replace(/(?:使用|包含|拥有|需要|采集|选择|采样|有)了?$/, '')
      .replace(/不(?:得|应当|应|能|可以|可|允许)(?=(?:超过|[高低大小多少]于)$)/, '不')
    const right = target.slice(m.end).trimStart()
    const direction = source.slice(n.end).trimStart().match(/^(above|below)\b/i)?.[0].toLowerCase()
    if (direction) {
      const offset = left.match(/(?:不得|不能|不)(高于|低于)[\u4e00-\u9fff]{0,9}$/)?.[1]
      if (upper && ((direction === 'below' && offset === '高于') || (direction === 'above' && offset === '低于'))) {
        return '请核对 ' + n.name + ' 对应的上下方向，原文为' + (direction === 'below' ? '低于（below）' : '高于（above）') + '。'
      }
      continue
    }
    const max = /(?:最多|至多|不超过|不大于|不高于|不多于|(?<!不)(?:小于|少于|低于)|<=?|≤)$/.test(left)
    const min = /(?:至少|不少于|不小于|不低于|(?<!不)(?:超过|大于|多于|高于)|>=?|≥)$/.test(left)
    const suffix = !max && !min && !/(?:不|未|没有)[\u4e00-\u9fff]{0,5}$/.test(left)
    if ((upper && !lower && (min || (suffix && /^[个项条次张台组]?(?:及|或)?以上/.test(right)))) ||
        (lower && !upper && (max || (suffix && /^[个项条次张台组]?(?:及|或)?(?:以下|以内)/.test(right))))) {
      return '请核对 ' + n.name + ' 的上限与下限，译文的比较方向可能相反。'
    }
  }
}

function sharedSuffix(text: string, items: Measure[], bare: Measure, explicit: Measure) {
  if (bare.unit || !explicit.unit) return false
  const next = items[items.indexOf(bare) + 1]
  if (!next?.unit || magnitude(bare.raw, next.unit) !== explicit.amount) return false
  // A translated pair can repeat just the multiplier before the slash:
  // "15.3/19.6 GFLOPs" and "153亿/196亿 FLOPs" denote the same counts.
  if (next.kind !== explicit.kind && !(next.kind === 'FLOPs' && explicit.kind === '')) return false
  return /^(?:to|and|or|至|到|和|与|、|，|,|\/)$/.test(text.slice(bare.end, next.index).trim())
}

function rangeIssue(source: string, target: string, a: Measure[], b: Measure[]) {
  const ranges = (text: string, values: Measure[]) => values.slice(1).flatMap((r, i) => {
    const l = values[i]
    if (l.raw === r.raw || l.key === r.key ||
        !/^(?:to|(?:增加|增长|提高|提升|降低|减少|上升|下降|延长|缩短|升|降)?[至到])$/.test(text.slice(l.end, r.index).trim())) return []
    return [{ key: l.raw + ':' + r.raw, reversed: r.raw + ':' + l.raw,
      label: l.name + ' 至 ' + r.name, plain: !l.unit && !r.unit, values: [l.amount, r.amount] }]
  })
  const from = ranges(source, a)
  if (!from.length) return
  const to = ranges(target, b)
  const extra = difference(to, from)
  for (const range of difference(from, to)) {
    if (extra.some(m => m.key === range.reversed)) {
      return '请核对区间端点，原文为 ' + range.label + '，译文顺序相反。'
    }
  }
  if (from.length === 1 && to.length === 1 && from[0].plain && to[0].plain &&
      from[0].values.every(n => !b.some(m => m.amount === n))) {
    return '请核对区间端点，原文为 ' + from[0].label + '，译文为 ' + to[0].label + '。'
  }
}

function numericIssue(source: string, target: string, a: Measure[], b: Measure[]) {
  let missing = difference(a, b), added = difference(b, a)
  if (!missing.length) return
  const year = missing.find(n => /^(?:19|20)\d\d$/.test(n.raw) && !n.unit)
  const newYear = added.find(n => /^\d{4,5}$/.test(n.raw) && /^\s*年/.test(target.slice(n.end)))
  if (year && newYear && a.filter(n => /^(?:19|20)\d\d$/.test(n.raw)).length === 1) {
    return '请核对年份，原文为 ' + year.raw + '，译文为 ' + newYear.raw + '。'
  }
  if (a.filter(n => n.kind === '%').length >= 2 && !target.includes('百分之')) {
    // A number may occur both as a percentage and as a plain score, or be
    // printed twice with different precision. Compare multiplicity too.
    const lost = new Set(difference(a, b, m => m.amount).map(m => m.amount))
    const percent = difference(a, b, n => n.name).find(n => n.kind === '%' && n.name.length <= 36 && lost.has(n.amount) &&
      (!b.some(m => m.key === n.key) || !/(?:均为|各为|都为|相同)/.test(target)))
    if (percent) return '译文中 ' + percent.name + ' 的出现次数减少，请核对这一组百分数。'
    if (!/[%]|百分/.test(target)) return '译文中未找到原文的百分号，请核对这一组百分数。'
  }
  for (const n of missing) {
    if (!n.unit || n.name.length > 36) continue
    const replacements = added.filter(m => m.unit && m.raw === n.raw && (m.kind !== n.kind || m.amount !== n.amount))
    if (replacements.length === 1) return '请核对单位或数量级，原文为 ' + n.name + '，译文为 ' + replacements[0].name + '。'
  }
  // Resolve expanded list suffixes, e.g. "93, 73 and 91 percent" versus
  // "93%、73% 和 91%", before comparing the other numbers in the sentence.
  if (a.some(n => n.kind === '%') && b.some(n => n.kind === '%')) {
    const byValue = (n: Measure) => n.kind === '%' ? ':' + n.amount : n.key
    missing = difference(a, b, byValue)
    added = difference(b, a, byValue)
  }
  // If there are several possible correspondences, do not guess which
  // figure belongs to which sentence, table column or scientific unit.
  if (missing.length !== 1 || added.length > 1) return
  const [x] = missing, [y] = added
  if (x.name.length > 36 || y?.name.length > 36) return
  if (!x.kind && /\d\s*月/.test(target) && /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/.test(source)) return
  // A localized ordinal, stage name or dimensionality may have replaced
  // one digit while an unrelated written-out number became an Arabic digit.
  if (!y && !x.kind && /^\d+$/.test(x.raw) && Number(x.raw) <= 10 &&
      (target.includes(chineseDigit[Number(x.raw)]) || (x.raw === '2' && target.includes('两')))) return
  if (!y) {
    if (!b.some(n => n.key === x.key) && (x.kind || /[.\d]\d{2}/.test(x.raw)) &&
        !/[零一二三四五六七八九十两][十百千万亿点]/.test(target)) return '译文中未找到原文的 ' + x.name + '，请核对数值。'
    return
  }
  if (x.kind !== y.kind && (!x.unit || !y.unit)) return
  if (sharedSuffix(source, a, x, y) || sharedSuffix(target, b, y, x)) return
  const label = x.kind !== y.kind || (x.raw === y.raw && x.name !== y.name) ? '单位或数量级' : '数值'
  return '请核对' + label + '，原文为 ' + x.name + '，译文为 ' + y.name + '。'
}

// Advisory only. A historical paraphrase should never prevent saving
// a correction that retains the old numbers and units.
function readerAdvice(source: string, target: string, a: Measure[], b: Measure[], frame?: Measure) {
  if (!a.length || !b.length) return
  if (frame && frame.amount !== '0' && !b[0].unit && a.length === 1 && b.length === 1 && frame.raw === b[0].raw &&
      !/\b(?:videos?|cameras?|images?|sensors?|clips?|refresh|frame[- ]rate|sampling|footage|animations?)\b/i.test(source) &&
      !/(?:视频|相机|图像|图片|画面|拍摄|采样|刷新|帧速|帧率|播放|传感|录像|动画)/.test(target)) {
    const before = target.slice(0, b[0].index).trimEnd(), after = target.slice(b[0].end).trimStart()
    if (/(?:速度|速率)(?:为|是)$/.test(before) && /^帧[。.!！]?$/.test(after) && !/(?:秒|分钟|小时|每|Hz|fps)/i.test(before)) {
      return '原文给出了帧率，译文只写了帧数，请核对时间单位。'
    }
    if (/每(?:秒|分钟|小时)(?:处理|输出|生成)?$/.test(before) && /^个?样本[。.!！]?$/.test(after) &&
        !/(?:帧|FPS)/i.test(target) && !/\bsampl/i.test(source)) {
      return '原文按帧计，译文按样本计，请确认每个样本是否对应一帧。'
    }
  }
  if (!/\b(?:above|below|at most|at least)\b/i.test(source) ||
      /\b(?:if|when|unless|whether|until|only|whose|which|where|provided|false|wrong|incorrect|untrue|neither|nothing|none|no)\b/i.test(source)) return
  const negated = /\b(?:not|never|cannot)\b|n['’]t\b/i.test(source)
  for (const n of a) {
    const prefix = source.slice(Math.max(0, n.index - 80), n.index).trimEnd()
    const bound = prefix.match(/\b(at least|at most)$/i)?.[1].toLowerCase()
    const direct = prefix.match(/\b(?:is|was|were|are)\s+(above|below)$/i)?.[1].toLowerCase()
    const excluded = prefix.match(/\b(?:not|never)\s+(?:use|process)\s+(?:samples?|items?|observations?)\s+(above|below)$/i)?.[1].toLowerCase()
    if (!bound && !direct && !excluded) continue
    if (!excluded && negated) continue
    const matches = b.filter(m => m.key === n.key)
    if (matches.length !== 1 || a.filter(m => m.key === n.key).length !== 1) continue
    const left = target.slice(Math.max(0, matches[0].index - 30), matches[0].index).trimEnd()
      .replace(/每(?:微秒|毫秒|秒钟?|分钟|小时)$/, '')
    const op = left.match(/(至多为|最多为|至少为|最少为|(?<!不)(?:高于|低于|大于|小于|超过))$/)?.[1]
    if (!op || (bound && !op.endsWith('为'))) continue
    const context = left.slice(0, -op.length)
    if (excluded ? !/(?:从不|不|没有|未曾?)(?:使用|采用|处理)$/.test(context)
      : /(?:若|如果|仅|只|不|未|非|没|排除|剔除|保留)/.test(context)) continue
    const upper = bound === 'at most' || (direct ?? excluded) === 'below'
    if (upper !== /^(?:至多为|最多为|低于|小于)$/.test(op)) return '请核对 ' + n.name + ' 的比较方向，原文与译文表述不同。'
  }
}

/** A previous translator may have localized a function name or its arguments.
 * Compare the same complete monospace field only, never rewrite a saved draft. */
export function changedCodeCall(row: Segment): boolean {
  const target = row.zhPayload
  if (row.status !== 'done' || row.reviewed || !target || !row.payload.includes('(')) return false
  let changed = false
  compactCode(row.payload, row.tokens, (original, name) => {
    if (changed || !name.endsWith(')')) return original
    const first = original.match(/^⟦\d+⟧/)![0], last = original.match(/⟦\d+⟧$/)![0]
    const start = target.indexOf(first), end = target.indexOf(last)
    if (start >= 0 && end > start && target.lastIndexOf(first) === start && target.lastIndexOf(last) === end) {
      const contents = target.slice(start, end + last.length)
      changed = contents.replace(/[ \t]/g, '') !== original.replace(/[ \t]/g, '')
    }
    return original
  })
  return changed
}

// A model can translate the title, author note or entire prompt before
// answering a very short request. Use the payload, not expanded TeX (a
// single restored equation or bibliography entry may be arbitrarily long).
export function excessProse(source: string, target: string) {
  // A short acknowledgement can pass every length and marker check.
  // Leave genuine first-person translation examples in research papers.
  if (target.includes('翻译')) {
    const plain = target.replace(/⟦\d+⟧/g, '').trim().replace(/^["“]\s*/, '')
    if (/^(?:(?:好的|收到|明白了)[，,。！\s]*)?我(?:会|将|可以)(?:严格)?(?:按(?:照)?(?:您|你)?的?(?:要求|指示|规则)|为[您你])[^。！？\n]{0,36}翻译/.test(plain) &&
        !/(?:\b(?:I|we|please)\b.{0,100}\btranslat\w*|(?:我|请).{0,52}翻译)/i.test(source)) {
      return '译文中出现了翻译请求的确认语，请直接输出当前片段的中文译文。'
    }
  }
  if (target.length < 96 || target.length < source.length * 2) return
  const words = (s: string) => s.replace(/⟦\d+⟧|\s/g, '')
  const body = words(target)
  if (body.length > Math.max(88, words(source).length * 3) &&
      (body.match(/[\u4e00-\u9fff]/g) ?? []).length >= 24 && /[。！？]/.test(body)) {
    return '译文远长于原文，可能混入标题、致谢或其他段落，请只翻译当前片段。'
  }
}

// A brace-delimited set of allowed answers often differs only by degree
// ("low", "very low"). Detect identical choices, not shared substrings.
export function repeatedChoice(row: Segment, target: string) {
  if (row.kind !== 'cell' || row.payload.length > 900 || target.length > 1800 ||
      row.tokens.at(-1)?.raw !== '\\}' || !row.payload.endsWith('⟦' + (row.tokens.length - 1) + '⟧') ||
      row.tokens.some(t => t.raw !== '\\{' && t.raw !== '\\}')) return
  const entries = (value: string) => value.replace(/⟦\d+⟧/g, '').split(/[,，、]/).map(s => s.trim().toLowerCase())
  const source = entries(row.payload), zh = entries(target)
  if (source.length >= 3 && source.length === zh.length && source.every(x => /[a-z]{2}/.test(x)) &&
      new Set(source).size === source.length && zh.every(x => x) &&
      zh.some((x, i) => /[\u4e00-\u9fff]/.test(x) && zh.indexOf(x) !== i)) {
    return '多个不同选项被译成了同一项，请按原顺序区分程度、方向或范围。'
  }
}

/** Extra reading hints never veto a user's correction. */
export function conservativeReview(row: Segment): string | undefined {
  if (!row.reviewed && row.zhPayload && row.tokens.some(t => t.raw === '\\texttt{') &&
      preserveIdentifiers(row.payload, row.zhPayload, row.tokens, { cached: true }) !==
      preserveIdentifiers(row.payload, row.zhPayload, row.tokens)) {
    return '代码标识符的内容或范围可能有误，已保留译文。请核对代码和附近的文字。'
  }
  if (changedCodeCall(row)) return row.kind === 'cell' && codeLabel(row.origLatex ?? '', true)
    ? '函数名或调用参数已被改写，可在校对时原样复制带编号标记的原代码。'
    : '原文中的函数名或调用参数在译文中发生变化，请对照原始代码核对。'
  if (row.status === 'done' && row.zhPayload && !row.reviewed) {
    const suspect = excessProse(row.payload, row.zhPayload) ?? repeatedChoice(row, row.zhPayload)
    if (suspect) return suspect
  }
  return reviewIssue(row, 'read')
}

function reviewIssue(row: Segment, mode: 'read' | 'edit'): string | undefined {
  if (row.status !== 'done' || !row.zhPayload?.trim() || !row.payload) return
  const mathIssue = bindingProblem(row.payload, row.zhPayload, row.tokens) ?? mathComparison(row)
  if (mathIssue) return mathIssue
  const source = visible(row.payload, row.tokens), target = visible(row.zhPayload, row.tokens)
  if (source === target) return
  if (/\d%\s*%/.test(target) && !/\d%\s*%/.test(source)) return '请核对百分号，译文可能重复标注了百分比。'
  const original = products(source), translated = products(target)
  const missing = difference(original, translated), extra = difference(translated, original)
  for (const model of missing.filter(m => m.known)) {
    const candidates = extra.filter(m => model.name === m.name || model.version === m.version)
    if (candidates.length === 1) return '请核对型号，原文为 ' + model.label + '，译文为 ' + candidates[0].label + '。'
  }
  const a = measures(source), b = measures(target)
  let unmatchedFrame: Measure | undefined
  for (const item of ['frame', 'token', 'sample'] as const) {
    const from = itemRate(source, a, item)
    if (!from) continue
    const to = itemRate(target, b, item)
    if (!to) {
      if (item === 'frame') unmatchedFrame = from.measure
      continue
    }
    if (from.amount !== to.amount) {
      if (item === 'frame') return '请核对帧率，译文和原文在相同时间内对应的帧数不同。'
      return '请核对速率，译文和原文在相同时间内对应的' + (item === 'token' ? '词元' : '样本') + '数不同。'
    }
    from.measure.key = to.measure.key = item + ':' + from.amount
  }
  const issue = comparison(source, target, a, b) ?? rangeIssue(source, target, a, b) ?? numericIssue(source, target, a, b)
  if (issue) return issue
  // A different unit can make a nominal swap legitimate: 1 m and 100 cm
  // are interchangeable. Require uniform units before comparing labels.
  if (a.length === b.length && new Set([...a, ...b].map(m => m.unit)).size <= 1 &&
      !difference(a, b, m => m.raw + ':' + m.key).length) {
    const relation = explicitRelationIssue(source, target)
    if (relation) return relation
  }
  if (mode === 'read') return readerAdvice(source, target, a, b, unmatchedFrame)
}

// A correction may retain a historic conversion (e.g. 5.5B → 55 亿).
// Compare ordered data, not just a sorted bag of numbers: swapping two
// endpoints, percentages, formula IDs or signs is a substantive edit.
const protectedData = /⟦\d+⟧|[A-Za-z0-9]+(?:[-._][A-Za-z0-9]+)*|百分点|百分之|[零〇一二三四五六七八九十百千万亿兆两壹贰叁肆伍陆柒捌玖拾佰仟]+|上限|下限|最高|最低|最大|最小|(?:不(?:得|应当|应|能|可|会)?|未曾?|没有)?(?:最[多少]|至少|至多|[高低大小多少等]于|超过|高出|低于)|不足|以上|以下|以内|上方|下方|正负|[正负](?=\s*[\d⟦零一二三四五六七八九十两])|倍|[+\-−﹣±×÷=≠≤≥<>~～–—％%]/gu

function reviewSignature(s: string, tokens: ProtectedToken[]) {
  const markers = [...s.matchAll(/⟦(0|[1-9]\d*)⟧/g)].map(m => Number(m[1]))
  if (markers.length !== tokens.length || markers.sort((a, b) => a - b).some((id, i) => id !== i) ||
      /[⟦⟧]/.test(s.replace(/⟦(?:0|[1-9]\d*)⟧/g, ''))) return
  const text = s.replace(/[０-９．＋－％]/g, c => c.normalize('NFKC'))
  const parts = [...text.matchAll(protectedData)]
    .map(m => m[0].trim()).filter(v => !/^[a-z]+$/.test(v))
  const normalized = visible(text, tokens)
  const values = measures(normalized).map((v, i, all) => {
    const gap = i && normalized.slice(all[i - 1].end, v.index).trim()
    const range = gap && /^(?:至|到|to)$/i.test(gap)
    return [v.raw, v.name, v.key, !!range]
  })
  return JSON.stringify([parts, values, products(normalized).map(p => p.key)])
}

/** Narrow exception for manually correcting prose around unchanged data.
 * This is not approval to save: callers still validate plain text, TeX
 * structure and identifiers, and must not apply this to new model output. */
export function unchangedReviewData(row: Segment, proposed: string): boolean {
  const previous = row.zhPayload
  if (!previous?.trim() || !proposed.trim() || !row.payload || (row.status !== 'done' && row.status !== 'fallback')) return false
  const original = { ...row, status: 'done' as const }
  if (reviewIssue(original, 'edit') || reviewIssue({ ...original, zhPayload: proposed }, 'edit')) return false
  const before = reviewSignature(previous, row.tokens)
  if (!before || before !== reviewSignature(proposed, row.tokens)) return false
  return !dataProblem(previous, proposed, row.tokens) &&
    dataProblem(row.payload, previous, row.tokens) === dataProblem(row.payload, proposed, row.tokens)
}

const regionCommand = /^\\(captionof|subcaption|caption|tablecaption|tablecomments|title|icmltitle|icmltitlerunning|chapter|part|section|subsection|subsubsection|paragraph|subparagraph|footnote)(?![a-zA-Z@])/

/** The scanner can return either the contents of a command or the command
 * itself. Only a complete, enclosing command owns the full span. In particular
 * a final '}' after a comment may close an inner font command instead. */
export function translationEnvelopeProblem(row: Segment, value: string): string | null {
  const first = row.tokens[0], last = row.tokens.at(-1)
  if (first?.kind !== 'cmd' || !first.raw.endsWith('{') || last?.raw !== '}') return null
  const command = first.raw.match(regionCommand)?.[1]
  if (!command) return null
  const open = '⟦0⟧', close = '⟦' + (row.tokens.length - 1) + '⟧'
  const source = row.payload.trim()
  if (!source.startsWith(open) || !source.endsWith(close)) return null
  let depth = 1
  for (const t of row.tokens.slice(1, -1)) {
    if (t.kind !== 'cmd') continue
    for (const brace of t.raw.replace(/\\[\\{}%]|%[^\r\n]*/g, '').match(/[{}]/g) ?? []) {
      depth += brace === '{' ? 1 : -1
      if (depth < 1) return null
    }
  }
  if (depth !== 1) return null
  const text = value.trim().replace(/⟦[ \t]*(\d+)[ \t]*⟧/g, '⟦$1⟧')
  const label = /caption|tablecomments/.test(command) ? '图表标题' : command === 'footnote' ? '脚注' : '标题'
  if (!text.startsWith(open) || !text.endsWith(close)) {
    return '请将' + label + '的全部内容放在首尾标记 ' + open + ' 和 ' + close + ' 之间。'
  }
  const hasText = (s: string) => /[\p{L}\p{N}]/u.test(s.replace(/⟦\d+⟧/g, ''))
  return hasText(source) && !hasText(text) ? label + '内容不能为空。' : null
}
