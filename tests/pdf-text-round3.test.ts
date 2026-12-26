import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveBin } from '../src/lib/latex/compile'
import { createPdfSource } from '../src/lib/pdf-source'
import { prepareSegments } from '../src/lib/latex/segments'

const poppler = { skip: !resolveBin('pdftotext') && '未安装 pdftotext' }
type Row = [number, number, string, number?]

// Local WinAnsi pages exercise the actual Poppler word bounding boxes,
// including signs, short labels, arbitrary draw order and narrow columns.
function pdf(pages: Row[][]) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count ' + pages.length + ' /Kids [' + pages.map((_, i) => (4 + 2 * i) + ' 0 R').join(' ') + '] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ]
  for (const rows of pages) {
    // A tall inline X and a zero-width negation slash encoded as "6"
    // reproduce the word boxes of old TeX symbol fonts without a font file.
    const mathFont = rows.some(([, , text]) => /[\x02\x03]/.test(text))
      ? '/Z << /Type /Font /Subtype /Type1 /BaseFont /TestSymbol /Encoding /WinAnsiEncoding ' +
        '/FirstChar 54 /LastChar 88 /Widths [0 ' + '600 '.repeat(34) + '] /FontDescriptor << ' +
        '/Type /FontDescriptor /FontName /TestSymbol /Flags 32 /FontBBox [0 -900 1000 900] ' +
        '/ItalicAngle 0 /Ascent 900 /Descent -900 /CapHeight 900 /StemV 80 >> >>'
      : ''
    // Draw indices as displaced ordinary digits. No superscript or
    // subscript characters are present in the PDF text layer.
    const special: Record<string, string> = {
      '\x02': '/Z 10 Tf (X)', '\x03': '/Z 10 Tf (6)',
      α: '/G 7.5 Tf (a)', β: '/G 7.5 Tf (b)', γ: '/G 7.5 Tf (g)',
      '₁': '/F 7 Tf -2 Ts (1)', '₂': '/F 7 Tf -2 Ts (2)', '²': '/F 7 Tf 3.5 Ts (2)',
      '⁻¹⁰': '/F 7 Tf 3.5 Ts (-10)', '⁻¹': '/F 7 Tf 3.5 Ts (-1)', '⁴․⁵': '/F 7 Tf 3.5 Ts (4.5)',
    }
    const data = rows.map(([x, y, text, size = 10]) =>
      'BT /F ' + size + ' Tf ' + x + ' ' + (792 - y) + ' Td ' +
      text.split(/([\x02\x03αβγ₁₂²]|⁻¹⁰|⁻¹|⁴․⁵)/).map(run => Object.hasOwn(special, run)
        ? special[run] + ' Tj 0 Ts /F ' + size + ' Tf'
        : '<' + Buffer.from(run, 'latin1').toString('hex') + '> Tj').join(' ') + ' ET').join('\n')
    const symbol = '/G << /Type /Font /Subtype /Type1 /BaseFont /Symbol >>'
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F 3 0 R ' +
      mathFont + ' ' + symbol + ' >> >> /Contents ' +
      (objects.length + 2) + ' 0 R >>', '<< /Length ' + data.length + ' >>\nstream\n' + data + '\nendstream')
  }
  if (pages.some(rows => rows.some(row => row[2].includes('\x01')))) {
    const cmap = [
      '/CIDInit /ProcSet findresource begin 12 dict begin begincmap',
      '/CMapType 2 def 1 begincodespacerange <00> <ff> endcodespacerange',
      '1 beginbfrange <20> <7e> <0020> endbfrange',
      '1 beginbfchar <01> <210e> endbfchar',
      'endcmap CMapName currentdict /CMap defineresource pop end end',
    ].join('\n')
    objects[2] = objects[2].replace(' >>', ' /ToUnicode ' + (objects.length + 1) + ' 0 R >>')
    objects.push('<< /Length ' + cmap.length + ' >>\nstream\n' + cmap + '\nendstream')
  }
  let out = '%PDF-1.4\n'
  const offsets = objects.map((body, i) => {
    const start = out.length
    out += (i + 1) + ' 0 obj\n' + body + '\nendobj\n'
    return String(start).padStart(10, '0') + ' 00000 n \n'
  })
  const n = objects.length + 1
  return Buffer.from(out + 'xref\n0 ' + n + '\n0000000000 65535 f \n' + offsets.join('') +
    'trailer\n<< /Size ' + n + ' /Root 1 0 R >>\nstartxref\n' + out.length + '\n%%EOF\n', 'ascii')
}

async function extract(t: TestContext, pages: Row[][]) {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-pdf-text-'))
  t.after(async () => {
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-pdf-text-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const original = pdf(pages)
  const stats = await createPdfSource(original, dir)
  assert.deepEqual(await fs.readFile(path.join(dir, 'original.pdf')), original)
  const tex = await fs.readFile(path.join(dir, 'main.tex'), 'utf8')
  assert.equal(tex.match(/\\includegraphics\[page=/g)?.length, pages.length)
  return { tex, stats }
}

test('原页模式保留摘要测量值、张量形状与检索指标，过滤邮箱和纯数字行', poppler, async t => {
  const { tex } = await extract(t, [[
    [56, 85, 'A Study of Compact Predictions', 17],
    [56, 135, 'Contact the authors at {one,two}@example.org for further information.'],
    [56, 180, 'Abstract', 12],
    [56, 199, 'We present the following measurements for our latest model.'],
    [56, 211, 'The estimated rate is 67.4 ± 0.5, and confidence is 0.315 ± 0.007 with error 0.811 ± 0.006.'],
    [56, 223, 'Our final prediction is a 7 × 7 × 30 tensor.'],
    [56, 264, 'Table 4: The comparison of ranking models at different scales.'],
    [56, 276, 'We report NDCG@10 and Recall@k together with mAP@0.5.'],
    [56, 314, 'Score 0.011 0.922 0.733 0.834'],
    [56, 346, 'a = sin(x) + tan(x) = cos(y)'],
  ]])
  assert.match(tex, /67\.4 \\\(\\pm\\\) 0\.5.*0\.315.*0\.811/)
  assert.match(tex, /7 \\\(\\times\\\) 7 \\\(\\times\\\) 30 tensor/)
  assert.match(tex, /Table 4.*ranking models[\s\S]*NDCG@10.*Recall@k.*mAP@0\.5/)
  assert.doesNotMatch(tex, /example\.org|0\.922|sin\(x\)/)
  const rows = prepareSegments(new Map([['main.tex', tex]]), [], { id: 'local' }, 'main.tex').get('main.tex')!
  assert.equal(rows.flatMap(row => row.tokens).filter(tok => tok.kind === 'math' && /\\(?:times|pm)/.test(tok.raw)).length, 5)
})

test('参考文献之后的附录分栏、异块字母标题和致谢仍按正文顺序提取', poppler, async t => {
  const { tex, stats } = await extract(t, [
    [[54, 130, 'The initial experiments establish the main conclusion.'],
      [54, 270, 'References', 13],
      [54, 291, 'An irrelevant bibliographic entry is listed here.']],
    [[330, 95, 'B', 9], [346, 95, 'SORTING AND TRAINING', 9],
      [330, 117, 'The right column covers the training schedule.'],
      [54, 190, 'A', 9], [70, 190, 'DETAILS OF THE COMPUTATION', 9],
      [54, 212, 'The left column explains all of the gradients.'],
      [54, 224, 'This derivation should precede the next section.']],
    [[54, 134, 'References', 13],
      [54, 150, 'Another unrelated reference entry is listed here.'],
      [54, 220, 'Acknowledgements'],
      [54, 239, 'We thank the reviewers for helpful comments.']],
  ])
  assert.equal(stats.textPages, 3)
  assert.match(tex, /A DETAILS OF THE COMPUTATION[\s\S]*left column[\s\S]*B SORTING AND TRAINING[\s\S]*right column/)
  assert.match(tex, /\\subsection\*\{Acknowledgements\}[\s\S]*We thank the reviewers/)
  assert.doesNotMatch(tex, /irrelevant bibliographic|unrelated reference/)
})

test('重复页眉页脚可过滤，页顶只改变测量值的正常正文应保留', poppler, async t => {
  const { tex } = await extract(t, [1, 2].map((n): Row[] => [
    [56, 32, 'Proceedings of the reading workshop ' + n],
    [56, 68, 'Our validation accuracy reaches 9' + n + '.4% on the final dataset.'],
    [56, 123, 'The main experiment compares several related approaches.'],
    [56, 765, 'The official proceedings of the workshop Page ' + n + ' of 2'],
  ]))
  assert.match(tex, /91\.4\\%[\s\S]*92\.4\\%/)
  assert.doesNotMatch(tex, /workshop/)
})

test('独立伪代码留在原页，其说明及正文中的条件句仍保留', poppler, async t => {
  const { tex } = await extract(t, [[
    [55, 106, 'The next algorithm explains the training procedure.'],
    [55, 122, 'If the score improves then the result is accepted.'],
    [55, 153, 'while the training process continues do'],
    [55, 165, 'if the score reaches the target then'],
    [55, 177, 'UpdateParameters()'],
    [55, 189, 'end if'],
    [55, 201, 'end while'],
    [55, 232, 'This procedure finishes in a bounded number of iterations.'],
  ]])
  assert.match(tex, /next algorithm[\s\S]*score improves[\s\S]*bounded number/)
  assert.doesNotMatch(tex, /UpdateParameters|training process continues|score reaches the target/)
})

test('文献后的独立图版、续行和表题可读，后续文献条目仍留在原页', poppler, async t => {
  const { tex, stats } = await extract(t, [
    [[60, 100, 'References', 14],
      [60, 140, '[1] The first cited article is listed here.']],
    [[60, 510, 'Fig. 1.\x97 The observed temperature agrees with the prediction.'],
      [60, 545, 'The shaded area gives the uncertainty in the final estimate.']],
    [[60, 150, '[2] The subsequent citation should stay in the bibliography.'],
      [60, 680, 'Figure 2: A comparison of the measured spectra.']],
    [[60, 190, 'Table IV. Further measurements of the temperature distribution.']],
    [[60, 120, 'The final bibliographic entry should not be translated.']],
  ])
  assert.equal(stats.textPages, 3)
  assert.match(tex, /Fig\. 1\.— The observed temperature[\s\S]*shaded area[\s\S]*Figure 2:[\s\S]*Table IV\./)
  assert.doesNotMatch(tex, /first cited|subsequent citation|final bibliographic/)
})

test('摘要换行中的连续误差数据可以恢复，孤立矩阵仍在原页', poppler, async t => {
  const { tex } = await extract(t, [[
    [55, 128, 'Abstract', 13],
    [55, 149, 'Our main observations give the following estimates for this model:'],
    [55, 161, 'a = 0.41 ± 0.03, b = 0.14 ± 0.02, c = 0.33 ± 0.01.'],
    [55, 173, 'The estimates agree with all the earlier observations.'],
    [55, 270, 'x = 0.62 ± 0.71, y = 0.22 ± 0.17'],
    [55, 283, 'p = 0.72 ± 0.71, q = 0.32 ± 0.27'],
  ]])
  assert.match(tex, /this model: a = 0\.41 .*0\.14 .*0\.33 .*0\.01\. The estimates agree/)
  assert.doesNotMatch(tex, /0\.62|0\.72/)
})

test('数学斜体 h 归入数学标记，避免标题和正文缺字', poppler, async t => {
  const { tex } = await extract(t, [[
    [55, 165, 'The symbol \x01 denotes the height of a training image.'],
  ]])
  assert.doesNotMatch(tex, /ℎ/)
  assert.ok(tex.includes('\\(\\mathit{h}\\)'))
  const rows = prepareSegments(new Map([['main.tex', tex]]), [], { id: 'local' }, 'main.tex').get('main.tex')!
  assert.ok(rows.some(row => row.tokens.some(tok => tok.kind === 'math' && tok.raw === '\\(\\mathit{h}\\)')))
})

test('公式增高行框时保留参考文献后的附录、推导及跨页续句，条件句不作标题', poppler, async t => {
  const { tex, stats } = await extract(t, [
    [[70, 100, 'The main text establishes the key theorem.'], [70, 190, 'References', 13],
      [70, 224, '[1] A previous study provides details of earlier experiments.']],
    [[70, 130, '[2] An additional entry from a different bibliography.']],
    [[70, 90, 'A', 12], [92, 90, 'Proof of Proposition 1', 12],
      [70, 122, 'Proof. The first assumption concerns a compact set \x02 containing the support.'],
      [70, 155, 'We consider the optimizer \x02 under our second assumption.'],
      [70, 182, 'Using the constraint on \x02 we derive the following identity.'],
      [70, 209, 'This completes the proof for all points in \x02 by continuity.']],
    [[70, 100, 'If the map \x02 is differentiable at this point we know that the bound is tight'],
      [70, 159, 'The last equation follows from this observation.'],
      [70, 196, 'The result applies to both penalty functions considered in the previous section.'],
      [70, 226, 'Our experiments indicate that the adjusted']],
    [[70, 95, 'version seems to perform slightly better.'],
      [70, 156, 'B', 12], [91, 156, 'Further experimental results', 12],
      [70, 187, 'We report the outcomes of additional experiments.']],
  ])
  assert.deepEqual(stats, { pages: 5, textPages: 4 })
  assert.doesNotMatch(tex, /previous study|additional entry|\\subsection\*\{If the map/)
  assert.match(tex, /\\subsection\*\{A Proof of Proposition 1\}[\s\S]*first assumption[\s\S]*by continuity/)
  assert.match(tex, /If the map X is differentiable[\s\S]*the adjusted[\s\S]*version seems[\s\S]*B Further/)
})

test('仅零宽叠字转为不等号，保留普通数字和含等式的正文，纯变量行留在原页', poppler, async t => {
  const { tex } = await extract(t, [[
    [70, 100, 'The constraint holds when x \x03= y for different observations.'],
    [70, 151, 'Ordinary numbers such as 6 = 3 + 3 should remain unchanged.'],
    [70, 190, 'Now we know that x = y = z = a = b = c so we obtain the bound.'],
    [70, 229, 'zx yx = zx yx + zx yx + zx yx + zx yx'],
    [70, 265, 'x = a = b = c = d = e = f = g = h = k. This shows that the bound holds.'],
  ]])
  assert.ok(tex.includes('x \\(\\neq\\) y'))
  assert.match(tex, /such as 6 = 3 \+ 3[\s\S]*we know that x = y = z = a[\s\S]*This shows that the bound holds/)
  assert.doesNotMatch(tex, /zx yx/)
  const rows = prepareSegments(new Map([['main.tex', tex]]), [], { id: 'local' }, 'main.tex').get('main.tex')!
  assert.ok(rows.some(r => r.tokens.some(tok => tok.kind === 'math' && tok.raw === '\\(\\neq\\)')))
})

test('同字号的分离编号只与紧邻标题配对，独立公式和图表列名不作章节', poppler, async t => {
  const { tex } = await extract(t, [[
    [60, 120, '2.1'], [85, 120, 'Generative adversarial networks'],
    [60, 145, 'Our experiment compares the proposed networks with standard models.'],
    [125, 190, 'min max E log D(x) + E log D(y)', 15],
    [60, 230, '2.2'], [85, 230, 'Wasserstein GANs'],
    [60, 250, 'We compare the methods on a selection of generated examples.'],
    [60, 280, 'Method'], [170, 280, 'Score'], [275, 280, 'Time'],
    [60, 315, '3.14'], [340, 315, 'Accuracy'],
    [60, 355, '8 Gaussians'], [170, 355, '25 Gaussians'], [275, 355, 'Swiss Roll'],
    [60, 410, 'A.1'], [85, 410, 'Additional observations'],
    [60, 430, 'The following measurements confirm the main conclusion.'],
  ]])
  assert.deepEqual(Array.from(tex.matchAll(/\\subsection\*\{(.+)\}/g), m => m[1]), [
    '2.1 Generative adversarial networks', '2.2 Wasserstein GANs', 'A.1 Additional observations',
  ])
})

test('独立公式打断句子时提示查看原页，标记不会交给模型改写', poppler, async t => {
  const { tex } = await extract(t, [[
    [70, 120, 'The final expression in our calculation is given by x ='],
    [70, 132, 'a = b = c = d = f = g'],
    [70, 144, '. This establishes the bound for every observation.'],
    [70, 190, 'The two ordinary sentences remain together.'],
    [70, 202, 'We include this observation for completeness.'],
  ]])
  const marker = '\\nolinkurl{〔公式见原页〕}'
  assert.ok(tex.includes('x = ' + marker + '.'))
  assert.equal(tex.split(marker).length - 1, 1)
  assert.match(tex, /This establishes the bound for every observation/)
  assert.doesNotMatch(tex, /\ufffc|a = b = c/)
  const rows = prepareSegments(new Map([['main.tex', tex]]), [], { id: 'local' }, 'main.tex').get('main.tex')!
  assert.ok(rows.every(r => !r.payload.includes('公式见原页')))
})

test('等号处换行保留参数、约束和单位，依照字框还原上下标并保护整个数值', poppler, async t => {
  const { tex } = await extract(t, [[
    [70, 99, 'The recommended defaults for the optimization algorithm are α ='],
    [70, 111, '0.0001, β₁ = 0, β₂ = 0.9.'],
    [70, 166, 'The model achieves the best result with α = 1.2, β ='],
    [70, 178, '1.1, γ = 1.15, under the constraint of α · β² · γ² = 2.'],
    [70, 238, 'The observed scale in this cosmological survey is given by k ='],
    [70, 250, '0.05 Mpc⁻¹ in our convention.'],
    [70, 296, 'The estimated angular size of our source is approximately equal to x ='],
    [70, 308, '5 × 10⁻¹⁰ radians (Section 4.4).'],
    [70, 360, 'A normal subtraction is written as 10 - 2 = 8 in our example.'],
    [70, 405, 'Our observations include a value of 10⁴․⁵ K above the cutoff.'],
  ]])
  assert.ok(tex.includes('\\(\\alpha\\) = 0.0001, \\(\\beta_{1}\\) = 0, \\(\\beta_{2}\\) = 0.9.'))
  assert.ok(tex.includes('\\(\\beta\\) = 1.1, \\(\\gamma\\) = 1.15'))
  assert.ok(tex.includes('\\(\\beta^{2}\\) \\(\\cdot\\) \\(\\gamma^{2}\\) = 2.'))
  assert.ok(tex.includes('0.05 Mpc\\({}^{-1}\\)'))
  assert.ok(tex.includes('5 \\(\\times\\) \\(10^{-10}\\) radians'))
  assert.match(tex, /10 - 2 = 8/)
  assert.doesNotMatch(tex, /公式见原页|\\subsection/)
  const rows = prepareSegments(new Map([['main.tex', tex]]), [], { id: 'local' }, 'main.tex').get('main.tex')!
  const math = rows.flatMap(r => r.tokens.filter(tok => tok.kind === 'math').map(tok => tok.raw))
  for (const formula of ['\\beta_{1}', '\\gamma^{2}', '10^{-10}', '10^{4.5}']) {
    assert.ok(math.includes('\\(' + formula + '\\)'))
  }
})

test('不从错位数字行或带序号的伪代码猜测参数值，保留独立说明', poppler, async t => {
  const { tex } = await extract(t, [[
    [70, 120, 'The following equation is displayed separately x ='],
    [70, 132, '7 8 9 10 11 12'],
    [70, 170, 'For another experiment we report our parameter α ='],
    [153, 182, '3.1, β₁ = 9, β₂ = 22.'],
    [70, 220, 'The algorithm operates on a fixed set of parameters.'],
    [70, 232, '1: while the objective has not converged do'],
    [70, 244, '2: Apply a numerical operation to each item.'],
    [70, 256, '3: end while'],
    [70, 268, 'The last sentence should also be visible.'],
  ]])
  assert.doesNotMatch(tex, /7 8 9|3\.1,|not converged|numerical operation|end while/)
  assert.match(tex, /x = \\nolinkurl\{〔公式见原页〕\}[\s\S]*The algorithm operates[\s\S]*The last sentence/)
})

test('跨栏文献续行和连续复姓合著者保留在原页，不误删紧邻正文、致谢及附录', poppler, async t => {
  const { tex, stats } = await extract(t, [
    [[60, 120, 'We thank the participating institutions for their support.'],
      [60, 132, '[1] A. Brown et al., Advances in the first experiment (2020).'],
      [60, 144, '[2] B. Wilson et al., Advances in the next experiment (2021).'],
      [60, 156, '[3] C. Jones et al., Advances in the last experiment (2022).']],
    [[80, 100, 'Journal of Physical Science, in press (2020), DOI: 10.1038/'],
      [80, 112, 'natureexample.'],
      [60, 124, '[4] D. Smith et al., Further observations in a survey (2023).'],
      [80, 136, 'Additional sources of systematic uncertainties'],
      [80, 148, 'and their implications for future studies,'],
      [80, 160, 'Proceedings of the international conference'],
      [80, 172, 'on the analysis of measurements, volume two,'],
      [80, 184, 'second edition, chapter one, pages four'],
      [80, 196, 'through twenty, with supplementary material.'],
      [60, 208, '[5] E. Davis et al., An analysis of earlier experiments (2024).'],
      [60, 220, '[6] F. White et al., Other interesting measurements (2025).'],
      [60, 232, '[7] G. Clark et al., Other interesting measurements (2025).'],
      [60, 244, '[8] H. Wong et al., Other interesting measurements (2025).'],
      [60, 256, '[9] I. Baker et al., Other interesting measurements (2025).'],
      [60, 340, 'P. Adams, R. X. Brown, and et al., Physical Review']],
    [[60, 100, 'A. Jones, 12 B. Davis, 13 C. Reed, 14 D. White, 15'],
      [60, 112, 'N. van Bakel, 14 M. van Beuzekom, 14 J. F. J. van den Brand, 78,14'],
      [60, 124, 'F. Woods, 23 J. Smith, 24 M. Burns, 25 E. Gray, 26']],
    [[60, 100, 'Appendix A Further details', 13],
      [60, 125, 'These results confirm the predictions in the main text.']],
  ])
  assert.equal(stats.textPages, 2)
  assert.match(tex, /We thank the participating institutions[\s\S]*Appendix A[\s\S]*These results confirm/)
  assert.doesNotMatch(tex, /Advances|natureexample|DOI|Further observations|Physical Review|Bakel|Beuzekom/)
})
