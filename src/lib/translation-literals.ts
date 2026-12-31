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

const english = /(?<![\w.\/+−–—-])(\d{1,24}(?:\.\d{1,18})?)(?:([kKMBT])|\s+(thousand|million|billion|trillion))(?=[ ~]+(parameters?|tokens?|images?(?!-text)|examples?|samples?|instances?|videos?|caption[s]?|pairs?|documents?|instructions?|observations?|trajectories|episodes?|sentences?|pages?|data|records?|entries|users?|points?|photos?|frames?|questions?|steps?|subsets?|datasets?|items?|texts?|words?|annotations?|(articles?|publicly available data|gradient[- ]calculation steps?|RGB (?:facial )?images?|(?:training|validation|test(?:ing)?) (?:images?|sentences?)|individual images?|(?:(?:Chinese|English)(?:-only)? )?image-text pairs?|short videos?|synthetic captions?|webpages?|descriptions?|iterations?|FLOPs))\b)/g
const chinese = /(?<![\w.．\/+−–—﹣-])(\d{1,24}(?:\.\d{1,18})?)[ \t]*(万亿|千万|百万|亿|万)(?![十百千万亿\d.%％/+\-])/g
const ordinals = 'first second third fourth fifth sixth seventh eighth ninth'.split(' ')
const word = '(' + ordinals.join('|') + ')'
const spokenStages = new RegExp('\\b(?:' + word + ' +and +)?' + word + '[ -]stages?\\b', 'gi')

// Preserve the model's wording, restoring digits only for a complete,
// ordered set of explicit stage labels or competition places.
function numberedLabels(source: string, reply: string) {
  if (!/\d/.test(source) || !/(?:第[一二三四五六七八九]|阶段[一二三四五六七八九])/.test(reply)) return reply
  const en = [...source.matchAll(/(?<![\w./+-])(?:stage[~ -]([1-9])(?![\w/+–—-]|\.\d)|(1st|2nd|3rd|[4-9]th) +places?\b)/gi)]
    .map(m => ({ n: Number(m[1] || m[2][0]), place: !!m[2], written: false, at: m.index! }))
  if (!en.length) return reply
  // A numbered heading can be followed by "from the first stage".
  // Align the entire sequence, retaining the spelled-out references.
  const spoken = [...source.matchAll(spokenStages)]
  if (spoken.length) {
    if (en.some(v => v.place) || spoken.length + en.length > 64) return reply
    for (const m of spoken) {
      for (const word of [m[1], m[2]]) {
        if (word) en.push({ n: ordinals.indexOf(word.toLowerCase()) + 1, place: false, written: true, at: m.index! })
      }
    }
    en.sort((a, b) => a.at - b.at)
  }
  const label = /第([一二三四五六七八九])(阶段|名)|阶段([一二三四五六七八九])(?=$|[的\p{P}\s⟧])/gu
  const zh = [...reply.matchAll(label)]
  if (zh.length !== en.length || !sameMarkers(source, reply)) return reply
  const digits = '零一二三四五六七八九'
  const missing = new Array<number>(10).fill(0)
  for (const [i, m] of zh.entries()) {
    const n = digits.indexOf(m[1] || m[3])
    if ((m[2] === '名') !== en[i].place || n !== en[i].n) return reply
    if (spoken.length && !sameMarkers(source.slice(0, en[i].at), reply.slice(0, m.index))) return reply
    if (!en[i].written) missing[n]++
  }
  const counts = (s: string) => s.replace(/⟦\d+⟧/g, ' ').match(/\d+(?:\.\d+)?/g) ?? []
  const from = counts(source), to = counts(reply)
  for (const [i, n] of missing.entries()) {
    if (n && from.filter(x => x === String(i)).length - to.filter(x => x === String(i)).length !== n) return reply
  }
  let cursor = 0
  return reply.replace(label, (all, a, _, b) => en[cursor++].written ? all : all.replace(a || b, String(digits.indexOf(a || b))))
}

function sameMarkers(source: string, value: string) {
  return source.match(/⟦\d+⟧/g)?.join() === value.match(/⟦\d+⟧/g)?.join()
}

const scaleVerb = /(?:扩展|扩大|拓展|扩充|扩增)(?:至|到)[ \t]*$/
const rateSuffix = /^[\s~]*(?:[/／⁄^]|\bper\b|每)/i
function pairUnit(language = '') {
  const pair = language + '(?:图文|(?:图像|图片)[-－与和—]?文本)'
  return new RegExp('^(?:[个组]?' + pair + '配?对|对' + pair + ')')
}
const contextUnits = new Map<string, RegExp>([
  ['parameter', /^个?参数/], ['subset', /^(?:个|组)?子集/],
  ['image', /^(?:张|幅|个)?(?:配有(?:替代文本|说明文字)的)?(?:图像|图片|照片)/],
  ['publicly available data', /^(?:条|组|份|个)?(?:公开(?:可用|可获取)?|开放)的?数据/],
  ['gradient-calculation step', /^(?:步梯度计算|(?:个)?梯度计算步骤?)/],
  ['rgb image', /^(?:张|幅|个)?RGB\s*(?:图像|图片|照片)/i],
  ['rgb facial image', /^(?:张|幅|个)?RGB\s*(?:人脸|面部)(?:图像|图片|照片)/i],
  ['token', /^(?:个)?(?:词元|标记|令牌|tokens?\b)/i],
  ['sample', /^(?:条|个|份)?样本/], ['example', /^(?:条|个)?(?:示例|样例)/],
  ['training image', /^(?:张|幅|个)?训练(?:集的?)?(?:图像|图片|照片)/],
  ['validation image', /^(?:张|幅|个)?验证(?:集的?)?(?:图像|图片|照片)/],
  ['test image', /^(?:张|幅|个)?测试(?:集的?)?(?:图像|图片|照片)/],
  ['individual image', /^(?:张|幅|个)?(?:独立|单独)(?:图像|图片|照片)/],
  ['sentence', /^(?:条|个)?(?:句子|语句)/], ['article', /^篇?(?:新闻(?:报道|文章)?|文章|报道|论文)/],
  ['training sentence', /^(?:条|个)?训练(?:集的?)?(?:句子|语句)/],
  ['validation sentence', /^(?:条|个)?验证(?:集的?)?(?:句子|语句)/],
  ['test sentence', /^(?:条|个)?测试(?:集的?)?(?:句子|语句)/],
  ['image-text pair', pairUnit()],
  ['chinese image-text pair', pairUnit('中文')], ['english image-text pair', pairUnit('英文')],
  ['chinese-only image-text pair', pairUnit('纯中文')], ['english-only image-text pair', pairUnit('纯英文')],
  ['short video', /^(?:个|段|条)?短视频/],
  ['synthetic caption', /^(?:条|个)?(?:[\u4e00-\u9fff]{1,6}的)?合成(?:描述|图注|字幕)/],
  ['webpage', /^(?:个|张)?网页/], ['description', /^(?:条|个|份)?描述/],
  ['iteration', /^(?:次|轮)?迭代/], ['flop', /^(?:次\s*)?(?:FLOPs?\b|浮点(?:运算|操作))/],
])

// A paragraph can translate 40K to 4万 while retaining e.g. 16K tokens.
// Align every amount in order, including unchanged terms. A number alone,
// a model suffix or an unrelated noun cannot account for a missing count.
function mixedCounts(source: string, reply: string, candidates: RegExpExecArray[], converted: RegExpExecArray[]) {
  if (candidates.length <= converted.length || candidates.length > 64 || !sameMarkers(source, reply)) return
  const original = /(?<![\w.．/+−–—﹣-])\d{1,24}(?:\.\d{1,18})?[kKMBT](?![A-Za-z\d./%％])/g
  const kept = [...reply.matchAll(original)]
  if (kept.length + converted.length !== candidates.length) return
  const scaled = new Set(converted)
  const ordered = [...converted, ...kept].sort((a, b) => a.index - b.index)
  const required = []
  for (const [i, target] of ordered.entries()) {
    const input = candidates[i]
    const prefix = reply.slice(0, target.index)
    if (!sameMarkers(source.slice(0, input.index), prefix)) return
    if (scaled.has(target)) {
      required.push(input)
      continue
    }
    const noun = countNoun(input)
    const tail = reply.slice(target.index + target[0].length).trimStart()
    const term = contextUnits.get(noun)?.exec(tail)?.[0]
    if (input[0] !== target[0] || !term || rateSuffix.test(tail.slice(term.length)) ||
        /(?:\d[,，]|[+＋－−–—﹣\-\/~至到负正])\s*$/.test(prefix)) return
  }
  return required
}

function countNoun(input: RegExpExecArray) {
  return input[4].toLowerCase().replace(/s$/, '').replace(/^testing /, 'test ')
    .replace('gradient calculation', 'gradient-calculation')
}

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
  reply = numberedLabels(source, reply)
  if (!/[亿万]/.test(reply) || !/\d/.test(source)) return reply
  const candidates = [...source.matchAll(english)]
  const to = [...reply.matchAll(chinese)]
  if (!to.length) return reply
  // Prefer the existing, unqualified matches if they already account for
  // every conversion. Additional cases require a matching noun at each
  // quantity, and an explicit verb to distinguish scaling from an interval.
  const plain = candidates.filter(m => !m[5])
  const plainMatch = plain.length === to.length && plain.every((m, i) =>
    key(m[1], scales.get(m[2] || m[3])![0]) === key(to[i][1], scales.get(to[i][2])![0]))
  const from = plainMatch ? plain : mixedCounts(source, reply, candidates, to) ?? candidates
  if (from.length !== to.length) return reply
  const bound = from !== plain || to.some(m => scaleVerb.test(reply.slice(0, m.index)))
  if (bound && !sameMarkers(source, reply)) return reply
  const replacements: string[] = []
  for (const [i, input] of from.entries()) {
    const output = to[i]
    const [exponent, suffix] = scales.get(input[2] || input[3])!
    const canonical = key(input[1], exponent)
    if (!canonical || canonical !== key(output[1], scales.get(output[2])![0])) return reply
    // Never split a thousands group or a sign from its number.
    const ambiguous = /(?:\d[,，]|[+＋－−–—﹣\-\/~至到负正])\s*$/
    const left = source.slice(0, input.index)
    const before = reply.slice(0, output.index)
    if (ambiguous.test(left)) return reply
    if (bound) {
      const noun = countNoun(input)
      const after = reply.slice(output.index! + output[0].length).trimStart()
      if (/(?:\b(?:model|version|negative|minus)|\b[A-Za-z]+\d+)[ ~]*$/i.test(left)) return reply
      const term = contextUnits.get(noun)?.exec(after)?.[0] ??
        (noun === 'iteration' && /迭代[ \t]*$/.test(before) && /^次/.test(after) ? '次' : '')
      const following = source.slice(input.index! + input[0].length).trimStart().slice(input[4].length)
      if (!term || rateSuffix.test(after.slice(term.length)) || rateSuffix.test(following) ||
          /每(?:秒|分钟|小时|天|日|年)\s*$/.test(before)) return reply
      if (ambiguous.test(before) &&
          !(noun === 'parameter' && /(?:^|\s)to[ ~]+$/.test(left) && scaleVerb.test(before))) return reply
    } else if (ambiguous.test(before)) return reply
    replacements.push(input[1] + suffix)
  }
  let i = 0
  return reply.replace(chinese, () => replacements[i++])
}
