// A frequent response to "6 billion parameters" is "60 亿参数". Recover
// the original scale before validating a new completion. Do not relax
// dataProblem for drafts, change user edits, or infer a missing quantity.
const scales = new Map<string, [number, string]>([
  ['k', [3, 'k']], ['K', [3, 'K']], ['thousand', [3, 'k']],
  ['M', [6, 'M']], ['million', [6, 'M']], ['B', [9, 'B']], ['billion', [9, 'B']],
  ['T', [12, 'T']], ['trillion', [12, 'T']],
  ['万', [4, '']], ['百万', [6, '']], ['千万', [7, '']], ['亿', [8, '']], ['万亿', [12, '']],
])

// Compare unsigned exact decimals, including values above Number.MAX_SAFE_INTEGER.
// A rounded result, a different scale, a model suffix, a range or a signed
// amount cannot supply an alias for another number.
function key(number: string, exp: number) {
  const [whole, fraction = ''] = number.split('.')
  const digits = (whole + fraction).replace(/^0+/, '')
  const mantissa = digits.replace(/0+$/, '')
  return mantissa ? mantissa + 'e' + (digits.length - mantissa.length - fraction.length + exp) : ''
}

const english = /(?<![\w.\/+−–—-])(\d{1,24}(?:\.\d{1,18})?)(?:([kKMBT])|\s+(thousand|million|billion|trillion))(?=[ ~]+(?:parameters?|tokens?|images?|examples?|samples?|instances?|videos?|caption[s]?|pairs?|documents?|instructions?|observations?|trajectories|episodes?|sentences?|pages?|data|records?|entries|users?|points?|photos?|frames?|questions?|steps?|subsets?|datasets?|items?|texts?|words?|annotations?)\b)/g
const chinese = /(?<![\w.．\/+−–—﹣-])(\d{1,24}(?:\.\d{1,18})?)[ \t]*(万亿|千万|百万|亿|万)(?![十百千万亿\d.%％/+\-])/g

export function restoreCounts(source: string, reply: string): string {
  if (/\b[1234]D\b/.test(source) && /[一二三四]维/.test(reply)) {
    for (const [i, num] of [...'一二三四'].entries()) {
      const literal = (i + 1) + 'D'
      if (!source.includes(literal)) continue
      const pattern = new RegExp('(?<![\\w.+-])' + literal + '(?!\\w)', 'g')
      const label = new RegExp('(?<![第零一二三四五六七八九十百千万亿\\d])' + num + '维(?!度)', 'g')
      const need = (source.match(pattern)?.length ?? 0) - (reply.match(pattern)?.length ?? 0)
      if (need && need === reply.match(label)?.length) reply = reply.replace(label, literal)
    }
  }
  if (!/[亿万]/.test(reply) || !/\d/.test(source)) return reply
  const from = [...source.matchAll(english)]
  const to = [...reply.matchAll(chinese)]
  if (!from.length || from.length !== to.length) return reply
  const replacements: string[] = []
  for (const [i, input] of from.entries()) {
    const output = to[i]
    const [exponent, suffix] = scales.get(input[2] || input[3])!
    const canonical = key(input[1], exponent)
    if (!canonical || canonical !== key(output[1], scales.get(output[2])![0])) return reply
    // Never split a thousands group or a sign from its number.
    const ambiguous = /(?:\d[,，]|[+−–—﹣\-\/~至到负正])\s*$/
    if (ambiguous.test(source.slice(0, input.index)) || ambiguous.test(reply.slice(0, output.index))) return reply
    replacements.push(input[1] + suffix)
  }
  let i = 0
  return reply.replace(chinese, () => replacements[i++])
}
