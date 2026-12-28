import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveBin } from '../src/lib/latex/compile'
import { prepareSegments } from '../src/lib/latex/segments'
import { createPdfSource } from '../src/lib/pdf-source'
import { indexMark, joinOffsetOperators, joinStackedComparisons, joinUncertainties, joinVariableIndices, legacyMath } from '../src/lib/pdf-source-scripts'

type Row = [number, number, string, number?, string?]
const poppler = { skip: !resolveBin('pdftotext') && '未安装 pdftotext' }
const field = (x: number, y: number, w: number, h: number) => ({ x, y, right: x + w, bottom: y + h })

test('跨行误差按原数值的字框配对，只有单边、重叠或跨栏时不猜测', () => {
  const make = () => [
    { fields: [field(93, 49, 15, 6)], content: ['þ0.3'] },
    { fields: [field(10, 50, 15, 10), field(25, 49, 10, 6)], content: ['23', '+6'] },
    { fields: [field(25, 54, 10, 7), field(61, 50, 4, 10), field(67, 50, 6, 10),
      field(75, 50, 18, 10), field(93, 54, 15, 7)], content: ['−4', 'z', '¼', '1.7', '−0.2'] },
  ]
  const paired = make()
  assert.equal(joinUncertainties(paired, f => f), true)
  assert.deepEqual(paired.map(r => r.content), [[''], ['23⁺⁶₋₄', ''], ['', 'z', '=', '1.7⁺⁰․³₋₀․₂', '']])
  for (const problem of ['missing', 'displaced', 'ambiguous', 'baseline', 'two bases', 'operator']) {
    const rows = make()
    if (problem === 'missing') rows.shift()
    if (problem === 'displaced') rows[0].fields[0] = field(290, 49, 15, 6)
    if (problem === 'ambiguous') rows.push(structuredClone(rows[0]))
    if (problem === 'baseline') rows[0].fields[0] = field(93, 50, 15, 10)
    if (problem === 'two bases') rows.push({ fields: [field(75, 50, 18, 10)], content: ['1.7'] })
    if (problem === 'operator') rows.splice(1, 0, { fields: [field(51, 50, 5, 10)], content: ['='] })
    assert.equal(joinUncertainties(rows, f => f), false)
    assert.deepEqual(rows.find(r => r.content.includes('z'))!.content.slice(1), ['z', '¼', '1.7', '−0.2'])
  }
})

test('旧符号字体只处理有明确运算对象的字形，保留自然语言、分数与等式', () => {
  assert.equal(legacyMath('H₀ ¼ 72 km=s and B1234þ12, Y ¼ X + hðtÞ'), 'H₀ = 72 km/s and B1234+12, Y = X + h(t)')
  const ordinary = 'We used 1 ¼ units, a ¼ share, m=c and a=b. Þór wrote þetta.'
  assert.equal(legacyMath(ordinary), ordinary)
})

// Courier has a predictable six-point advance. The second font models
// a mathematical minus whose bounding box extends below the baseline,
// even though the minus and number form one raised, narrow word.
function sciencePage(rows: Row[], rotation = 0) {
  const cmap = [
    '/CIDInit /ProcSet findresource begin 12 dict begin begincmap',
    '/CMapType 2 def 1 begincodespacerange <00> <ff> endcodespacerange',
    '1 beginbfrange <30> <39> <0030> endbfrange',
    '2 beginbfchar <2d> <2212> <2e> <' + 'D835DC34'.repeat(16) + '> endbfchar',
    'endcmap CMapName currentdict /CMap defineresource pop end end',
  ].join('\n')
  const crop = rotation ? [23, 55, 589, 757] : [0, 0, 612, 792]
  const [left, bottom, right, top] = crop
  const matrix = (x: number, y: number) => rotation === 90 ? [0, 1, -1, 0, left + y, bottom + x] :
    rotation === 180 ? [-1, 0, 0, -1, right - x, bottom + y] :
    rotation === 270 ? [0, -1, 1, 0, right - y, top - x] : [1, 0, 0, 1, left + x, top - y]
  const body = rows.map(([x, y, text, size = 10, font = 'F']) =>
    'BT /' + font + ' ' + size + ' Tf ' + (font === 'Z' && text.length > 50 ? '20' : '100') + ' Tz ' +
    matrix(x, y).join(' ') + ' Tm <' +
    Buffer.from(text, 'latin1').toString('hex') + '> Tj ET').join('\n')
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /CropBox [' + crop.join(' ') + '] /Rotate ' +
      rotation + ' /Resources << /Font << ' +
      '/F << /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >> ' +
      '/Z << /Type /Font /Subtype /Type1 /BaseFont /TestMinus /Encoding /WinAnsiEncoding ' +
      '/FirstChar 45 /LastChar 57 /Widths [' + '570 '.repeat(13) + '] /FontDescriptor << ' +
      '/Type /FontDescriptor /FontName /TestMinus /Flags 32 /FontBBox [0 -330 1000 1130] ' +
      '/ItalicAngle 0 /Ascent 1130 /Descent -330 /CapHeight 900 /StemV 80 >> /ToUnicode 5 0 R >> ' +
      '>> >> /Contents 4 0 R >>',
    '<< /Length ' + body.length + ' >>\nstream\n' + body + '\nendstream',
    '<< /Length ' + cmap.length + ' >>\nstream\n' + cmap + '\nendstream',
  ]
  let out = '%PDF-1.4\n'
  const offsets = objects.map((obj, i) => {
    const start = out.length
    out += (i + 1) + ' 0 obj\n' + obj + '\nendobj\n'
    return String(start).padStart(10, '0') + ' 00000 n \n'
  })
  return Buffer.from(out + 'xref\n0 6\n0000000000 65535 f \n' + offsets.join('') +
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + out.length + '\n%%EOF\n', 'ascii')
}

async function extract(t: TestContext, data: Row[], angle = 0) {
  const root = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(root, 'arxiv-pdf-numbers-'))
  t.after(async () => {
    if (path.dirname(dir) === root && path.basename(dir).startsWith('arxiv-pdf-numbers-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const input = sciencePage(data, angle)
  const stats = await createPdfSource(input, dir)
  assert.deepEqual(input, await fs.readFile(path.join(dir, 'original.pdf')))
  const tex = await fs.readFile(path.join(dir, 'main.tex'), 'utf8')
  const rows = prepareSegments(new Map([['main.tex', tex]]), [], { id: 'local' }, 'main.tex').get('main.tex')!
  const math = rows.flatMap(row => row.tokens).filter(t => t.kind === 'math').map(t => t.raw)
  return { tex, math, stats }
}

test('紧贴变量并低于字基线的短下标不进入模型，行内正文仍可翻译', poppler, async t => {
  const data: Row[] = [
    [56, 80, 'On the Numerical Evaluation of Derivatives', 15], [56, 122, 'Abstract', 13],
    [56, 144, 'We report the following results for each independent experiment.'],
  ]
  for (const [i, [value, index]] of [['N', 'eff'], ['u', 'xx'], ['x', 'i'], ['A', 'L'],
    ['(x', '1'], ['uu', 'x'], ['x', 'i+1'], ['x', '1:T'], ['x', 't-1']].entries()) {
    const left = 'The next estimate is ' + value
    const y = 158 + 15 * i
    const x = 56 + left.length * 6
    data.push([56, y, left], [x, y + 2, index, 7], [x + 4.2 * index.length + 3, y, 'for this example.'])
  }
  data.push([56, 312, 'Here we leave the letters x i on the same baseline.'])
  const { tex, math } = await extract(t, data)
  for (const item of ['N_{eff}', 'u_{xx}', 'x_{i}', 'A_{L}', 'x_{1}', 'uu_{x}', 'x_{i+1}', 'x_{1:T}', 'x_{t-1}']) {
    assert.ok(math.includes('\\(' + item + '\\)'), item + ' ' + math.join(' '))
  }
  assert.ok(tex.includes('letters x i on the same baseline.'))
  assert.ok(!tex.includes(indexMark))
})

test('旧数学字体错位的大运算符仅在有唯一紧邻的下标时恢复，普通首字母保持原样', () => {
  const sub = field(40, 55.7, 3, 6)
  const sum = () => ({ fields: [field(30.1, 50, 9.9, 6), field(44, 40, 12, 9)], content: ['P', 'with'] })
  const mark = () => ({ fields: [sub, field(44, 51, 4, 9)], content: ['i', 'x'] })
  const good = [sum(), mark()]
  joinOffsetOperators(good, f => f)
  assert.deepEqual(good.map(r => r.content), [['', 'with'], ['∑' + indexMark + 'i' + indexMark, 'x']])
  const mass = [sum(), { fields: [field(42, 51, 8, 10.4), field(50, 53.2, 3, 9)], content: ['m', 'ν'] }]
  joinOffsetOperators(mass, f => f)
  assert.deepEqual(mass[1].content, ['∑m' + indexMark + 'ν' + indexMark, ''])
  for (const rows of [[sum(), mark(), mark()], [sum(), sum(), mark()], [sum(), mark()],
    [sum(), { fields: [field(40, 48, 3, 6)], content: ['i'] }]]) {
    if (rows.length === 2 && rows[1].content.length === 2) rows[0].fields[0] = field(35, 50, 5, 6)
    const before = structuredClone(rows)
    joinOffsetOperators(rows, f => f)
    assert.deepEqual(rows, before)
  }
})

test('叠放的比较符保留末行的数值，分开的近似号和多义叠字不修改', () => {
  const first = { fields: [field(100, 200, 6, 11)], content: ['<'] }
  const lower = { fields: [field(100, 206, 6, 8), field(109, 204, 16, 9)], content: ['∼', '100.'] }
  for (const defect of ['none', 'far', 'adjacent', 'duplicate', 'another column']) {
    const rows = structuredClone([first, lower])
    if (defect === 'far') rows[1].fields[0] = field(100, 214, 6, 8)
    if (defect === 'adjacent') rows[1].fields[0] = field(108, 206, 6, 8)
    if (defect === 'duplicate') rows.unshift(structuredClone(first))
    if (defect === 'another column') rows[1].fields[1] = field(320, 204, 16, 9)
    const before = structuredClone(rows)
    joinStackedComparisons(rows, f => f)
    if (defect === 'none') assert.deepEqual(rows.map(r => r.content), [['≲ 100.'], ['', '']])
    else assert.deepEqual(rows, before)
  }
})

test('区间下标的末位负号只合并紧邻并且处于相同下沉位置的字框', () => {
  const lowered = field(36, 54, 13, 7)
  const range = (sign: string, box: ReturnType<typeof field>) => {
    const words = ['L', '1:T', sign]
    joinVariableIndices(words, i => [field(30, 50, 6, 10), lowered, box][i])
    return words
  }
  assert.deepEqual(range('−1', field(50, 54, 9, 12)), ['L' + indexMark + '1:T-1' + indexMark, '', ''])
  for (const words of [range('−1', field(50, 50, 9, 10)), range('−1', field(54, 54, 9, 12)),
    range('−1', field(48, 54, 9, 12)), range('−i', field(50, 54, 9, 12))]) {
    assert.equal(words[0], 'L' + indexMark + '1:T' + indexMark)
    assert.ok(words[2])
  }
})

test('重复测量区间可跨行，保留中间数值并保护每组标签，拒绝跨栏取值', poppler, async t => {
  const { tex, math } = await extract(t, [
    [56, 80, 'Measurements on Multiple Channels', 15], [56, 120, 'Abstract', 13],
    [56, 142, 'We report new observations at four different spatial resolutions.'],
    [56, 156, 'Our observations use distinct ranges: 10 × 10 (n = 2\x9611); 12 × 12 (n = 5\x96'],
    [56, 170, '18); 12 × 15 (n = 5\x9620); and 15 × 15 (n = 6\x96'],
    [56, 184, '23). The second set uses a different choice of parameters,'],
    [56, 198, 'including these measurements: 20 × 20 (n = 4\x9612); 21 × 22'],
    [56, 212, '(n = 4\x9613); 22 × 24 (n = 3\x9614); and 24 × 24 (n = 2\x96'],
    [56, 226, '15). The results remain stable under the proposed assumptions.'],
    [56, 265, 'We give a further group of results: 11 × 11 (n = 4\x96'],
    [330, 279, '99). In other experiments we test a new hypothesis.'],
  ])
  const expected = [[10, 10, 2, 11], [12, 12, 5, 18], [12, 15, 5, 20], [15, 15, 6, 23],
    [20, 20, 4, 12], [21, 22, 4, 13], [22, 24, 3, 14], [24, 24, 2, 15]]
  assert.deepEqual(math.filter(t => t.includes('\\text{--}')),
    expected.map(([a, b, l, r]) => '\\(' + a + '\\times ' + b + '\\;(n=' + l + '\\text{--}' + r + ')\\)'), tex)
  assert.doesNotMatch(tex, /4\\text\{--\}99/)
  assert.ok(tex.includes('The second set uses'))
})

test('独立的公式残片不应作为章节标题，带下标的真正标题及相邻正文仍在', poppler, async t => {
  const data: Row[] = [
    [56, 80, 'On the Properties of Transition Probabilities', 15], [56, 122, 'Abstract', 13],
    [56, 145, 'We report the following results for each independent experiment.'],
    [56, 158, 'This work studies the stability of the proposed training process.'],
    [56, 196, '3.2 Reverse process and L', 12], [236, 198.4, '1:T-1', 8.4],
    [56, 220, 'First we describe the objective used for the following experiments.'],
    [110, 250, 'exp(sim(f (x', 12], [196.4, 252.4, 'i', 8.4],
    [205, 250, '), f (x', 12], [255.4, 252.4, 'j', 8.4], [264, 250, ')))', 12],
    [56, 279, 'We evaluate the proposed model for different choices of the input.'],
    [56, 292, 'Our results agree with earlier predictions on the same benchmark.'],
  ]
  const { tex } = await extract(t, data)
  assert.ok(tex.includes('3.2 Reverse process and \\(L_{1:T-1}\\)'), tex)
  assert.ok(tex.includes('We evaluate the proposed model'))
  assert.ok(!tex.includes('\\subsection*{exp(sim('), tex)
})

test('不凭相邻字母猜测下标，排除同字号、上标、隔开的列和输入的命令', () => {
  const pair = (base: string, mark: string, start = 36, y = 54, h = 7) => {
    const words = [base, mark]
    joinVariableIndices(words, i => i ? field(start, y, 4.2 * mark.length, h) : field(30, 50, 6, 10))
    return words
  }
  assert.deepEqual(pair('β', 'ij'), ['β' + indexMark + 'ij' + indexMark, ''])
  assert.deepEqual(pair('(λ', '1'), ['(λ₁', ''])
  for (const item of [pair('A', 'L', 36, 51.5), pair('N', 'eff', 40), pair('x', 'i', 36, 46),
    pair('u', 'xx', 36, 54, 9), pair('z', 'e', 33)]) assert.ok(item[1])
  for (const text of ['_i', '\\a', 'i}', '+1', 'tagged', 'α', 'i 3', 'x\\', indexMark]) {
    assert.deepEqual(pair('x', text), ['x', text])
  }
})

test('提取误差、数量级、单位、负数和变量下标后整组保护，减法仍是减法', poppler, async t => {
  const { tex, math } = await extract(t, [
    [56, 80, 'A Controlled Test of Physical Measurements', 15], [56, 122, 'Abstract', 13],
    [56, 144, 'We compare the following measurements in several matched simulations.'],
    [56, 158, 'The mass is 20'], [140, 154.5, '+6', 7], [140, 160, '-4', 7], [152, 158, ' kg for our first source.'],
    [56, 173, 'The rate is x'], [134, 175, '1', 7], [142, 173, ' and the slope is h'],
    [256, 169.5, '2', 7], [265, 173, ' in the second estimate.'],
    [56, 187, 'We then select 5.3 Mpc'], [188, 184.5, '-1', 7], [198, 187, ' for the observed distance.'],
    [56, 201, 'The ordinary difference 10 - 2 = 8 stays on the baseline.'],
    [56, 215, 'The powers are 10'], [158, 211.5, '9', 7], [166, 215, '-10'],
    [184, 211.5, '10', 7], [193, 215, ' over a large range.'],
    [56, 231, 'The error was 6.7 · 10'], [188, 231, '-4', 7, 'Z'], [202, 231, ' during the trial.'],
    [56, 245, 'The change was x ='], [170, 245, '-7', 7, 'Z'], [183, 245, ' over the same interval.'],
    [56, 259, 'The baseline subtraction 10'], [219, 259, '-4', 7, 'Z'], [233, 259, ' gives six.'],
  ])
  for (const raw of ['20^{+6}_{-4}', 'x_{1}', 'h^{2}', '{}^{-1}', '10^{9}', '10^{10}', '10^{-4}', '-7']) {
    assert.ok(math.includes('\\(' + raw + '\\)'), '缺少数学标记 ' + raw)
  }
  assert.ok(tex.includes('The ordinary difference 10 - 2 = 8'))
  assert.ok(tex.includes('The baseline subtraction 10 \\(-\\)4 gives six.'))
  assert.ok(tex.includes('The mass is \\(20^{+6}_{-4}\\) kg for our first source.'))
})

test('等号后跨行的数值集合和误差续句完整保留，不把错位数字或孤立表格当成参数', poppler, async t => {
  const { tex, math } = await extract(t, [
    [56, 70, 'A Study of Coordinate Measurements', 14], [56, 112, 'Abstract', 13],
    [56, 144, 'We include the following pairs for the selected events ='],
    [56, 155, '{(2, 5), (3, 7), (4, 9), (6, 7), (9, 10), (11, 14),'],
    [56, 166, '(12, 15)}. We evaluate these events in separate runs.'],
    [56, 196, 'For comparison we use the following ratios q ='],
    [56, 207, '{0.75, 1, 1.5, 4, 9, 12, 13, 27} from bottom to'],
    [56, 218, 'top in each plot.'],
    [56, 247, 'The reported measurement was [507 ± 1.4(stat.) ±'],
    [56, 258, '1.8(sys, )] s in our pilot experiment of the previous year.'],
    [56, 284, 'The values {1, 22, 3 4} cannot be assumed to form valid sets.'],
    [56, 305, '{(52, 11), (32, 12), (43, 99)}'],
  ])
  assert.deepEqual(math.filter(m => m.startsWith('\\(\\{')).map(m => m.replaceAll('\\allowbreak{}', '')), [
    '\\(\\{(2,5),(3,7),(4,9),(6,7),(9,10),(11,14),(12,15)\\}\\)',
    '\\(\\{0.75,1,1.5,4,9,12,13,27\\}\\)',
  ])
  assert.ok(tex.includes('1.4(stat.) \\(\\pm\\) 1.8(sys, )] s in our pilot'))
  assert.ok(tex.includes('\\{1, 22, 3 4\\}'))
  assert.doesNotMatch(tex, /52, 11|43,99/)
})

test('长数学字母序列在分段边界保留完整码点', poppler, async t => {
  const { tex } = await extract(t, [
    [56, 110, 'Abstract', 12], [56, 145, 'We introduce the following sampled variable as an example.'],
    [56, 157, 'We introduce the parameter'], [218, 157, '0' + '.'.repeat(75), 9, 'Z'],
    [304, 157, 'for this next experiment.'], [56, 169, 'The discussion explains all of these results.'],
  ])
  // Each custom glyph maps to sixteen non-BMP mathematical italic A's.
  assert.equal(tex.match(/\\mathit\{A\}/g)?.length, 75 * 16)
  assert.doesNotMatch(tex, /符号见原页|�/)
  assert.ok(tex.includes('for this next experiment.'))
})

test('正文分段边界不切断含空格的坐标集合', poppler, async t => {
  const { math } = await extract(t, [
    [56, 92, 'Abstract', 12],
    ...Array.from({ length: 24 }, (_, i): Row => [56, 135 + i * 11, 'measure '.repeat(8).trim()]),
    [56, 399, 'the following coordinates belong to q ='],
    [56, 410, '{(2,3), (4,6), (5,7), (6,11), (8,19), (20,21)} with all data available.'],
  ])
  assert.ok(math.some(s => s.startsWith('\\(\\{(2,3),') && s.endsWith('(20,21)\\}\\)')))
})

test('带式号的分式不把分母误读成答案，紧邻的完整句子和等式仍可译', poppler, async t => {
  const { tex } = await extract(t, [
    [56, 82, 'Abstract', 12],
    [56, 148, 'We explain the following value using the same balance of measured densities:'],
    [275, 160, 'm n'], [248, 166, 'F ='], [303, 166, '.'], [476, 166, '(4)'], [275, 172, '120'],
    [56, 184, 'The subsequent measurement uses the same material and initial conditions.'],
    [56, 196, 'Our method works when F = 14 for several types of fluids.'],
  ])
  assert.ok(tex.includes('densities: \\nolinkurl{〔公式见原页〕}'))
  assert.doesNotMatch(tex, /F = 120|m n F|\(4\)/)
  assert.ok(tex.includes('The subsequent measurement'))
  assert.ok(tex.includes('F = 14 for several types of fluids.'))
})

test('尺寸说明末尾匹配页脚的注号不绑定为边长的乘方，独立变量的同号乘方保留', poppler, async t => {
  const { tex } = await extract(t, [
    [50, 110, 'Abstract', 12],
    [50, 136, 'The first window has the same size as M × M'], [308, 132.5, '4', 7],
    [313, 136, '. The counts are comparable.'],
    [50, 148, 'The corresponding area is M'], [212, 144.5, '4', 7], [218, 148, '. The area remains stable.'],
    [50, 698.4, '4', 6.7], [54.12, 700, 'Additional cells are inserted where no pixels are available.', 8],
    [50, 710, 'Our reported results do not include any additional cells.', 8],
  ])
  assert.ok(tex.includes('size as M \\(\\times\\) M \\({}^{4}\\)'))
  assert.ok(tex.includes('area is \\(M^{4}\\)'))
})

test('并入正文的左右窄栏图注各自接续断词，普通文内图号保持原位', poppler, async t => {
  for (const mirrored of [false, true]) {
    const x = mirrored ? 172 : 62
    const side = mirrored ? 62 : 346
    const { tex } = await extract(t, [
      [50, 105, '1. Controlled experiments', 13],
      [x, 142, 'We consider an experiment in the first cohort.'],
      [x, 153, 'Using this approach we only need the standard'], [side, 151.3, 'Figure 3: We com-'],
      [x, 164, 'input parameters before calculating the inter-'], [side, 162.3, 'pare two cohorts.'],
      [x, 175, 'mediate results from the independent controls.'],
      [x, 186, 'We repeat this procedure for the second study.'],
      [62, 220, 'The effect is shown in Figure 8. The example is unchanged.'],
    ])
    assert.ok(tex.includes('the standard input parameters before calculating the intermediate results'))
    assert.ok(tex.includes('Figure 3: We compare two cohorts.'))
    assert.equal(tex.match(/Figure 3:/g)?.length, 1)
    assert.ok(tex.includes('shown in Figure 8. The example is unchanged.'))
  }
})

test('旋转及裁边后先读左右两栏，再读跨栏图注和下半页双栏', poppler, async t => {
  for (const angle of [0, 90, 180, 270]) {
    const right = angle % 180 ? 363 : 295
    const { tex, stats } = await extract(t, [
      [35, 42, 'An Article About Comparing Rendered Pages', 13],
      [right, 85, 'Eastern groups receive the treatment.'], [35, 85, 'Western groups include the baseline.'],
      [35, 120, 'We describe the first observations.'], [right, 120, 'We record the second observations.'],
      [35, 190, 'Figure 2: We compare all samples and their distributions across both columns.'],
      [right, 236, 'Delta is the response after treatment.'], [35, 236, 'Gamma denotes the first parameter.'],
      [35, 290, 'We use the same convention below.'], [right, 290, 'The second measurement follows here.'],
    ], angle)
    assert.match(tex, /Western[^]*first observations[^]*Eastern[^]*second observations[^]*Figure 2:[^]*Gamma[^]*same convention[^]*Delta[^]*second measurement/)
    if (stats.orientation !== 'unknown') assert.equal(tex.includes('\\readerWideStart{'), angle % 180 !== 0)
  }
})
