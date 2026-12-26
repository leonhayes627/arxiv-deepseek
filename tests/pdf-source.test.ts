import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createPdfSource } from '../src/lib/pdf-source'
import { copyCachedSource, downloadSource } from '../src/lib/arxiv'
import { create } from 'tar'
import { resolveBin } from '../src/lib/latex/compile'
import { prepareSegments } from '../src/lib/latex/segments'
import { restorePayload } from '../src/lib/latex/restore'
import { assembleWithMap } from '../src/lib/latex/assemble'
import { injectChinese } from '../src/lib/latex/preamble'

const needsPoppler = { skip: !resolveBin('pdftotext') && '未安装 pdftotext' }
async function workspace(t: TestContext) {
  const root = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(root, 'arxiv-pdf-source-'))
  t.after(async () => {
    if (await fs.realpath(dir) === dir && path.dirname(dir) === root && path.basename(dir).startsWith('arxiv-pdf-source-')) {
      await fs.rm(dir, { recursive: true, maxRetries: 3, force: true })
    }
  })
  return dir
}

type Row = [number, number, string, number?]

// Tiny local text-only fixture. Page drawing order is deliberately arbitrary.
// The ToUnicode map also exercises a Greek letter, operators and a private code.
function fixture(pages: Row[][]) {
  const stream = (data: string) => '<< /Length ' + data.length + ' >>\nstream\n' + data + '\nendstream'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count ' + pages.length + ' /Kids [' + pages.map((_, i) => (5 + 2 * i) + ' 0 R').join(' ') + '] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode 4 0 R >>',
    stream([
      '/CIDInit /ProcSet findresource begin 12 dict begin begincmap',
      '/CMapType 2 def 1 begincodespacerange <00> <ff> endcodespacerange',
      '1 beginbfrange <20> <7e> <0020> endbfrange',
      '7 beginbfchar <01> <03b1> <02> <2208> <03> <2265> <04> <d835dc4e> <05> <f8ed> <06> <2082> <07> <0338> endbfchar',
      'endcmap CMapName currentdict /CMap defineresource pop end end',
    ].join('\n')),
  ]
  for (const rows of pages) {
    const content = rows.map(([x, y, text, size = 10]) =>
      'BT /F1 ' + size + ' Tf ' + x + ' ' + (792 - y) + ' Td <' + Buffer.from(text, 'latin1').toString('hex') + '> Tj ET').join('\n')
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ' +
      (objects.length + 2) + ' 0 R >>', stream(content))
  }
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((body, i) => {
    const start = pdf.length
    pdf += (i + 1) + ' 0 obj\n' + body + '\nendobj\n'
    return String(start).padStart(10, '0') + ' 00000 n \n'
  })
  const xref = pdf.length
  pdf += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n' + offsets.join('') +
    'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n'
  return Buffer.from(pdf, 'ascii')
}

test('PDF 入口拒绝错误格式和非空目录，保留已有用户文件', async t => {
  const dir = await workspace(t)
  await assert.rejects(createPdfSource(Buffer.from('not pdf'), dir), /有效的 PDF/)
  const main = path.join(dir, 'main.tex')
  await fs.writeFile(main, 'preserve')
  await assert.rejects(createPdfSource(fixture([[]]), dir), /空目录/)
  assert.equal(await fs.readFile(main, 'utf8'), 'preserve')
  assert.deepEqual(await fs.readdir(dir), ['main.tex'])
})

test('双站无源码或返回异常内容时采用同一版本的原版 PDF，原页模式直接取 PDF', needsPoppler, async t => {
  const root = await workspace(t)
  const pdf = fixture([[
    [60, 110, 'This is a sample article about measuring the time of a long experiment.'],
    [60, 123, 'Our observations show that the selected method performs well in practice.'],
  ]])
  for (const mode of ['404', '503', 'html', 'plain', 'direct']) {
    const dest = path.join(root, mode)
    const calls: string[] = []
    const result = await downloadSource('2501.14787', '2', dest, mode === 'direct', async url => {
      calls.push(url)
      if (url === 'https://arxiv.org/pdf/2501.14787v2') return pdf
      if (mode === 'html') return Buffer.from('<html>Oops</html>')
      if (mode === 'plain') return Buffer.from('A non-LaTeX submission.')
      throw new Error(mode === '404' ? 'NOT_FOUND' : 'HTTP 503')
    })
    assert.equal(result.kind, 'pdf')
    assert.equal(calls.length, mode === 'direct' ? 1 : mode === 'plain' ? 2 : 3)
    assert.equal(calls.at(-1), 'https://arxiv.org/pdf/2501.14787v2')
    assert.deepEqual(await fs.readFile(path.join(dest, 'original.pdf')), pdf)
    const stats = JSON.parse(await fs.readFile(path.join(dest, 'pdf-source.json'), 'utf8'))
    assert.equal(stats.pages, 1)
    assert.equal(stats.textPages, 1)
  }
})

test('纯 PDF 包装壳只取显式整篇文件，普通附录与插图不被误当作正文', needsPoppler, async t => {
  const root = await workspace(t)
  const source = path.join(root, 'source')
  await fs.mkdir(path.join(source, 'nested'), { recursive: true })
  const pdf = fixture([[
    [60, 116, 'A series of experiments demonstrates the accuracy of the proposed method.'],
    [60, 132, 'The following section discusses the relationship between the two procedures.'],
  ]])
  await fs.writeFile(path.join(source, 'nested', 'paper.pdf'), pdf)
  await fs.writeFile(path.join(source, 'figure.pdf'), fixture([[], [], []]))
  const main = path.join(source, 'main.tex')
  const wrap = (body: string) => '\\documentclass{article}\n\\usepackage{pdfpages}\n\\begin{document}\n' +
    body + '\n\\end{document}'
  const include = '\\includepdf[pages=1-last]{nested/paper.pdf}'
  await fs.writeFile(main, wrap('% editorial note\n' + include))
  const bundle = path.join(root, 'submission.tar.gz')
  await create({ cwd: source, gzip: true, file: bundle }, ['main.tex', 'nested/paper.pdf', 'figure.pdf'])
  const calls: string[] = []
  const dest = path.join(root, 'download')
  const result = await downloadSource('1704.00028', '1', dest, false, async url => {
    calls.push(url)
    return fs.readFile(bundle)
  })
  assert.deepEqual(calls, ['https://arxiv.org/src/1704.00028v1'])
  assert.equal(result.kind, 'pdf')
  assert.deepEqual(await fs.readFile(path.join(dest, 'original.pdf')), pdf)
  assert.match(await fs.readFile(path.join(dest, 'main.tex'), 'utf8'), /^% arxiv-reader-pdf-v1/)
  assert.equal(await copyCachedSource(source, path.join(root, 'copy')), true)
  assert.deepEqual(await fs.readFile(path.join(root, 'copy', 'original.pdf')), pdf)
  for (const include of ['\\includepdf[pages=1]{figure.pdf}', '\\includepdf[pages=-]{../download/original.pdf}',
    '\\includepdf[pages=-]{missing.pdf}', '\\includepdf[pages=-,angle=90]{nested/paper.pdf}']) {
    await fs.writeFile(main, wrap(include))
    assert.equal(await copyCachedSource(source, path.join(root, 'invalid')), false)
  }
  const article = wrap('An article with a full PDF appendix.\n' + include)
  await fs.writeFile(main, article)
  assert.equal(await copyCachedSource(source, path.join(root, 'ordinary')), true)
  assert.equal(await fs.readFile(path.join(root, 'ordinary', 'main.tex'), 'utf8'), article)
})

test('旧版 AASTeX 依赖未附带的类文件和 PostScript 图时使用同版本原页', needsPoppler, async t => {
  const root = await workspace(t)
  const pdf = fixture([[
    [60, 116, 'The observed temperature is measured using a large array of radio telescopes.'],
    [60, 132, 'The measurements confirm the proposed theory within the estimated errors.'],
  ]])
  const calls: string[] = []
  const result = await downloadSource('astro-ph/0302209', '3', path.join(root, 'saved'), false, async url => {
    calls.push(url)
    if (url.endsWith('/pdf/astro-ph/0302209v3')) return pdf
    return Buffer.from('\\documentclass[preprint]{aastex}\n\\begin{document}\n\\plotone{plate.eps}\n\\end{document}')
  })
  assert.equal(result.kind, 'pdf')
  assert.deepEqual(calls, ['https://arxiv.org/src/astro-ph/0302209v3', 'https://arxiv.org/pdf/astro-ph/0302209v3'])
})

test('旧期刊模板缺类且依赖 EPS 时改用同版本 PDF，有本地模板或仅举例时不切换', needsPoppler, async t => {
  const root = await workspace(t)
  const pdf = fixture([[
    [60, 116, 'The measured signals agree with the proposed predictions for these materials.'],
    [60, 132, 'We observe a consistent change in all measurements over a wide range of temperatures.'],
  ]])
  const tex = '\\documentclass[epj,final]{svjour}\n\\begin{document}\n\\includegraphics[width=4cm]{fig1.eps}\n\\end{document}'
  const calls: string[] = []
  const result = await downloadSource('1010.3578', '1', path.join(root, 'saved'), false, async url => {
    calls.push(url)
    return url.endsWith('/pdf/1010.3578v1') ? pdf : Buffer.from(tex)
  })
  assert.equal(result.kind, 'pdf')
  assert.deepEqual(calls, ['https://arxiv.org/src/1010.3578v1', 'https://arxiv.org/pdf/1010.3578v1'])
  const source = path.join(root, 'raw')
  await fs.mkdir(source)
  const main = path.join(source, 'main.tex')
  await fs.writeFile(main, tex)
  assert.equal(await copyCachedSource(source, path.join(root, 'missing')), false)
  for (const [tag, paper] of [['comment', tex.replace('\\includegraphics', '%\\includegraphics')],
    ['other', tex.replace('svjour', 'svjour3')], ['bitmap', tex.replace('.eps', '.png')]]) {
    await fs.writeFile(main, paper)
    assert.equal(await copyCachedSource(source, path.join(root, tag)), true)
  }
  await fs.writeFile(main, tex)
  await fs.writeFile(path.join(source, 'svjour.cls'), '\\ProvidesClass{svjour}')
  assert.equal(await copyCachedSource(source, path.join(root, 'supplied')), true)
})

test('绘图说明仍翻译，整页代码与交叉索引只留在原始页', needsPoppler, async t => {
  const dir = await workspace(t)
  const pdf = fixture([
    [[60, 116, 'Use the following command to draw a connected diagram in the example.'],
      [60, 134, 'The \\vertex command specifies the exact position of the next point.']],
    [[60, 116, '\\feynmandiagram [layered layout, horizontal=a to b] {'],
      [60, 144, '% Draw the two internal straight lines here'],
      [60, 160, 'a -- [red, fermion, half left] b -- [photon] a,'],
      [60, 180, '{i1, i2} -- a -- [half left] b -- [half left] a,'],
      [60, 210, '\\draw [decoration={brace}, decorate] (a4.north east) -- (b2.south east)']],
    [[60, 116, 'execute at begin feynman , 10']],
  ])
  const result = await createPdfSource(pdf, dir)
  assert.deepEqual(result, { pages: 3, textPages: 1 })
  const source = await fs.readFile(path.join(dir, 'main.tex'), 'utf8')
  assert.ok(source.includes('command specifies the exact position'))
  assert.ok(!/feynmandiagram|straight lines|half left|decoration|execute at/.test(source))
  assert.match(source, /原文第 2 页\\quad 原始版面（本页未提取正文）/)
  assert.ok((await fs.readFile(path.join(dir, 'original.pdf'))).equals(pdf))
})

test('PDF 双栏正文保持阅读顺序、处理行末断字，并原样内嵌每一页', needsPoppler, async t => {
  const dir = await workspace(t)
  const header: Row = [60, 40, 'Proceedings of the robust reading conference']
  const pdf = fixture([
    [header, [329, 110, 'Right column contains a separate observation.'],
      [55, 130, 'Left column discusses the experimental method.'],
      [55, 210, 'Another useful result shows that this adap-'],
      [55, 222, 'tation works in practice [3, 8-12].'],
      [65, 300, 'Score  0.35  0.77  0.93  0.12'],
      [65, 324, 'A = a + b = sin(x) = cos(y)'],
      [65, 655, 'Author contact details are available at person@example.test.']],
    [header, [55, 121, 'Another page contains several independent verification results.']],
    [[55, 120, 'References', 15], [55, 160, 'These reference entries should stay on the original page.']],
    [[55, 120, 'A Additional experiments', 15], [55, 160, 'The appendix contains useful experimental observations.']],
  ])
  assert.deepEqual(await createPdfSource(pdf, dir), { pages: 4, textPages: 3 })
  assert.deepEqual(await fs.readFile(path.join(dir, 'original.pdf')), pdf)
  const tex = await fs.readFile(path.join(dir, 'main.tex'), 'utf8')
  assert.ok(tex.startsWith('% arxiv-reader-pdf-v1\n'))
  assert.deepEqual([...tex.matchAll(/\\includegraphics\[page=(\d+),[^\]]+keepaspectratio\]\{original\.pdf\}/g)]
    .map(m => m[1]), ['1', '2', '3', '4'])
  assert.match(tex, /Left column[\s\S]*adaptation works in practice[\s\S]*Right column/)
  assert.match(tex, /\\nolinkurl\{\[3, 8-12\]\}/)
  assert.match(tex, /原文第 3 页.*未提取正文/)
  assert.match(tex, /The appendix contains/)
  assert.doesNotMatch(tex, /conference|0\.77|sin\(x\)|person@|reference entries/)
})

test('首页只合并同一标题块，过滤作者联系方式并保留完整摘要及双栏正文', needsPoppler, async t => {
  const dir = await workspace(t)
  const pdf = fixture([[
    [125, 90, 'Reliable Learning from Observations', 18],
    [144, 111, 'under Changing Conditions', 18],
    [140, 145, 'Jane Smith, 1 Alan Jones, 2 and Lee Chan', 12],
    [155, 161, 'Department of Statistics, Example University'],
    [156, 174, 'Mail the authors at {first,second}@example.test'],
    [55, 217, 'Abstract. We describe a compact model that performs well under changing conditions.'],
    [55, 229, 'Our independent validation covers difficult cases including the final scenario.'],
    [330, 284, 'Results from the right column also matter.'],
    [55, 315, 'The left column describes our experiments.'],
  ]])
  await createPdfSource(pdf, dir)
  const source = await fs.readFile(path.join(dir, 'main.tex'), 'utf8')
  assert.match(source, /\\subsection\*\{Reliable Learning from Observations under Changing Conditions\}/)
  assert.doesNotMatch(source, /Smith|example\.test|Department|Jane|University/)
  assert.match(source, /Abstract\. We describe[\s\S]*final scenario\.[\s\S]*left column[\s\S]*right column/)
  assert.doesNotMatch(source, /\\subsection\*\{Abstract\. We/)
})

test('连续文献、合著者及编号单位留在原页，不丢失致谢、标识符和附录中的逐项说明', needsPoppler, async t => {
  const dir = await workspace(t)
  const pdf = fixture([
    [[55, 116, 'We acknowledge the computing support under the document numbers LIGO-'],
      [55, 128, 'P150914 and VIR-0015A-16.'],
      [54, 210, '[1] A. Smith, Experimental Journal of Physics (2010).'],
      [54, 222, '[2] B. Jones, A detailed introduction to the experiments (2012).'],
      [54, 234, '[3] C. Green, The new observatory and its instruments (2016).']],
    [[55, 128, 'A. Anderson, 1 B. Brown, 2 C. Clark, 3 and D. Davis, 4'],
      [55, 140, 'E. Evans, 5 F. Frank, 6 G. Green, 7 and H. Hill, 8']],
    [[55, 116, '1 Institute for Science and Technology, Central District'],
      [55, 128, '2 School of Physics and Astronomy, Central District'],
      [55, 140, '3 University of Research and Technology, Central District'],
      [55, 152, '4 Department of Experiments and Data, Central District']],
    [[55, 140, 'Appendix A Additional results', 14],
      [55, 175, '[1] We describe the first part of the procedure.'],
      [55, 187, '[2] We consider other methods of measurement.'],
      [55, 199, '[3] We analyze the remaining uncertainty in this result.']],
  ])
  assert.deepEqual(await createPdfSource(pdf, dir), { pages: 4, textPages: 2 })
  const source = await fs.readFile(path.join(dir, 'main.tex'), 'utf8')
  assert.match(source, /We acknowledge.*LIGO-P150914 and VIR-0015A-16/)
  assert.doesNotMatch(source, /Experimental Journal|Smith|Anderson|Central District/)
  assert.match(source, /Appendix A[\s\S]*first part[\s\S]*other methods[\s\S]*remaining uncertainty/)
  assert.equal(source.match(/\\includegraphics\[page=/g)?.length, 4)
})

test('PDF 中的命令、符号与公式只生成安全文本和受保护标记', needsPoppler, async t => {
  const dir = await workspace(t)
  const pdf = fixture([[
    [52, 120, 'We literally print \\input{file} and \\write18{exit} or ^^5cinput here.'],
    [52, 155, 'The expected rate is 95% for data_a & data_b, with $3 and #2.'],
    [52, 196, 'We use the Greek letter \x01 with \x02 and \x03 for this relation.'],
    [52, 237, 'The mathematical variable \x04 and index \x06 match [1], while \x05 is ambiguous.'],
    [52, 278, 'Their values must differ when a \x07 = b in this expression.'],
  ]])
  await createPdfSource(pdf, dir)
  const source = await fs.readFile(path.join(dir, 'main.tex'), 'utf8')
  assert.doesNotMatch(source, /\\input\b|\\write18|\^\^|[α∈≥𝑎]/u)
  assert.match(source, /\\textbackslash\{\}input\\\{file\\\}/)
  assert.match(source, /95\\%.*data\\_a \\& data\\_b.*\\\$3.*\\#2/)
  for (const cmd of ['\\alpha', '\\in', '\\geq', '\\mathit{a}', '{}_{2}', '\\neq']) {
    assert.ok(source.includes('\\(' + cmd + '\\)'), cmd)
  }
  assert.match(source, /符号见原页/)
  const rows = prepareSegments(new Map([['main.tex', source]]), [], { id: 'test' }, 'main.tex').get('main.tex')!
  assert.ok(rows.length >= 3)
  assert.ok(rows.every(row => !/includegraphics|original\.pdf|markright|原文第/.test(row.origLatex!)))
  assert.ok(rows.flatMap(r => r.tokens).some(t => t.kind === 'math' && t.raw === '\\(\\alpha\\)'))
  for (const row of rows) {
    const restored = restorePayload('中文模拟正文' + row.tokens.map((_, i) => '⟦' + i + '⟧').join(''), row.tokens, row.origLatex)
    assert.equal(restored.ok, true)
    row.status = 'done'
    row.zhLatex = restored.latex
  }
  const { tex, injected } = injectChinese(assembleWithMap(source, rows).text)
  assert.ok(injected)
  assert.match(tex, /中文模拟正文/)
  assert.match(tex, /\\includegraphics\[page=1,/)
})

test('无法提取可靠正文的 PDF 明确报错，不留下半成品', needsPoppler, async t => {
  const dir = await workspace(t)
  for (const pdf of [fixture([[]]), fixture([[[60, 130, 'sin(x) + cos(x) = 0'], [80, 160, 'x = 1, y = 2']]])]) {
    await assert.rejects(createPdfSource(pdf, dir), /可靠的英文正文/)
    assert.deepEqual(await fs.readdir(dir), [])
  }
})

test('PDF 的超长正文分段保留首尾和全部句子', needsPoppler, async t => {
  const dir = await workspace(t)
  const rows: Row[] = Array.from({ length: 48 }, (_, i) =>
    [55, 100 + i * 12, 'We measure how the proposed policy generalizes across several tasks in trial ' + (i + 1) + '.'])
  await createPdfSource(fixture([rows]), dir)
  const source = await fs.readFile(path.join(dir, 'main.tex'), 'utf8')
  const segments = prepareSegments(new Map([['main.tex', source]]), [], { id: 'test' }, 'main.tex').get('main.tex')!
  assert.ok(segments.length >= 3 && segments.every(r => r.payload.length <= 1800))
  assert.deepEqual([...source.matchAll(/trial (\d+)\./g)].map(m => Number(m[1])), rows.map((_, i) => i + 1))
})

test('旧期刊 PDF 不可用时保留可读源码，原页模式和纯包装文档仍要求有效的 PDF', async t => {
  const root = await workspace(t)
  const tex = String.raw`\documentclass{svjour}
\begin{document}
The measured signals agree with the predicted trajectories.
\includegraphics[width=4cm]{fig1.eps}
\end{document}`
  const broken = Buffer.from('%PDF-1.4\n' + 'x'.repeat(128) + '\n%%EOF')
  for (const scenario of ['missing', 'invalid', 'broken']) {
    const dest = path.join(root, scenario)
    const result = await downloadSource('1010.3578', '1', dest, false, async url => {
      if (url.includes('/src/')) return Buffer.from(tex)
      if (scenario === 'missing') throw new Error('NOT_FOUND')
      return scenario === 'broken' ? broken : Buffer.from('unavailable')
    })
    assert.equal(result.kind, 'single-tex')
    assert.deepEqual(await fs.readdir(dest), ['main.tex'])
    assert.equal(await fs.readFile(path.join(dest, 'main.tex'), 'utf8'), tex)
    const copy = path.join(root, scenario + '-copy')
    assert.equal(await copyCachedSource(dest, copy, true), true)
    assert.equal(await fs.readFile(path.join(copy, 'main.tex'), 'utf8'), tex)
  }
  await assert.rejects(downloadSource('1010.3578', '1', path.join(root, 'direct'), true,
    async () => Buffer.from(tex)), /PDF/)
  const wrapper = String.raw`\documentclass{article}
\begin{document}\includepdf[pages=-]{missing.pdf}\end{document}`
  await assert.rejects(downloadSource('1010.3578', '1', path.join(root, 'cover'), false,
    async () => Buffer.from(wrapper)), /PDF/)
  assert.deepEqual((await fs.readdir(root)).filter(name => /-(?:extract|published)-/.test(name)), [])
})
