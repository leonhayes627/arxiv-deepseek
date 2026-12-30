import type { ProtectedToken } from './types'
import { permutedValues } from './translation-bindings'

// Treat an explicit power and its written-out unit as the same notation.
// Keep the exponent attached to its own measurement, not just in the bag
// of digits: 2 m² and 3 m³ must not become 2 m³ and 3 m².
export function lengthPowers(text: string) {
  if (!/平方|立方|\bsquare\b|\bcubic\b|\^/i.test(text)) return text
  return text.replace(/\b(square|cubic)\s+((?:nano|micro|milli|centi|kilo)?met(?:er|re)s?|[nμµmck]?m)\b/gi,
    (_, p, unit) => unit + (/^square$/i.test(p) ? '²' : '³'))
    .replace(/(平方|立方)\s*([千厘毫微纳]米|公里|米)/g, (_, p, unit) => unit + (p === '平方' ? '²' : '³'))
    .replace(/(\d\s*(?:[nμµmck]?m|[千厘毫微纳]?米|公里))\^(?:\{([23])\}|([23])(?!\d))/g,
      (_, prefix, braced, plain) => prefix + ((braced || plain) === '2' ? '²' : '³'))
}

// In TeX prose "layers---8" reads "layers—8". Keep the dash outside
// any numeric placeholder. Do not consume "-5---2" (a negative endpoint)
// or the explicit sign following a dash, as in "loss--- -8".
export const proseNumberDash = /(?<=[A-Za-z\u4e00-\u9fff]{2}[ \t]?)---?(?=[ \t~]*\.?\d)/g

// Equality is textual after a small set of unambiguous presentation changes.
// Never round, convert units or coerce measured values to floating point.
function decimalText(text: string) {
  return lengthPowers(text).replace(proseNumberDash, ' ').replace(/[０-９＋－]/g, ch => ch.normalize('NFKC'))
    // Compound modifiers such as "12-to-1-month" use two joining
    // hyphens. Leave signed values, names and double hyphens alone.
    .replace(/(?<![\w.+-])(\d+(?:\.\d+)?)-to-(?=\d+(?:\.\d+)?-(?:day|week|month|year|hour|minute|second|fold|bit|pixel)\b)/gi, '$1 to ')
    .replace(/(?<=[A-Za-z0-9米里⟧)])[⁻⁺]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+/g, power => '^' + power.normalize('NFKC'))
    .replace(/[−﹣]/g, '-').replace(/．(?=\d)/g, '.')
    .replace(/(?<![\d.])\d{1,3}(?:[,\u00a0\u2009\u202f]\d{3})+(?!\d|,\d)/g,
      group => group.replace(/[,\u00a0\u2009\u202f]/g, ''))
    .replace(/(?<![A-Za-z0-9.])\.(?=\d)/g, '0.')
    .replace(/百分之\s*([+-]?\d+(?:\.\d+)?)/g, '$1%')
    .replace(/\+\/-|plus or minus|正负/gi, '±')
    .replace(/(?:\b(?:negative|minus)\s+|负\s*)(?=\d)/gi, '-')
    .replace(/(?:\b(?:positive|plus)\s+|(?<![纠校修更矫改确调])正\s*)(?=\d)/gi, '+')
    .replace(/([+-])\s+(?=\d)/g, '$1')
}

// Keep a day and its month together. "17 December" can be rendered as
// "12月17日" without accepting an unrelated extra 12 or a swapped date.
const months = 'January February March April May June July August September October November December'.split(' ')
const chineseMonths = '一 二 三 四 五 六 七 八 九 十 十一 十二'.split(' ')
const monthIndex = new Map<string, number>([['Sept', 9]])
for (const [i, name] of months.entries()) {
  monthIndex.set(name, i + 1)
  monthIndex.set(name.slice(0, 3), i + 1)
}
const monthName = '(' + Array.from(monthIndex.keys()).join('|') + ')'
const englishDate = new RegExp(
  '\\b(?:(\\d{1,2})(?:st|nd|rd|th)?[~\\s]+' + monthName + '|' + monthName + '\\.?[~\\s]+(\\d{1,2})(?:st|nd|rd|th)?)\\b', 'g',
)
const englishMonthYear = new RegExp('\\b' + monthName + '\\.?[~\\s]+(\\d{4})\\b', 'g')
const rangeDay = '(\\d{1,2})(?:st|nd|rd|th)?'
const daysJoined = rangeDay + '[~\\s]*(?:to|through|--?|[–—])[~\\s]*' + rangeDay
const englishDayRange = new RegExp('\\b(?:' + daysJoined + '[~\\s]+' + monthName + '|' +
  monthName + '\\.?[~\\s]+' + daysJoined + ')\\b', 'g')
const numeric = /[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/
const numberPattern = new RegExp(numeric.source, 'g')

function withoutRanges(s: string) {
  return s.replace(/(\d)\s*(?:--?|[–—~～至到])\s*(?=\d)/g, '$1 ')
}

/** A multiset including signs, decimal points, exponents and duplicate counts.
 * Marker IDs are structural, never part of the paper's data. */
function numbers(s: string, tokens: ProtectedToken[]) {
  const dates: string[] = []
  const date = (month: number, day: string) => {
    dates.push(month + '/' + Number(day))
    return ' '
  }
  const monthYear = (month: number, year: string) => {
    dates.push(year + '-' + month)
    return ' '
  }
  const dayRange = (month: number, first: string, last: string) => {
    dates.push(month + '/' + Number(first) + '-' + Number(last))
    return ' '
  }
  // In "top-$k$ 20" the hyphen belongs to a method name. Removing
  // the math token outright would manufacture the negative number -20.
  const prose = s.replace(/\btop-(?=⟦\s*(\d+)\s*⟧)/gi, (raw, i) => {
    const token = tokens[Number(i)]
    return token?.kind === 'math' && /^(?:\$\s*[kp]\s*\$|\\\(\s*[kp]\s*\\\))$/i.test(token.raw)
      ? raw.slice(0, -1) : raw
  })
  // Normalize only an ASCII hyphen before an integer label, before a
  // mathematical minus or spaces get normalized by decimalText.
  const labels = prose.replace(/(?<![\w.-])(stage|phase|step)-(?=\d+\b(?!\.\d))/gi, '$1 ')
  const text = decimalText(labels.replace(/⟦\s*\d+\s*⟧/g, ' '))
    .replace(englishDayRange, (_, first, last, month, usMonth, a, b) =>
      dayRange(monthIndex.get(month ?? usMonth)!, first ?? a, last ?? b))
    .replace(/(?<![\d一二三四五六七八九十])(\d{1,2}|十[一二]?|[一二三四五六七八九])\s*月\s*(\d{1,2})\s*[日号]?\s*(?:至|到|--?|[–—])\s*(?:\1\s*月\s*)?(\d{1,2})\s*[日号]/g,
      (_, month, first, last) => dayRange(Number(month) || chineseMonths.indexOf(month) + 1, first, last))
    .replace(englishDate, (_, day, month, usMonth, usDay) =>
      date(monthIndex.get(month ?? usMonth)!, day ?? usDay))
    .replace(englishMonthYear, (_, month, year) => monthYear(monthIndex.get(month)!, year))
    .replace(/(?<![\d一二三四五六七八九十])(\d{1,2}|十[一二]?|[一二三四五六七八九])\s*月\s*(\d{1,2})\s*[日号]/g,
      (_, month, day) => date(Number(month) || chineseMonths.indexOf(month) + 1, day))
    .replace(/(\d{4})\s*年\s*(\d{1,2}|十[一二]?|[一二三四五六七八九])\s*月/g,
      (_, year, month) => monthYear(Number(month) || chineseMonths.indexOf(month) + 1, year))
  return dates.sort().join('|') + ':' + (withoutRanges(text).match(numberPattern) ?? []).map(n => n.toLowerCase()).sort().join('|')
}

// Keep the operation distinct from its scale and the time denominator.
// Named magnitudes here never change digits or the user's saved wording.
// Uppercase FLOPS also occurs as a rate abbreviation. Preserve the case
// rather than inferring a missing "/s" from the surrounding prose.
const computePrefixes = new Map<string, string>()
export const operationUnits: Array<[string, number]> = []
for (const [exp, names] of [
  [0, ''], [3, 'k K thousand 千'], [4, '万'], [6, 'M million 百万'], [7, '千万'],
  [8, '亿'], [9, 'G B billion 十亿'], [12, 'T trillion 万亿'], [15, 'P quadrillion'], [18, 'E quintillion'],
] as const) {
  const [prefix, ...aliases] = names.split(' ')
  for (const alias of [prefix, ...aliases]) computePrefixes.set(alias, prefix)
  operationUnits.push([prefix + 'FLOPs', exp], [prefix + 'FLOPS', exp])
}

const computeScale = [...computePrefixes.keys()].filter(Boolean).sort((a, b) => b.length - a.length).join('|')
const computation = new RegExp('(?<=[0-9⟧])[ ~\\t]*(?:(' + computeScale +
  ')[ ~\\t]*)?(?:次[ ~\\t]*)?(FLOPS|FLOPs?|floating[- ]point operations?|浮点运算|浮点操作)(?![a-zA-Z0-9_])', 'g')

export function operationText(text: string) {
  if (!/FLOP|floating[- ]point|浮点/.test(text)) return text
  return text.replace(computation, (_, scale, noun) =>
    ' ' + computePrefixes.get(scale ?? '') + (noun === 'FLOPS' ? 'FLOPS' : 'FLOPs'))
}

// English and Chinese spellings of the *same* unit share one code.
// Distinguish e.g. MB from Mb, seconds from milliseconds and 万 from 亿.
const unitGroups = [
  ...operationUnits.map(([name]) => name),
  'ms msec millisecond milliseconds 毫秒', 'μs µs us microsecond microseconds 微秒', 'ns nanosecond nanoseconds 纳秒',
  's sec secs second seconds 秒 秒钟', 'min mins minute minutes 分钟', 'h hr hrs hour hours 小时', 'day days 天',
  'mm millimeter millimeters millimetre millimetres 毫米', 'cm centimeter centimeters centimetre centimetres 厘米 公分',
  'm meter meters metre metres 米', 'km kilometer kilometers kilometre kilometres 千米 公里',
  'μm µm micrometer micrometers 微米', 'nm nanometer nanometers 纳米',
  'kg kilogram kilograms 千克 公斤', 'mg milligram milligrams 毫克', 'g gram grams 克',
  'μg µg ug microgram micrograms 微克', 'ng nanogram nanograms 纳克',
  'Hz hertz 赫兹', 'kHz KHz 千赫兹 千赫', 'MHz 兆赫兹 兆赫', 'GHz 吉赫兹 吉赫 千兆赫兹 千兆赫',
  'THz 太赫兹 太赫', 'PHz 拍赫兹', 'fps FPS 帧/秒', 'px pixel pixels 像素',
  'KB kB 千字节', 'MB 兆字节', 'GB 吉字节', 'TB 太字节', 'KiB', 'MiB', 'GiB', 'TiB',
  'kb kbit kbits 千比特', 'Mb Mbit Mbits 兆比特', 'Gb Gbit Gbits 吉比特',
  'Mbps', 'Gbps', 'kbps Kbps', 'Tbps', 'bit bits 比特', 'byte bytes 字节',
  'K k thousand 千', 'M million 百万', 'B billion 十亿', 'T trillion 万亿', '万', '亿',
  'D dimension dimensions dimensional 维 维度', 'W watt watts 瓦', 'kW 千瓦', 'mW 毫瓦', 'J joule joules 焦耳',
  'N newton newtons 牛顿', 'Pa pascal pascals 帕斯卡', 'kPa 千帕', 'MPa 兆帕', 'dB decibel decibels 分贝',
  'V volt volts 伏特', 'mV 毫伏', 'kV 千伏', '°C ℃ 摄氏度', '°F ℉ 华氏度',
  'Ah 安时', 'mAh 毫安时', 'Wh 瓦时', 'kWh 千瓦时', 'mWh 毫瓦时',
  'eV electronvolt electronvolts 电子伏特 电子伏', 'keV 千电子伏特 千电子伏',
  'MeV 兆电子伏特 兆电子伏', 'GeV 吉电子伏特 吉电子伏', 'TeV 太电子伏特 太电子伏', 'meV 毫电子伏特 毫电子伏',
  'kelvin kelvins 开尔文',
  '% ％ percent', '百分点 个百分点',
]
const units = new Map<string, string>()
for (const group of unitGroups) {
  const names = group.split(' ')
  for (const name of names) units.set(name, names[0])
}
const unitPattern = [...units.keys()].sort((a, b) => b.length - a.length).join('|')
const atom = '(?:⟦\\d+⟧|' + numeric.source + ')'
const boundary = '(?<![A-Za-z0-9._])(?<![A-Za-z]-)'
const measured = new RegExp(boundary + '(' + atom + ')[\\s~]*(' + unitPattern + ')(?![a-zA-Z])', 'gu')
const hyphenatedUnit = new RegExp('([\\d⟧])-(?=(?:' + unitPattern + ')(?![a-zA-Z0-9]))', 'gu')
const timePattern = [...units].filter(([, code]) => /^(?:μs|ms|ns|s|min|h)$/.test(code))
  .map(([unit]) => unit).sort((a, b) => b.length - a.length).join('|')
const per = '\\s*(?:/|／|(?:per|every|each)\\s+|每)\\s*'
const perTime = new RegExp('^' + per + '(' + timePattern + ')(?![a-zA-Z])')
// Consume the denominator as part of the unit: "20 MB/s to 30 MB/s"
// is a range just like "20 to 30 MB/s". Unit checks remain case sensitive.
const denominator = per + '(?:' + timePattern + ')(?![a-zA-Z])'
const rangeUnit = '(?:' + unitPattern + '|tokens?|samples?|frames?|个?(?:词元|令牌|样本)|帧)(?:' + denominator + ')?'
const temperature = new RegExp('(摄氏|华氏)\\s*(' + atom + ')\\s*度', 'g')
const eachTime = /每(微秒|毫秒|纳秒|秒钟?|分钟|小时)(?:[\u4e00-\u9fff]{0,6})\s*$/
// 帧/秒 is already a complete unit in the main unit table.
const throughputItem = new RegExp(boundary + '(' + atom + ')\\s*(?:个\\s*)?(tokens?|samples?|frames?|词元|令牌|样本|次|帧(?!/秒))(?![a-zA-Z])', 'gi')
const dataRates: Record<string, string> = { 'kb/s': 'kbps', 'Mb/s': 'Mbps', 'Gb/s': 'Gbps', 'frame/s': 'fps' }
const scorePoints = new RegExp(boundary + '(' + atom + ')[-\\s~]+points?\\b', 'gi')
const dayLabel = '(⟦\\d+⟧|[+-]?\\d+(?!\\w|\\.\\d))'
const eventDays = new RegExp('\\b[Dd]ays?[ ~]*' + dayLabel +
  '(?:[ ~]+(?:through|to|and)[ ~]+(?:[Dd]ay[ ~]*)?' + dayLabel + ')?', 'g')
const directional = '(?:增加|增长|增大|提高|提升|降低|减少|减小|上升|下降|下跌|缩短|延长|跌|降|升|增|减)'
const listMember = new RegExp(boundary + '(' + atom + ')\\s*(?:,\\s*(?:and|or)?|and|or|to|和|与|、|，|以及|及|或|[至到]|变为|(' +
  directional + ')[至到]|[-–—~～])\\s*$')
const mathOperators: Record<string, string> = {
  '\\lt': '<', '\\gt': '>', '\\le': '≤', '\\ge': '≥', '\\leq': '≤', '\\geq': '≥', '\\neq': '≠', '\\pm': '±',
}

function visibleText(text: string, tokens: ProtectedToken[]) {
  return text.replace(/⟦(\d+)⟧/g, (marker, i) => {
    const t = tokens[Number(i)]
    if (t?.raw === '\\%') return '%'
    if (t?.kind === 'math') {
      const symbol = t.raw.replace(/^(?:\$|\\\()|(?:\$|\\\))$/g, '').trim()
      if (/^[<>≤≥=≠±]$/.test(symbol)) return symbol
      return Object.hasOwn(mathOperators, symbol) ? mathOperators[symbol] : marker
    }
    return t && /^\\(?:,|;| |thinspace)$/.test(t.raw) ? ' ' : '|'
  }).replace(/\s+/g, ' ').replace(temperature, '$2$1度')
}

function rateUnit(text: string, m: RegExpExecArray, unit: string) {
  let end = m.index + m[0].length
  const power = /^[nμmck]?m$/.test(unit) && /^\s*\^\s*\{?([23])(?!\d)\}?/.exec(text.slice(end, end + 12))
  if (power) { unit += '^' + power[1]; end += power[0].length }
  const before = text.slice(Math.max(0, m.index - 52), m.index)
    .replace(/\d+(?:\.\d+)?\s*[a-zA-Z\u4e00-\u9fff]{0,5}\s*(?:和|与|及|、|至|到)\s*$/, '')
  const duration = perTime.exec(text.slice(end, end + 28))?.[1] ??
    eachTime.exec(before)?.[1] ?? (/^(?:km|m)$/.test(unit) && /时速(?:为|是)?\s*$/.test(before) ? 'h' : '')
  if (!duration || unit === 'fps') return unit
  const rate = unit + '/' + units.get(duration)
  return dataRates[rate] ?? rate
}

// Lowercase "-d" is dimensional in "64-d output", but a duration in
// "7-d follow-up". Do not assign a dimension to every bare d.
export function disambiguateD(text: string) {
  return text
    .replace(/(\d)-d(?=\s+(?:follow[- ]?ups?|periods?|intervals?|washouts?|courses?)\b)/g, '$1 days')
    .replace(/(\d)-d(?=\s+(?:outputs?|inputs?|vectors?|embeddings?|features?|representations?|descriptors?|poses?|spaces?)\b)/gi, '$1D')
}

function explicitUnits(text: string, kelvin: Set<string>, moves: ReturnType<typeof sourceMovements> = []) {
  const required: string[] = [], implied: string[] = []
  const visible = disambiguateD(text)
    .replace(/(\d)\s*(?:--?|[–—])\s*(?=\d)/g, '$1至')
    .replace(/(\d)[xX](?=\d)/g, '$1×')
    .replace(/\bpercentage[ -]points?\b/gi, '百分点')
    .replace(hyphenatedUnit, '$1 ')
    .replace(/([\d⟧])\s*个\s*(像素|维度|小时|字节|比特)/g, '$1$2')
    .replace(/(\d)\s*位(?=模型|精度|整数|浮点|量化|编码|数据|宽)/g, '$1比特')
    .replace(/像素数(大于|小于|少于|超过|多于|为|不超过)\s*(\d+)/g, '$1$2像素')
  // A list may share a unit ("30 and 60 frames/s"). A directional verb
  // may share it only when both endpoints and the source movement agree.
  function implyList(index: number, suffix: string, value: string) {
    let prefix = visible.slice(Math.max(0, index - 180), index)
    for (let prev = listMember.exec(prefix); prev; prev = listMember.exec(prefix)) {
      const [, previous, verb] = prev
      if (verb && !moves.some(m => m.from === previous && m.n === value && m.up === upward.test(verb))) break
      value = previous
      implied.push(value.toLowerCase() + suffix)
      prefix = prefix.slice(0, prev.index)
    }
  }
  for (const m of visible.matchAll(measured)) {
    const value = m[1]
    if (m[2] === 's' && /^(?:19|20)\d{2}$/.test(value)) continue
    const unit = kelvin.has(value) && m[2] === 'K' ? 'kelvin' : units.get(m[2])!
    const suffix = ':' + rateUnit(visible, m, unit)
    required.push(value.toLowerCase() + suffix)
    // A limit can be stated once and then overridden parenthetically,
    // e.g. "30 minutes (45 in the first 20 trials)". The parenthetical
    // may repeat that duration in translation, but never a different unit.
    if (/^:(?:μs|ms|ns|s|min|h|day)$/.test(suffix)) {
      const end = m.index + m[0].length
      const extra = /^\s*[(（]\s*(\d+(?:\.\d+)?)\s+(?:in|during|for|on)\s+\S/i.exec(visible.slice(end, end + 64))
      if (extra) implied.push(extra[1] + suffix)
    }
    implyList(m.index, suffix, value)
  }
  for (const m of visible.matchAll(throughputItem)) {
    if (m[2] === '次' && !/采样\s*$/.test(visible.slice(Math.max(0, m.index - 8), m.index))) continue
    const unit = /^(?:samples?|样本|次)$/i.test(m[2]) ? 'sample' : /^(?:frames?|帧)$/i.test(m[2]) ? 'frame' : 'token'
    const rate = rateUnit(visible, m, unit)
    if (rate !== unit) {
      required.push(m[1].toLowerCase() + ':' + rate)
      implyList(m.index, ':' + rate, m[1])
    }
  }
  // "Day $+1$" is a label. In Chinese the same formula can be
  // followed by 天 (第 $+1$ 天), or introduced by 事件日.
  for (const [, first, last] of visible.matchAll(eventDays)) {
    implied.push(first + ':day')
    if (last) implied.push(last + ':day')
  }
  for (const m of visible.matchAll(/(?<![\w.+-])(\d+)-coordinate\b/g)) implied.push(m[1] + ':D')
  // A success rate may be reported in "points". This permits an explicit
  // 百分点 in translation without inferring percentages from geometric points.
  if (/\b(?:rate|accuracy|precision|recall)\b/i.test(visible)) {
    for (const m of visible.matchAll(scorePoints)) implied.push(m[1].toLowerCase() + ':百分点')
  }
  return { required, implied }
}

// Compare conversions only within the same kind of item. Never guess
// which rate maps to which statement if several candidates exist.
const rateNames = { frame: /fps|frames?|帧/i, token: /tokens?|词元|令牌/i, sample: /samples?|样本|采样/i }
export function singleItemRate(text: string, item: keyof typeof rateNames) {
  if (!rateNames[item].test(text) || (item !== 'frame' && !/[\/／每]|\b(?:per|every|each)\b/i.test(text))) return
  const rates = explicitUnits(text, new Set()).required.filter(v => v.includes(':' + item + '/') || (item === 'frame' && v.endsWith(':fps')))
  if (rates.length !== 1) return
  const [value, unit] = rates[0].split(':')
  return { value, time: unit === 'fps' ? 's' : unit.slice(item.length + 1) }
}

function covers(declared: ReturnType<typeof explicitUnits>, other: ReturnType<typeof explicitUnits>) {
  // A possible list ("arm 1 to 0.008 m") is not proof that 1 is a length.
  // It may explain a repeated unit in translation but cannot require it.
  const counts = new Map<string, number>()
  for (const k of [...declared.required, ...declared.implied]) counts.set(k, (counts.get(k) ?? 0) + 1)
  for (const k of other.required) {
    const n = counts.get(k)
    if (!n) return false
    counts.set(k, n - 1)
  }
  return true
}

const beforeToken = new RegExp('(?<!\\d)(' + atom + ')\\s*(?=⟦(\\d+)⟧)', 'g')
function percentages(text: string, tokens: ProtectedToken[]) {
  if (!tokens.some(t => t.raw === '\\%')) return ''
  // Compare number and percent marker together, independently of clause order.
  return [...withoutRanges(text).matchAll(beforeToken)]
    .filter(m => tokens[Number(m[2])]?.raw === '\\%')
    .map(m => m[2] + ':' + m[1]).sort().join('|')
}

// A TeX dollar sign is an independent protected token. Checking the bag of
// digits alone would allow a price to trade places with a quantity or date.
const priced = new RegExp('⟦(\\d+)⟧[ ~]*(' + numeric.source + ')', 'g')
function dollarAmounts(text: string, tokens: ProtectedToken[]) {
  return [...text.matchAll(priced)].filter(m => tokens[Number(m[1])]?.raw === '\\$')
    .map(m => m[1] + ':' + m[2].toLowerCase()).sort().join('|')
}

// Accept the currency before or after a price. Do not infer a currency
// from an unqualified $, ¥, 元 or "dollar", which have regional meanings.
const denominations = [
  ['USD', 'US$', 'US dollars', 'US dollar', 'U.S. dollars', 'U.S. dollar', '美元', '美金'],
  ['EUR', 'euros', 'euro', '€', '欧元'], ['GBP', 'British pounds', 'British pound', '£', '英镑'],
  ['CNY', 'RMB', '人民币'], ['JPY', '日元'], ['CAD', '加元'], ['AUD', '澳元'],
]
const currency = new Map(denominations.flatMap(names => names.map(n => [n, names[0]] as const)))
const currencyNames = [...currency.keys()].map(name => name.replace(/[.$]/g, '\\$&')).join('|')
const denomination = '(?<![A-Za-z])(' + currencyNames + ')(?![A-Za-z])'
const pricedBefore = new RegExp(denomination + '[ ~]*(' + numeric.source + ')', 'g')
const pricedAfter = new RegExp(boundary + '(' + numeric.source + ')[ ~]*' + denomination, 'g')
function currencies(text: string) {
  const amounts = new Map<string, Set<string>>()
  function add(value: string, name: string) {
    const code = currency.get(name)!
    const group = amounts.get(value) ?? new Set<string>()
    group.add(code)
    amounts.set(value, group)
  }
  for (const [, name, value] of text.matchAll(pricedBefore)) add(value, name)
  for (const [, value, name] of text.matchAll(pricedAfter)) add(value, name)
  return amounts
}
function changedCost(source: string, target: string, tokens: ProtectedToken[]) {
  if (tokens.some(t => t.raw === '\\$') && dollarAmounts(source, tokens) !== dollarAmounts(target, tokens)) return true
  if (!/\d/.test(source) || !/(?:USD|US\$|U\.?S\.? dollar|EUR|euro|GBP|British pound|CNY|RMB|JPY|CAD|AUD|€|£)/.test(source)) return false
  const original = currencies(source)
  if (!original.size) return false
  const translated = currencies(target)
  for (const [value, codes] of original) {
    const after = translated.get(value)
    if (codes.size === 1 && after?.size === 1 && !after.has([...codes][0])) return true
  }
  return false
}

const dataPair = new RegExp(boundary + '(' + atom + ')\\s*(±|[x×*]\\s*10\\s*\\^)\\s*\\{?(' + atom + ')', 'g')
function coupledValues(text: string) {
  // The same two numbers have a different meaning if the uncertainty
  // becomes the estimate or if a coefficient trades places with its exponent.
  return [...text.matchAll(dataPair)].map(([, a, op, b]) => a + (op === '±' ? op : 'e') + b).sort().join('|')
}

const pairedValues = new RegExp(boundary + '(' + atom + ')\\s*(?:' + rangeUnit + '\\s*)?' +
  '(--?|[–—~～]|to\\b|' + directional + '?[至到]|变为|[和与、，,])\\s*(?=(' + atom + '))', 'g')
const betweenValues = new RegExp('\\bbetween\\s+(' + atom + ')\\s*(?:' + rangeUnit + '\\s+)?and\\s+', 'gi')
const initialValue = new RegExp('^\\s*(?:' + rangeUnit + ')?\\s*则?[是为](?:原始|原先|原来|初始|先前|旧)')

function changedRange(source: string, target: string) {
  // Only flag direct contradictions. A translation may expand a range into
  // a clause, or use "介于 3 和 8 之间" instead of a single dash.
  const ranges = [...source.replace(betweenValues, '$1 to ').matchAll(pairedValues)].filter(m => !/^[和与、，,]$/.test(m[2]))
  if (!ranges.length) return false
  const pairs = [...target.matchAll(pairedValues)]
  for (const [, left, , right] of ranges) {
    if (left === right) continue
    const same = pairs.find(m => m[1] === left && m[3] === right)
    if (same) {
      if (/^[和与、，,]$/.test(same[2]) &&
          !/(?:介于|之间|范围|区间)/.test(target.slice(Math.max(0, same.index - 4), same.index + same[0].length + right.length + 8))) return true
    } else if (pairs.some(m => {
      if (m[1] !== right || m[3] !== left) return false
      // "降至 8 毫秒，14 毫秒是原始值" names the destination first.
      return !(/^[，,]$/.test(m[2]) && /[至到]\s*$/.test(target.slice(0, m.index)) &&
        initialValue.test(target.slice(m.index + m[0].length + left.length)))
    })) return true
  }
  return false
}

const comparisons: Record<string, string> = {
  'greater than or equal to': '≥', 'less than or equal to': '≤', 'equal to': '=',
  'no larger than': '≤', 'not larger than': '≤', 'no smaller than': '≥', 'not smaller than': '≥',
  'no longer than': '≤', 'no shorter than': '≥', 'does not exceed': '≤', 'do not exceed': '≤',
  'not exceeding': '≤', 'never exceeds': '≤', 'must not exceed': '≤',
  'lower bound of': '≥', 'upper bound of': '≤', 'a minimum of': '≥', 'a maximum of': '≤',
  'larger than': '>', 'higher than': '>', 'longer than': '>', 'exceeds': '>', 'exceeding': '>', 'above': '>',
  'smaller than': '<', 'lower than': '<', 'shorter than': '<', 'below': '<',
  '下限为': '≥', '下界为': '≥', '下界': '≥', '至少为': '≥', '最少': '≥',
  '上限为': '≤', '上界为': '≤', '上界': '≤', '最多为': '≤', '至多为': '≤', '不足': '<',
  'no greater than': '≤', 'not greater than': '≤', 'no higher than': '≤', 'not higher than': '≤',
  'no fewer than': '≥', 'not fewer than': '≥', 'no lower than': '≥', 'not lower than': '≥',
  '不多于': '≤', '不超过': '≤', '不高于': '≤', '不少于': '≥', '大于等于': '≥', '小于等于': '≤',
  '大于或等于': '≥', '小于或等于': '≤', '!=': '≠',
  'no less than': '≥', 'not less than': '≥', 'at least': '≥', '不小于': '≥', '不低于': '≥', '至少': '≥', '>=': '≥', '≥': '≥',
  'no more than': '≤', 'not more than': '≤', 'at most': '≤', '不大于': '≤', '至多': '≤', '最多': '≤', '<=': '≤', '≤': '≤',
  'less than': '<', 'fewer than': '<', '小于': '<', '低于': '<', '少于': '<', '不到': '<', '<': '<',
  'more than': '>', 'greater than': '>', '大于': '>', '高于': '>', '超过': '>', '多于': '>', '>': '>',
  '不等于': '≠', '≠': '≠', '等于': '=', '=': '=',
}
const comparator = '(' + Object.keys(comparisons).sort((a, b) => b.length - a.length).join('|') + ')'
const expression = new RegExp(boundary + '(' + atom + ')\\s*(?:的值|必须|应当|应|严格)?\\s*' + comparator + '\\s*(?=(' + atom + '))', 'gi')
const threshold = new RegExp(comparator + '\\s*(' + atom + ')', 'gi')
const countSuffix = '(?:个|次|项|条|张|组|种|台)?\\s*(?:样本|实例|图像|图片|条目|数据点|句子|任务|模型|实验|试验|单词|词元|记录|轮|行|列)?'
const suffixThreshold = new RegExp(boundary + '(' + atom + ')\\s*(?:' + unitPattern + '|' + countSuffix +
  ')\\s*(?:及|或)?(以上|以下|以内|更多|更少|更高|更低)', 'g')
const afterBound = new RegExp(boundary + '(' + atom + ')\\s*(?:' + unitPattern + ')?\\s+or\\s+(more|higher|greater|above|lower|less|fewer|below)\\b', 'gi')

function inequalities(text: string) {
  return [...text.matchAll(expression)].map(([, a, word, b]) => {
    const op = comparisons[word.toLowerCase()]
    // Reversing the operands is valid only when the comparison is reversed too.
    if (op === '>' || op === '≥') return b + (op === '>' ? '<' : '≤') + a
    if (op === '=' || op === '≠') return [a, b].sort().join(op)
    return a + op + b
  }).sort().join('|')
}

// Inline plain text may also carry literal symbols, e.g. 0 < p < 0.05.
// Compare only when both sides spell out the same symbol, since prose can
// legitimately reword the constraint without repeating the variable.
const variable = '[A-Za-zα-ωΑ-Ω](?:_\\d{1,3})?(?![A-Za-z0-9])'
const operand = '(?:' + variable + '|' + atom + ')'
const namedRelation = new RegExp(boundary + '(' + operand + ')\\s*' +
  '(<=|>=|!=|[<>≤≥=≠]|大于等于|小于等于|大于或等于|小于或等于|不超过|不少于|小于|大于|等于|不等于)\\s*(?=(' + operand + '))', 'g')
const reversed: Record<string, string> = { '<': '>', '>': '<', '≤': '≥', '≥': '≤' }
function symbolBounds(text: string) {
  return [...text.matchAll(namedRelation)].flatMap(m => {
    const [, left, op, right] = m
    const a = /^[A-Za-zα-ωΑ-Ω]/.test(left), b = /^[A-Za-zα-ωΑ-Ω]/.test(right)
    const direction = comparisons[op]
    if (a && b) {
      // Compare only the same two standalone variables. Do not treat
      // part of an arithmetic expression as an independent bound.
      if (left === right || /[-+*/×÷^]\s*$/.test(text.slice(0, m.index)) ||
          /^\s*[-+*/×÷^_]/.test(text.slice(m.index + m[0].length + right.length))) return []
      return [{ name: [left, right].sort().join(' '), value: '',
        op: left > right ? reversed[direction] ?? direction : direction }]
    }
    if (!a && !b) return []
    return [{ name: a ? left : right, value: a ? right : left, op: a ? direction : reversed[direction] ?? direction }]
  })
}

function changedSymbolBound(source: string, target: string) {
  const a = symbolBounds(source)
  if (!a.length) return false
  const b = symbolBounds(target)
  return a.some(({ name, value, op }) => {
    const same = b.filter(m => m.name === name)
    if (same.some(m => m.value === value)) return !same.some(m => m.value === value && m.op === op)
    if (same.length !== 1 || a.filter(m => m.name === name).length !== 1) return false
    if (same[0].op === '=' && op === '=') return true
    // Two distinct variables have exchanged their thresholds. Rewording
    // a constraint, or moving its operands together, is not a swap.
    return a.some(other => other.name !== name && other.value === same[0].value &&
      a.filter(m => m.name === other.name).length === 1 && b.filter(m => m.name === other.name).length === 1 &&
      b.some(m => m.name === other.name && m.value === value))
  })
}

// Negate only an explicit comparator immediately before its bound.
// "does not fall below 5" is a minimum. A remote negation, such as
// "we do not use samples below 5", must leave "below" untouched.
const negatedBound = new RegExp('\\b(?:(?:no|not|never|cannot|[a-z]+n[\'’]t)\\s+(?:(?:be|been)\\s+)?|' +
  '(?:no (?:single )?|none of (?:the |these |those )?)(?:value|score|measurement|result)s?\\s+' +
  '(?:(?:is|are|was|were)\\s+|(?=exceeds?\\s)))' +
  '(below|above|(?:lower|higher|greater|smaller|larger|fewer|more|less)\\s+than|exceed(?:s|ed|ing)?|' +
  '(?:falls?|fell|fallen|drops?|dropped|dips?|dipped)\\s+below|(?:rises?|rose|risen|go(?:es)?|went|gone)\\s+above|' +
  'requires?\\s+more\\s+than)\\s+(?=' + atom + ')', 'gi')
export function normalizeNegatedBounds(text: string) {
  if (!/\b(?:no|not|none|never|cannot)\b|n['’]t\b|[不未没无]/i.test(text)) return text
  return text.replace(negatedBound, (_, phrase) => /(?:below|^(?:lower|smaller|fewer|less)\s+than)/i.test(phrase)
    ? 'at least ' : 'at most ')
    .replace(/(?:无一|没有(?:任何|一个)?(?:值|分数|得分|结果|测量值)|无需|不需要)(超过|[高低大小多少]于)(?=\s*[+-]?[\d⟦])/g, '不$1')
    .replace(/(?:不会|未曾?|不得|不应当?|不能|不可|从不|没有|没|绝不)(超过|少于|小于|大于|多于|低于|高于)/g, '不$1')
}

function normalizeBounds(text: string) {
  return normalizeNegatedBounds(text).replace(/\s+/g, ' ').replace(afterBound, (_, value, direction) =>
    (/^(?:more|higher|greater|above)$/i.test(direction) ? 'at least ' : 'at most ') + value)
    .replace(/(超过|[高低大小多少]于|至少|至多|最多|最少)每(?:微秒|毫秒|秒钟?|分钟|小时)(?=\s*[+\d⟦-])/g, '$1')
    .replace(/(至少|最多|至多|最少)[快慢](?=\s*\d+(?:\.\d+)?\s*倍)/g, '$1')
    .replace(/(至少|最多|至多|最少)(?:应当|必须|需要|要求|应|须|需|要|使用|包含|采用|保留|选取|有|用|为){1,3}了?\s*(?=[+\d⟦-])/g, '$1')
}

function changedComparison(source: string, target: string) {
  source = normalizeBounds(source)
  target = normalizeBounds(target)
  if (changedSymbolBound(source, target)) return true
  const math = inequalities(source)
  if (math && math !== inequalities(target)) return true
  // Exclude comparisons already checked as pairs. Otherwise "a < b" →
  // "b > a" can mask a separate, contradictory minimum or maximum.
  const bounds = [...source.replace(expression, ' ').matchAll(threshold)]
  if (!bounds.length) return false
  const remaining = target.replace(expression, ' ')
  const translated = [...remaining.matchAll(threshold)]
  const suffixes = [...remaining.matchAll(suffixThreshold)]
  const higher = /^(?:以上|更多|更高)$/
  // A contradictory prefix and suffix on the very same value cannot
  // offset each other, e.g. "至少 5 个样本以下".
  if (translated.some(m => {
    const op = comparisons[m[1].toLowerCase()]
    return /[<>≥≤]/.test(op) && suffixes.some(s => m.index + m[0].length === s.index + s[1].length &&
      higher.test(s[2]) !== /[>≥]/.test(op))
  })) return true
  const used = new Set<number>()
  return bounds.some(([, op, n]) => {
    const expected = comparisons[op.toLowerCase()]
    // Each occurrence has its own bound, even if two thresholds are equal.
    const sameValue = translated.filter(m => m[2] === n && !used.has(m.index))
    const match = sameValue.find(m => comparisons[m[1].toLowerCase()] === expected)
    if (match) { used.add(match.index); return false }
    // Chinese postfix bounds can be loose about strictness. Accept them
    // only when their direction agrees and there is no opposite prefix.
    const suffix = suffixes.filter(m => m[1] === n && !used.has(m.index))
    const valid = suffix.find(m => /[<>≥≤]/.test(expected) && higher.test(m[2]) === /[>≥]/.test(expected))
    if (valid && !sameValue.some(m => m.index + m[0].length === valid.index + n.length)) {
      used.add(valid.index)
      return false
    }
    if (sameValue.length || suffix.length && /[<>≥≤]/.test(expected)) return true
    // A direct exact or approximate count is not a minimum or maximum.
    if (!/^(?:at least|at most)$/i.test(op) || !/^\d+$/.test(n)) return false
    const occurrences = [...target.replace(/⟦\d+⟧/g, m => ' '.repeat(m.length)).matchAll(numberPattern)].filter(m => m[0] === n)
    if (occurrences.length !== 1) return false
    const i = occurrences[0].index
    return /(?:恰好|正好|刚好|大约|约为?|使用|需要|要求)\s*$/.test(target.slice(0, i)) &&
      /^\s*(?:个|张|条|项)?(?:样本|实例|图像|图片|条目|任务|模型|实验|试验|记录)(?:[，。；,.、;]|$)/.test(target.slice(i + n.length))
  })
}

// An increase "by" 10% and an increase "to" 10% have different meanings.
// Compare only explicitly stated movements and tie them to the affected
// number. Never infer a gain from an ambiguous "improvement" in an error.
const movement = new RegExp('\\b(increas(?:e[ds]?|ing)|decreas(?:e[ds]?|ing)|rais(?:e[ds]?|ing)|' +
  'reduc(?:e[ds]?|ing|tion)|ris(?:e[ns]?|ing)|rose|grew|grow(?:s|n|ing|th)?|fell|fall(?:s|en|ing)?|' +
  'drop(?:s|ped|ping)?|declin(?:e[ds]?|ing))\\b(?:\\s+(?!by\\b|of\\b|to\\b|from\\b|and\\b|or\\b)[a-z-]+){0,5}' +
  '\\s+(by|of|to|from)\\s+(' + atom + ')', 'gi')
const destination = new RegExp('^\\s*(?:' + rangeUnit + ')?\\s+to\\s+(' + atom + ')', 'i')
const translatedMovement = new RegExp('(增幅|降幅|' + directional + ')(了|至|到|为)?\\s*(' + atom + ')', 'g')
const upward = /^(?:增|升|上|提|延长)/
function sourceMovements(source: string) {
  return [...source.matchAll(movement)].flatMap(m => {
    const mode = m[2].toLowerCase()
    const n = mode === 'from' ? destination.exec(source.slice(m.index + m[0].length))?.[1] : m[3]
    return n ? [{ n, from: mode === 'from' ? m[3] : '', up: /^(?:inc|rai|ris|rose|gr)/i.test(m[1]), delta: mode === 'by' || mode === 'of' }] : []
  })
}
function changedMovement(changes: ReturnType<typeof sourceMovements>, target: string) {
  if (!changes.length) return false
  return [...target.matchAll(translatedMovement)].some(([, verb, word, n]) => {
    const up = upward.test(verb)
    const candidates = changes.filter(c => c.n === n)
    return candidates.length > 0 && !candidates.some(c => c.up === up && (!word || verb.endsWith('幅') || c.delta === (word === '了')))
  })
}

// Both counts can be present yet attributed to the opposite transitions.
// Only interpret shorthand "up/down" if the paragraph spells out both
// failure → success and success → failure. Ambiguous counts stay unassigned.
function reversedOutcomes(source: string, target: string) {
  if (!/\bfailures?\b/i.test(source) || !/成功/.test(target) || !/失败/.test(target)) return false
  const expected = new Map<string, number>(), given = new Map<string, number>()
  const set = (map: Map<string, number>, n: string, up: boolean) => {
    const direction = up ? 1 : -1
    map.set(n, map.has(n) && map.get(n) !== direction ? 0 : direction)
  }
  for (const [, n, a, b] of source.matchAll(/(?<![\d.+-])(\d+)\s+(failures?|success(?:es)?)\s+into\s+(failures?|success(?:es)?)\b/gi)) {
    if (a[0].toLowerCase() !== b[0].toLowerCase()) set(expected, n, /^s/i.test(b))
  }
  const changes = [...expected.values()]
  if (!changes.includes(1) || !changes.includes(-1)) return false
  for (const [, a, up, b, down] of source.matchAll(/\bturn(?:s|ed|ing)?\s+(\d+)\s+(up|down)\s*,?\s+and\s+(\d+)\s+(up|down)\b/gi)) {
    if (up.toLowerCase() === down.toLowerCase()) continue
    set(expected, a, /^up$/i.test(up))
    set(expected, b, /^up$/i.test(down))
  }
  for (const [, n, a, b] of target.matchAll(/(?<![\d.+-])(\d+)\s*(?:个|次|项|例|条)?\s*[由从]?(成功|失败)(?:转[变化]?为|变成|变为|转成)(成功|失败)/g)) {
    if (a !== b) set(given, n, b === '成功')
  }
  const reversed = [...expected].filter(([n, d]) => d && given.get(n) === -d)
  return reversed.some(([, d]) => d > 0) && reversed.some(([, d]) => d < 0)
}

// The digits may all be present but assigned to the wrong dimensions,
// metrics or references. Require a swap or a closed permutation of labels.
// A missing label or a paraphrase is insufficient evidence on its own.
const namedValues = [
  'height 高度', 'width 宽度', 'mean 均值 平均值', 'median 中位数',
  'precision 精确率 查准率', 'recall 召回率 查全率', 'accuracy 准确率 正确率', 'error 误差 错误率',
  'training 训练 训练集', 'test 测试 测试集', 'inference 推理', 'validation 验证集',
  'layer layers 层', 'head heads 注意力头 头', 'dataset datasets 数据集', 'image images 图像 图片',
  'figure figures fig 图', 'table tables tab 表', 'equation eq 公式 方程 式', 'algorithm 算法',
]
const labels = new Map<string, string>()
for (const group of namedValues) {
  const names = group.split(' ')
  for (const name of names) labels.set(name, names[0])
}
const labelPattern = '(' + [...labels.keys()].sort((a, b) => b.length - a.length)
  .map(name => /^[a-z]/.test(name) ? '\\b' + name + '\\b' : name).join('|') + ')'
const namedBefore = new RegExp(labelPattern + '[.\\s~]*(?:(?:is|was|of|requires?|takes?|(?:increased|decreased|rose|fell) to|' +
  '(?:提高|增加|提升|上升|下降|降低|升|降|增|减)[至到]|为|是|耗时|需要)\\s*)?[=:：(（]?\\s*(' + atom + ')', 'gi')
const namedAfter = new RegExp(boundary + '(' + atom + ')[\\s~-]*(?:个|张)?\\s*' + labelPattern, 'gi')
const respectively = new RegExp(labelPattern + '\\s*(?:and|和|与|、)\\s*' + labelPattern +
  '\\s*(?:are|were|require|take|分别(?:为|是|耗时|需要))\\s*(' + atom + ')\\s*(?:' + unitPattern +
  ')?\\s*(?:and|和|与|、)\\s*(' + atom + ')', 'gi')
function assignments(text: string) {
  const values = new Map<string, string>()
  function add(name: string, n: string) {
    const key = labels.get(name.toLowerCase())!
    if (values.has(key) && values.get(key) !== n) values.set(key, '')
    else values.set(key, n)
  }
  // A terminal "recall at 85%" states a score. In "precision at 85%
  // recall", the percentage instead qualifies the following metric.
  const plain = text.replace(/\b(accuracy|precision|recall)\s+at\s+(?=\d+(?:\.\d+)?\s*[%％]\s*(?:[.,;]|$))/gi, '$1 is ')
    .replace(respectively, (_, first, second, a, b) => {
      add(first, a)
      add(second, b)
      return ' '
    })
  for (const [, label, n] of plain.matchAll(namedBefore)) add(label, n)
  for (const [, n, label] of plain.matchAll(namedAfter)) add(label, n)
  return values
}

function swappedAssignments(source: string, target: string) {
  if (!/\d/.test(source)) return false
  const a = assignments(source)
  if (a.size < 2) return false
  return permutedValues(a, assignments(target))
}

// "2M" establishes a scale, not what was counted. Only compare unique
// amounts followed by explicit objects. Images, frames and samples may
// describe the same data. A parameter or duration is a different quantity.
const countAmount = /(?<![\w.\/+⟦-])(\d+(?:\.\d+)?)(?:[ ~]*([kKMBT])(?![A-Za-z])|[ ~]+(thousand|million|billion|trillion)\b)?/g
const countedEnglish = /^[ ~]+(?:(training|testing|test|validation) )?(parameters|images|photos|samples|videos|tokens|sentences|frames)\b/
const countedChinese = /^[ ~]*(?:[个张幅条段份][ ~]*)?(?:(训练|测试|验证)(?:集的?)?[ ~]*)?(参数|样本|图像|图片|照片|视频|词元|句子|语句|帧|小时|分钟|毫秒|秒钟?)(?!参数|样本|图片|图像|特征|大小|化|模型|值|设置|量|数量|率|级|集)/
const splitNames = new Map([['training', '训练'], ['test', '测试'], ['testing', '测试'], ['validation', '验证']])
function countedObjects(text: string, pattern: RegExp) {
  const objects = new Map<string, { role?: string; parameter: boolean; duration: boolean } | null>()
  for (const m of text.matchAll(countAmount)) {
    const id = m[1] + (units.get(m[2] || m[3]) ?? '')
    const end = m.index! + m[0].length
    const noun = pattern.exec(text.slice(end, end + 48))
    if (!noun || objects.has(id)) { objects.set(id, null); continue }
    objects.set(id, { role: splitNames.get(noun[1]) ?? noun[1],
      parameter: /^(?:parameters|参数)$/.test(noun[2]), duration: /^(?:小时|分钟|毫秒|秒)/.test(noun[2]) })
  }
  return objects
}

function changedCountObject(source: string, target: string) {
  if (!/\d/.test(source) || !/\b(?:parameters|images|photos|samples|videos|tokens|sentences|frames)\b/.test(source)) return false
  const translated = countedObjects(target, countedChinese)
  for (const [id, a] of countedObjects(source, countedEnglish)) {
    const b = translated.get(id)
    if (a && b && (b.duration || b.parameter !== a.parameter || (a.role && b.role && a.role !== b.role))) return true
  }
  return false
}

const productPair = new RegExp(boundary + '(' + atom + ')\\s*(?:×|[xX*^]|乘以?)\\s*\\{?(' + atom + ')', 'g')
function brokenProduct(source: string, target: string) {
  const products = [...source.matchAll(productPair)]
  if (!products.length) return false
  const intact = [...target.matchAll(productPair)]
  const translated = [...target.matchAll(pairedValues)]
  return products.some(([, a, b]) => !intact.some(m => m[1] === a && m[2] === b) &&
    translated.some(m => m[1] === a && m[3] === b && !/^[,，、]$/.test(m[2])))
}

const countWords = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split(' ')
const cnCountWords = '零 一 二 三 四 五 六 七 八 九 十 十一 十二 十三 十四 十五 十六 十七 十八 十九 二十'.split(' ')
const nouns: Record<string, string> = {
  experiment: '实验', trial: '试验', sample: '样本', example: '示例', image: '图像', model: '模型',
  dataset: '数据集', task: '任务', robot: '机器人', benchmark: '基准', layer: '层',
}
const sourceCount = new RegExp('(?<!-)\\b(' + countWords.join('|') + ')\\s+(' + Object.keys(nouns).join('|') + ')s?\\b', 'gi')
const targetCount = new RegExp('(?<![第零一二三四五六七八九十百千万亿两\\d])([零一二三四五六七八九十百千万亿两]{1,8})' +
  '\\s*(?:个|次|组|台|种|项|张|条)?\\s*(' + Object.values(nouns).join('|') + ')', 'g')

function contradictoryCounts(source: string, target: string) {
  const expected = [...source.matchAll(sourceCount)]
  if (!expected.length) return false
  const given = [...target.matchAll(targetCount)]
  for (const noun of new Set(expected.map(m => nouns[m[2].toLowerCase()]))) {
    const counts = expected.filter(m => nouns[m[2].toLowerCase()] === noun)
      .map(m => cnCountWords[countWords.indexOf(m[1].toLowerCase())])
    const actual = given.filter(m => m[2] === noun).map(m => m[1] === '两' ? '二' : m[1])
    if (actual.length === 1 && counts.length === 1 && actual[0] !== counts[0]) {
      // A Chinese modifier can separate the count from its noun. The
      // immediate count may translate an elliptical "another helps one."
      const extra = countWords[cnCountWords.indexOf(actual[0])]
      const number = counts[0] === '二' ? '[二两]' : counts[0]
      if (extra && new RegExp('\\b' + extra + '(?=\\s*[,.;:!?]|$)', 'i').test(source) &&
          new RegExp('(?<![第零一二三四五六七八九十百千万亿两\\d])' + number +
            '\\s*[个次组台种项张条][^，。；,;]{1,30}的' + noun).test(target)) continue
      return true
    }
  }
  return false
}

/** Called only for a new completion. Existing caches do not incur validation
 * calls, network requests or migrations. */
export function valueProblem(source: string, target: string, tokens: ProtectedToken[]) {
  // A Chinese comma may also separate distinct list entries. Treat it as
  // grouping only when the original explicitly groups the identical digits.
  if (target.includes('，') && /\d,\d/.test(source)) {
    const grouped = new Set(source.match(/(?<![\d.])\d{1,3}(?:,\d{3})+(?!\d|,\d)/g))
    if (grouped.size) target = target.replace(/(?<![\d０-９.．])[\d０-９]{1,3}(?:，[\d０-９]{3})+(?![\d０-９]|，[\d０-９])/g,
      raw => grouped.has(raw.normalize('NFKC')) ? raw.normalize('NFKC') : raw)
  }
  if (numbers(source, tokens) !== numbers(target, tokens)) return '原文中的数字缺失或被改写，请逐个保留阿拉伯数字'
  const a = decimalText(source), b = decimalText(target)
  if ((/[%％]\s*[%％]/.test(b) && !/[%％]\s*[%％]/.test(a)) ||
      (!/\bpercent\b/i.test(a) && (a.match(/[%％]/g) ?? []).length !== (b.match(/[%％]/g) ?? []).length) ||
      percentages(a, tokens) !== percentages(b, tokens)) return '百分比与数值不匹配，请勿重复百分号或对调数值'
  if (changedCost(a, b, tokens)) return '币种或金额与原文不一致，请保留货币标记及其对应的数值'
  const x = operationText(visibleText(a, tokens)), y = operationText(visibleText(b, tokens))
  if (coupledValues(x) !== coupledValues(y)) return '误差范围或科学计数法与原文不一致'
  const kelvin = new Set([
    ...[...x.matchAll(/\btemperature\s+(?:(?:of|is|was)\s+)?(\d+(?:\.\d+)?)\s*K\b/gi)].map(m => m[1]),
    ...[...y.matchAll(/(\d+(?:\.\d+)?)\s*开尔文/g)].map(m => m[1]),
  ])
  const moves = sourceMovements(x)
  if (/第\s*(?:⟦\d+⟧|[+-]?\d+)\s*(?:个?月|周|年)/.test(y)) {
    const labels = new Set([...x.matchAll(eventDays)].flatMap(m => m.slice(1).filter(Boolean)))
    for (const m of y.matchAll(/第\s*(⟦\d+⟧|[+-]?\d+)\s*(?:个?月|周|年)/g)) {
      if (labels.has(m[1]) && !/\b(?:weeks?|months?|years?)\b/i.test(x)) return '事件日的时间单位被改写，请保留天数'
    }
  }
  const from = explicitUnits(x, kelvin), to = explicitUnits(y, kelvin, moves)
  if (!covers(from, to) || !covers(to, from)) return '单位或数量级与原文不一致，请保留数值及其单位'
  // The denominator has been checked. A prefix such as 每秒 before the
  // destination must not mask a reversed pair.
  const rangeTarget = y.replace(/每(?:微秒|毫秒|秒钟?|分钟|小时)\s*(?=[+\d⟦-])/g, '')
  if (changedRange(x, rangeTarget)) return '范围的起止值顺序或连接方式与原文不一致'
  if (changedComparison(x, y)) return '比较方向或公式两侧的标记与原文不一致'
  if (changedMovement(moves, rangeTarget)) return '增减方向或变化量与最终数值的含义不一致'
  if (reversedOutcomes(x, y)) return '成功与失败两个转换方向对应的数量被对调'
  if (swappedAssignments(x, y)) return '数值与对应的指标、对象或图表编号发生了对调'
  if (changedCountObject(x, y)) return '数值对应的参数、数据对象、用途或时长与原文不一致'
  if (brokenProduct(x, y)) return '乘法或幂次被改成了区间或并列数值'
  if (contradictoryCounts(a, b)) return '英文数量词与译文的对象数量不匹配'
}

// A retry may introduce temporary sentinels for measurements and model names.
// They exist only in the prompt. Cache entries always use the source token IDs.
const identifier = /[A-Za-z][A-Za-z0-9]*(?:[._-](?!(?:based|generated|enabled|powered|driven|guided|derived|trained|related|specific|assisted)\b)[A-Za-z0-9]+)*/
const measurement = /[+−-]?(?:(?:\d{1,3}(?:[,\u00a0\u2009\u202f]\d{3})+|\d+)(?:\.\d+)?|\.\d+)(?:[eE][+−-]?\d+)?(?:(?!(?:st|nd|rd|th)\b)[A-Za-z][A-Za-z0-9]*|(?:--?|[–—])\d+(?:\.\d+)?)?/
export const dataOrMarker = new RegExp('(⟦\\d+⟧|' + identifier.source + '|' + proseNumberDash.source + '|' + measurement.source + ')')

// Distinguish product codes (GPT-6, Qwen2, Llama-3) from ordinary labels.
const translatableLabel = /^(?:Stage|Step|Top|Phase|Part|Level|Group|Task|Test|Trial|Case|Type|Class|Model|Method|Fig|Figure|Tab|Table|Eq|Equation|Sec|Section|Chapter|Appendix|Theorem|Lemma|Algorithm|Example|Experiment|Layer|Block|Rank|Order|Version)[-._]?\d/i
function modelNames(text: string) {
  return text.split(dataOrMarker).filter(w => /^[A-Za-z]/.test(w) && /\d/.test(w) &&
    (/[A-Z].*[A-Z]/.test(w) || (/^[A-Z][a-z]{2,}[._-]?\d/.test(w) && !translatableLabel.test(w))))
    .sort().join('|')
}

// With a space before the version, a capitalized word could also be a
// translatable label or an acronym before a score. Require evidence of an
// actual substitution, e.g. "InternVL 2.5" becoming "Other 2.5".
const nameVersion = /(?<![A-Za-z0-9_.-])([A-Z][A-Za-z]+)[~ \t]+([vV]?\d+(?:\.\d+)*)(?![A-Za-z0-9])/g
function changedVersion(source: string, target: string) {
  const original = [...source.matchAll(nameVersion)].filter(m => !translatableLabel.test(m[1] + m[2]))
  if (!original.length) return false
  const given = [...target.matchAll(nameVersion)]
  const missing = original.filter(m => {
    const i = given.findIndex(t => t[1] === m[1] && t[2] === m[2])
    if (i < 0) return true
    given.splice(i, 1)
    return false
  })
  return missing.some(m => given.some(t => t[2] === m[2]))
}

// A short code such as A100 or a lowercase product like gpt-4o can be
// mistaken for an ordinary word. Check explicit replacement, preserving
// plurals such as "A100s" and allowing ordinary labels to be localized.
const productCode = /(?<![A-Za-z0-9_.-])([A-Za-z]{2,20}[-_]|[A-Z](?=\d{2}))(\d+(?:\.\d+)*[a-zA-Z]*)(?![A-Za-z0-9])/g
function substitutedCode(source: string, target: string) {
  const codes = (text: string) => [...text.matchAll(productCode)].filter(m => !translatableLabel.test(m[0]))
    .map(([, name, version]) => ({ name: name.toLowerCase(), version: version.replace(/^(\d+)s$/, '$1') }))
  const a = codes(source)
  if (!a.length) return false
  const b = codes(target)
  return a.some(x => b.some(y => x.version === y.version) && !b.some(y => x.version === y.version && x.name === y.name))
}

// Only opposites explicitly present in the translation are actionable.
// A glossary, an abbreviation or an omitted term alone cannot prove a swap.
const distinctTerms = [
  [/\b(?:GPUs?|graphics processing units?)\b|图形处理(?:器|单元)/i, /\b(?:CPUs?|central processing units?)\b|中央处理(?:器|单元)/i, /\bTPUs?\b|张量处理器/i],
  [/\bencoders?\b|编码器/i, /\bdecoders?\b|解码器/i],
  [/\bprecision\b|精确率|查准率/i, /\b(?:recall|true positive rate)\b|召回率|查全率/i],
  [/\btrue positives?\b|真阳性/i, /\bfalse positives?\b|假阳性/i,
    /\btrue negatives?\b|真阴性/i, /\bfalse negatives?\b|假阴性/i],
  [/\btrain(?:ing)? (?:data|splits?|(?:data)?sets?)\b|训练(?:集|数据)/i,
    /\btest (?:data|splits?|(?:data)?sets?)\b|测试(?:集|数据)/i,
    /\bvalidation (?:data|splits?|(?:data)?sets?)\b|验证(?:集|数据)/i],
  [/\bGPT\b/i, /\bBERT\b/i, /\bLlama\b/i, /\bQwen\b/i, /\bDeepSeek\b/i],
]
function changedTerm(source: string, target: string) {
  return oppositeAttention(source, target) || distinctTerms.some(group => {
    const mentioned = group.filter(term => term.test(source))
    return mentioned.length === 1 && !mentioned[0].test(target) && group.some(term => term.test(target))
  })
}

const selfAttention = /\bself[- ]attention\b|自(?:身)?注意(?:力|机制)/i
const crossAttention = /\bcross[- ]attention\b|(?:交叉|跨)注意(?:力|机制)/i
function oppositeAttention(source: string, target: string) {
  if (!/\b(?:self|cross)[- ]attention\b/i.test(source) ||
      /\b(?:non|no|not|without|never|instead|except|avoid|exclude)\b/i.test(source) ||
      /(?:非|无|不|未|除|没|避免|取代|放弃)[^，。；]{0,12}(?:自|交叉|跨)注意/.test(target)) return false
  const self = selfAttention.test(source), cross = crossAttention.test(source)
  return self !== cross && self === crossAttention.test(target) && cross === selfAttention.test(target)
}

// Used by the read-only cache review after checking for legitimate unit
// conversions. Missing a word or rephrasing a comparison is not a conflict.
export function explicitRelationIssue(source: string, target: string) {
  if (reversedOutcomes(source, target)) return '请核对由失败转为成功和由成功转为失败的数量，译文可能把两个方向对调。'
  if (oppositeAttention(source, target)) return '请核对自注意力和交叉注意力，译文可能使用了相反的术语。'
  if (swappedAssignments(source, target)) return '请核对两个数值各自对应的指标或对象，译文可能将二者对调。'
  if (/[<>≤≥=≠]/.test(source) && changedSymbolBound(source, target)) {
    return '请核对变量的比较方向或对应的阈值，译文与原文可能不符。'
  }
}

export function dataProblem(source: string, raw: string, tokens: ProtectedToken[]) {
  return valueProblem(source, raw, tokens) ??
    (modelNames(source) !== modelNames(raw) || changedVersion(source, raw) || substitutedCode(source, raw)
      ? '型号或专有名称被改写，请原样保留'
      : changedTerm(source, raw) ? '关键术语被替换为另一个概念，请核对原文' : undefined)
}
