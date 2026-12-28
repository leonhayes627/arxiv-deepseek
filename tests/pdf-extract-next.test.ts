import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { resolveBin } from '../src/lib/latex/compile'
import { prepareSegments } from '../src/lib/latex/segments'
import { createPdfSource } from '../src/lib/pdf-source'
import { breakSpelling, printedWords, restoreWrappedWords } from '../src/lib/pdf-words'
import { needsTranslation, shortProse } from '../src/lib/translation-selection'

const poppler = { skip: !resolveBin('pdftotext') && '未安装 pdftotext' }
type Row = [number, number, string, number?]

// Built-in Courier has a fixed 0.6 em advance. Place each run separately
// so that real Poppler line and column grouping is part of this test.
function sample(pages: Row[][]) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count ' + pages.length + ' /Kids [' + pages.map((_, i) => (4 + 2 * i) + ' 0 R').join(' ') + '] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>',
  ]
  for (const rows of pages) {
    const stream = rows.map(([x, y, text, pt = 10]) =>
      'BT /F ' + pt + ' Tf ' + x + ' ' + (792 - y) + ' Td <' +
      Buffer.from(text, 'latin1').toString('hex') + '> Tj ET').join('\n')
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F 3 0 R >> >> /Contents ' +
      (objects.length + 2) + ' 0 R >>', '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream')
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
  const root = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(root, 'arxiv-pdf-extra-'))
  t.after(async () => {
    if (path.dirname(dir) === root && path.basename(dir).startsWith('arxiv-pdf-extra-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const original = sample(pages)
  const result = await createPdfSource(original, dir)
  const tex = await fs.readFile(path.join(dir, 'main.tex'), 'utf8')
  assert.deepEqual(await fs.readFile(path.join(dir, 'original.pdf')), original)
  assert.equal(result.pages, pages.length)
  assert.equal(tex.match(/\\includegraphics\[page=/g)?.length, pages.length)
  return tex
}

test('依据同篇正文区分折行和连字符，跨页只还原断词，不移动中间的图注', poppler, async t => {
  const tex = await extract(t, [[
    [56, 82, 'Consistent Learning with Limited Data', 16],
    [56, 115, 'Abstract', 13],
    [56, 145, 'We characterize the original semi-supervised image classification task.'],
    [56, 158, 'In particular we consider a semi-'],
    [56, 171, 'supervised model for our experiments with the original images.'],
    [56, 688, 'We present additional experiments that are designed to char-'],
  ], [
    [56, 142, 'Figure 2: This diagram shows the results for both new methods.'],
    [56, 215, 'acterize the full impact of the training procedure on our results.'],
    [56, 228, 'These observations show considerable gains across all settings.'],
  ]])
  assert.match(tex, /consider a semi-supervised model/)
  assert.match(tex, /designed to\s+\\clearpage/)
  assert.match(tex, /原文第 2 页\\quad 正文译读\}[\s\S]*Figure 2: This diagram[\s\S]*characterize the full impact/)
  assert.doesNotMatch(tex, /char-\\|semisupervised|\nacterize/)
})

test('没有完整拼写、两种拼写均出现、跨越标题或其他正文时不猜断词', () => {
  const common = printedWords(['These networks characterize our data with pre-training and pretraining.'])
  assert.equal(breakSpelling('We used pre-', 'training for each case.', common), undefined)
  assert.equal(breakSpelling('The mag-', 'netic field', common), undefined)
  assert.equal(breakSpelling('We char-', 'acterize2', common), undefined)
  const part = (text: string, heading = false, right = 490) =>
    ({ text, heading, x: 56, right, y: 100, bottom: 180 })
  const begin = 'We give further results from these experiments to char-'
  const end = 'acterize the efficiency of the method in a difficult setting.'
  for (const rest of [[part('Discussion', true), part(end)], [part(end, true)],
    [part(end, false, 186)], [part('We also consider these results.'), part(end)]]) {
    const pages = [[part(begin)], rest]
    const before = structuredClone(pages)
    restoreWrappedWords(pages, common, /^Figure \d+:/)
    assert.deepEqual(pages, before)
  }
})

test('双栏交错绘制的图表标题先归栏再接回断词，保留独立表号和短证明', poppler, async t => {
  const tex = await extract(t, [[
    [320, 100, 'Figure 4: Error Analysis: These'],
    [320, 112, 'charts show our measured results.', 9],
    [48, 100, 'Table 1: Real-Time Systems. Compar-'],
    [48, 112, 'ing the performance of both systems.', 9],
    [48, 155, 'Table 2. Transfer Learning Datasets.', 9],
    [320, 155, 'Figure 5. Scaling Up TestNet.', 9],
    [48, 200, 'Proof. Straightforward.'],
    [48, 245, 'Table 3.', 9], [106, 245, 'Observed Values for the experiment'],
    [48, 257, 'along with the estimated error.'],
    [48, 280, 'Table 8. Model-7, Model-8.', 9],
    [320, 280, 'Figure 4: GPT-3 and GPT-4', 9],
    [48, 320, 'The measured temperature remained constant throughout the experiment.'],
  ]])
  const expected = [
    'Table 1: Real-Time Systems. Comparing the performance of both systems.',
    'Table 2. Transfer Learning Datasets.', 'Proof. Straightforward.',
    'Table 3. Observed Values for the experiment along with the estimated error.',
    'Figure 4: Error Analysis: These charts show our measured results.',
    'Figure 5. Scaling Up TestNet.',
  ]
  const rows = prepareSegments(new Map([['main.tex', tex]]), [], { id: 'sample' }, 'main.tex').get('main.tex')!
  let last = -1
  for (const label of expected) {
    const pos = tex.indexOf(label)
    assert.ok(pos > last, label)
    last = pos
    assert.ok(rows.some(r => r.payload === label && needsTranslation(r)), label)
  }
  for (const payload of ['Table 3.', 'Table 8. Model-7, Model-8.', 'Figure 4: GPT-3 and GPT-4']) {
    assert.equal(shortProse({ kind: 'para', payload, tokens: [] }), false)
  }
  assert.doesNotMatch(tex, /Model-7|GPT-3/)
})

test('真实脚注的窄上标和连续小字号不导致首尾丢失，普通页脚数字仍过滤', poppler, async t => {
  const tex = await extract(t, [[
    [48, 110, 'We conducted our tests in a consistent environment.', 14],
    [48, 130, 'The first results established the expected trend.', 14],
    [48, 150, 'Our independent controls showed no differences.', 14],
    [48, 170, 'The signal remained stable across all observations.', 14],
    [60, 648, '2', 5],
    [64, 652, 'This footnote explains the supplementary measurements.', 8],
    [48, 664, 'All additional quantities are consistent with the observations.', 8],
    [48, 676, 'There was no loss of information.', 8],
    [302, 755, '437', 8],
  ]])
  assert.match(tex, /This footnote explains the supplementary measurements\. All additional quantities.*There was no loss of information\./)
  assert.doesNotMatch(tex, /437/)
})

test('比较符将一行拆成多行时保留科学记数指数，不把基线数字或错位数字当成幂', poppler, async t => {
  function page(power: string, rise = 3.5, gap = 0): Row[] {
    const lead = 'The observed temperature was roughly'
    const x = 48 + (lead.length + 1) * 6
    const end = x + 19
    return [
      [48, 90, 'We compare these temperatures with the original reference values.'],
      [48, 120, lead], [x, 118, '>'], [x, 123, '='], [end - 12, 120, '10'],
      [end + gap, 120 - rise, power, 7],
      [end + power.length * 4.2 + 2, 120, 'K in all independent reference samples.'],
      [48, 133, 'The independent controls remained stable during these tests.'],
    ]
  }
  // Poppler may group the second upper sign with the following exponent
  // while the first exponent and the two lower signs are on separate lines.
  const paired: Row[] = [
    [48, 90, 'We compare these temperatures with the original reference values.'],
    [48, 120, 'The observed temperature was roughly'], [269, 118, '>'], [269, 123, '='],
    [276, 120, '10'], [288, 116.5, '9', 7], [295, 120, 'K then'],
    [338, 117, '>'], [338, 123, '='], [345, 120, '10'], [357, 116.5, '12', 7],
    [367.4, 120, 'K in all independent reference samples.'],
    [48, 133, 'The independent controls remained stable during these tests.'],
  ]
  const tex = await extract(t, [page('14'), page('-4'), page('9.5'), page('4', 0), page('6', 3.5, 2), paired])
  for (const exp of ['14', '-4', '9.5', '9', '12']) assert.ok(tex.includes('\\(10^{' + exp + '}\\) K'), exp)
  assert.doesNotMatch(tex, /10\^\{[46]\}/)
  const rows = prepareSegments(new Map([['main.tex', tex]]), [], { id: 'sample' }, 'main.tex').get('main.tex')!
  assert.equal(rows.flatMap(r => r.tokens).filter(token => token.kind === 'math' && token.raw.includes('10^')).length, 5)
})
