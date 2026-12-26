import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import files, { type PathLike } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createPdfSource } from '../src/lib/pdf-source'
import { compilerEnv, resolveBin, runLatex } from '../src/lib/latex/compile'
import { prepareSegments } from '../src/lib/latex/segments'
import { balanceReaderPages } from '../src/lib/latex/reader-layout'

const text = resolveBin('pdftotext')
const info = resolveBin('pdfinfo')
const needsInfo = { skip: !(text && info) && '未安装 pdftotext 或 pdfinfo' }

type Sheet = { rotate?: 0 | 90 | 180 | 270; inset?: number; portrait?: boolean; poster?: boolean }

// Draw in the visible frame, then invert /Rotate. The second paragraph is
// outside the unrotated width (or height), but inside the visible CropBox.
function fixture(sheets: Sheet[]) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count ' + sheets.length + ' /Kids [' + sheets.map((_, i) => (4 + 2 * i) + ' 0 R').join(' ') + '] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  const line = (x: number, y: number, s: string, size = 15) =>
    'BT /F ' + size + ' Tf ' + x + ' ' + y + ' Td (' + s + ') Tj ET'
  for (const { rotate = 0, inset = 0, portrait, poster } of sheets) {
    const [w, h] = poster ? [3370, 2384] : portrait ? [595, 842] : [960, 540]
    const [width, height] = rotate % 180 ? [h, w] : [w, h]
    const matrix = {
      0: [1, 0, 0, 1, 0, 0], 90: [0, 1, -1, 0, h, 0],
      180: [-1, 0, 0, -1, w, h], 270: [0, -1, 1, 0, 0, w],
    }[rotate]
    matrix[4] += inset
    matrix[5] += inset
    const rows = poster ? [
      line(185, 1819, 'The red and the blue symbols show', 32),
      line(185, 1775, 'the values recorded after each trial.', 32),
      line(185, 1731, 'The panel on the right compares', 32),
      line(185, 1687, 'the observations in both groups.', 32),
      line(1986, 640, 'Axis1', 16),
      line(185, 190, 'Figure 3. Purple arrows indicate the measured response.', 16),
    ] : [
      line(52, h - 170, 'The red and the blue symbols show the usual response.'),
      line(portrait ? 52 : 555, 118, 'Visitors can read the comparison on the right.'),
      line(portrait ? 52 : 555, 98, 'The legend defines the surrounding markers.'),
      line(w + 6, 275, 'This hidden text must remain outside the crop.', 9),
    ]
    const stream = ['q ' + matrix.join(' ') + ' cm', ...rows, 'Q'].join('\n')
    objects.push('<< /Type /Page /Parent 2 0 R /Rotate ' + rotate +
      ' /MediaBox [0 0 ' + (width + inset * 2) + ' ' + (height + inset * 2) + '] /CropBox [' +
      [inset, inset, width + inset, height + inset].join(' ') + '] /Resources << /Font << /F 3 0 R >> >> /Contents ' +
      (objects.length + 2) + ' 0 R >>', '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream')
  }
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((object, i) => {
    const start = pdf.length
    pdf += (i + 1) + ' 0 obj\n' + object + '\nendobj\n'
    return String(start).padStart(10, '0') + ' 00000 n \n'
  })
  const xref = pdf.length
  pdf += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n' + offsets.join('') +
    'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n'
  return Buffer.from(pdf, 'ascii')
}

async function convert(t: TestContext, sheets: Sheet[]) {
  const root = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(root, 'reader-rotate-'))
  t.after(async () => {
    if (await fs.realpath(dir) === dir && path.dirname(dir) === root && path.basename(dir).startsWith('reader-rotate-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const pdf = fixture(sheets)
  const { pages, textPages, orientation } = await createPdfSource(pdf, dir)
  assert.deepEqual({ pages, textPages }, { pages: sheets.length, textPages: sheets.length })
  assert.deepEqual(await fs.readFile(path.join(dir, 'original.pdf')), pdf)
  return { dir, orientation, tex: await fs.readFile(path.join(dir, 'main.tex'), 'utf8') }
}

test('旋转页按可视裁切框识别右栏，原页与送译段落仍逐页对应', needsInfo, async t => {
  const sheets: Sheet[] = [{}, { rotate: 90 }, { rotate: 180 }, { rotate: 270 }, { rotate: 90, inset: 45 }]
  const { tex, orientation } = await convert(t, sheets)
  assert.equal(orientation, undefined)
  assert.doesNotMatch(tex, /hidden text/)
  assert.equal(tex.match(/\\readerWideStart\{\\normalfont/g)?.length, sheets.length)
  assert.equal(tex.match(/\\markright\{[^\n]+正文译读\}/g)?.length, sheets.length)
  const rows = prepareSegments(new Map([['main.tex', tex]]), [], { id: '1234.56789' }, 'main.tex').get('main.tex')!
  const prose = rows.map(r => r.origLatex).join('\n')
  assert.equal(prose.match(/The red and the blue/g)?.length, sheets.length)
  assert.equal(prose.match(/Visitors can read/g)?.length, sheets.length)
  assert.doesNotMatch(prose, /readerWide|markright|原文第|original\.pdf|landscape|includegraphics/)
  const balanced = balanceReaderPages(tex)
  assert.match(balanced, /\\widowpenalties/)
  assert.equal(balanceReaderPages(balanced), balanced)
})

test('旋转成竖向的页面保留靠近页底的正文且无需横排宏包', needsInfo, async t => {
  const { tex } = await convert(t, [{ portrait: true, rotate: 90 }, { portrait: true, rotate: 270, inset: 35 }])
  assert.equal(tex.match(/Visitors can read/g)?.length, 2)
  assert.doesNotMatch(tex, /readerWide|pdflscape|hidden text/)
})

test('大幅海报保留窄栏正文和小号图注，短坐标标签留在原图', { skip: !text && '未安装 pdftotext' }, async t => {
  const { tex } = await convert(t, [{ poster: true }])
  assert.match(tex, /The red and the blue symbols show the values recorded after each trial/)
  assert.match(tex, /Figure 3\. Purple arrows indicate the measured response/)
  assert.doesNotMatch(tex, /Axis1/)
})

test('缺少 pdfinfo 时用小幅裁切缩略图核实方向，并注明检查方式',
  { skip: !(text && resolveBin('pdftoppm')) && '未安装 pdftotext 或 pdftoppm' }, async t => {
    const exists = files.existsSync
    t.mock.method(files, 'existsSync', (p: PathLike) => !/pdfinfo(?:\.exe)?$/i.test(String(p)) && exists(p))
    const { tex, orientation } = await convert(t, [{ rotate: 90, inset: 42 }, { portrait: true, rotate: 270 }, {}])
    assert.equal(orientation, 'preview')
    assert.equal(tex.match(/Visitors can read/g)?.length, 3)
    assert.equal(tex.match(/\\readerWideStart\{\\normalfont/g)?.length, 2)
    assert.doesNotMatch(tex, /hidden text/)
  })

test('均无法核对方向时保留原始内容，并在提取统计里说明', { skip: !text && '未安装 pdftotext' }, async t => {
  const exists = files.existsSync
  t.mock.method(files, 'existsSync', (p: PathLike) => !/pdf(?:info|toppm)(?:\.exe)?$/i.test(String(p)) && exists(p))
  const { tex, orientation } = await convert(t, [{ rotate: 90 }, { portrait: true }])
  assert.equal(orientation, 'unknown')
  assert.equal(tex.match(/\\includegraphics\[page=/g)?.length, 2)
  assert.equal(tex.match(/The red and the blue/g)?.length, 2)
})

test('横竖原页交替编译，缺少 pdflscape 时自动以竖排保留全部页面',
  { skip: !(text && info && resolveBin('xelatex')) && '未安装 Poppler 或 XeLaTeX' }, async t => {
    const { dir, tex } = await convert(t, [{ rotate: 270 }, { portrait: true }, { rotate: 90, inset: 30 }])
    // Keep this test independent of local CJK font packages.
    const body = balanceReaderPages(tex).replace(/[^\x00-\x7f]+/g, 'Page')
    for (const name of ['regular', 'fallback']) {
      const source = name === 'regular' ? body : body.replace('pdflscape.sty', 'missing-rotation-test.sty')
      await fs.writeFile(path.join(dir, name + '.tex'), source)
      const result = await runLatex('xelatex', dir, name + '.tex', { enableInstaller: false, timeoutMs: 60_000 })
      assert.equal(result.code, 0, result.stdout.slice(-750))
      const log = await fs.readFile(path.join(dir, name + '.log'), 'utf8')
      assert.doesNotMatch(log, /Overfull \\[vh]box/)
      const { stdout } = await promisify(execFile)(info, ['-f', '1', '-l', '8', '-box', name + '.pdf'],
        { cwd: dir, env: compilerEnv(info), windowsHide: true, timeout: 12_000, maxBuffer: 512 * 1024, encoding: 'utf8' })
      const angle = name === 'regular' && /Package: pdflscape\b/.test(log) ? 90 : 0
      assert.deepEqual([...stdout.matchAll(/^Page\s+\d+\s+rot:\s+(\d+)/gm)].map(m => +m[1]), [angle, 0, 0, 0, angle, 0])
    }
  })
