import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { gzipSync } from 'node:zlib'
import { create } from 'tar'
import { downloadSource, findMainTex, installSource, parseMetadata, retryAfterMs, unpackSource } from '../src/lib/arxiv'
import { parseArxivId, paperId, paperUrl, parseRecordId } from '../src/lib/paper-id'
import { injectChinese } from '../src/lib/latex/preamble'
import { scanLatex } from '../src/lib/latex/scan'
import { readReferences } from '../src/lib/latex/references'
import { mathNotation } from '../src/lib/latex/document'

test('网页展开论文数学符号但不展开递归宏', () => {
  const expand = mathNotation(['\\newcommand{\\dmodel}{d_{\\text{model}}}\\def\\loopx{\\loopx}'])
  assert.equal(expand('\\dmodel + \\loopx'), '{d_{\\text{model}}} + \\loopx')
})

test('复制 DOI、带学科标签的引用和 PDF 文件名能归一至同一论文版本', () => {
  const expected = { id: '2501.14787', version: '2' }
  for (const value of [
    'arXiv:2501.14787v2 [cs.LG]', 'arXiv： 2501.14787v2 [cs.CL]。',
    'doi:10.48550/arXiv.2501.14787v2', 'https://doi.org/10.48550/arXiv.2501.14787v2?x=0',
    'https://ar5iv.labs.arxiv.org/html/2501.14787v2#S1', '2501.14787v2.pdf', '2501.14787v2,',
  ]) assert.deepEqual(parseArxivId(value), expected, value)
  assert.equal(parseArxivId('https://arxiv.org/pdf/hep-th%2F9901001.pdf')?.id, 'hep-th/9901001')
  for (const value of [
    'https://wrongdoi.org/10.48550/arXiv.2501.14787', 'https://doi.org/10.123/arXiv.2501.14787',
    'https://arxiv.org/pdf/2501.14787.pdf?query=0 unrelated', 'https://arxiv.org/abs/2501.14787/other',
    '2501.14787 and 2501.14788', 'arXiv:2501.14787v2 [12]', 'D:/local/2501.14787.pdf',
  ]) assert.equal(parseArxivId(value), null, value)
  assert.equal(parseRecordId('2501.14787.pdf'), null)
})

test('同一条交叉引用按中英文分别显示类型与编号', () => {
  const aux = '\\newlabel{demo}{{7}{6}}\n\\newlabel{demo@cref}{{[table][7][]7}{6}}'
  const ref = { raw: '\\cref{demo}', kind: 'ref' as const, display: '' }
  assert.equal(readReferences(aux)(ref), 'Table 7')
  assert.equal(readReferences(aux, false, 'zh')(ref), '表 7')
})

test('Atom 元数据仅取目标论文版本，原样处理 CDATA 并解码单层 XML 实体', () => {
  const feed = `<feed><entry><id>https://arxiv.org/api/errors#id</id><title>Error</title></entry>
    <entry><id>https://arxiv.org/abs/2501.14787v3</id>
    <title type="text">Scaling &amp; Limits &#x3b1; &#946; &#128578; &amp;lt;</title>
    <summary><![CDATA[A & B &amp;
      C]]></summary><published>2025-01-22</published>
    <author><name>A. O&apos;Reilly</name></author><author><name>C &amp; D</name></author>
    <contributor><name>Ignored</name></contributor>
    <arxiv:primary_category term='cs.AI'/></entry></feed>`
  assert.deepEqual(parseMetadata(feed, '2501.14787v3'), {
    title: 'Scaling & Limits α β 🙂 &lt;', abstract: 'A & B &amp; C', authors: ["A. O'Reilly", 'C & D'],
    primaryClass: 'cs.AI', publishedAt: '2025-01-22',
  })
  assert.deepEqual(parseMetadata(feed, '2501.14787v2'), {})
  assert.deepEqual(parseMetadata(feed, '2201.12345'), {})
  assert.equal(parseMetadata(feed, '2501.14787').primaryClass, 'cs.AI')
  assert.equal(retryAfterMs('5'), 5000)
  assert.equal(retryAfterMs('Wed, 21 Oct 2015 07:28:00 GMT', Date.parse('2015-10-21T07:27:50Z')), 10000)
  assert.equal(retryAfterMs(null), null)
  assert.equal(retryAfterMs('not-a-time'), null)
})

test('备用源码站恢复错误页、残缺 gzip 和错误响应，目录只在成功后替换', async t => {
  const parent = await fs.realpath(os.tmpdir())
  const root = await fs.mkdtemp(path.join(parent, 'arxiv-download-test-'))
  t.after(async () => {
    if (path.dirname(root) === parent && path.basename(root).startsWith('arxiv-download-test-')) {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
  const tex = Buffer.from('\\documentclass{article}\n\\begin{document}First sentence.\\end{document}')
  for (const [i, bad] of [Buffer.from('<!DOCTYPE html>oops'), gzipSync(tex).subarray(0, 14), null].entries()) {
    const dest = path.join(root, 'source-' + i)
    const calls: string[] = []
    const result = await downloadSource('hep-th/9901001', '2', dest, false, async url => {
      calls.push(url)
      if (calls.length === 1) {
        if (bad) return bad
        throw new Error('HTTP 502')
      }
      return tex
    })
    assert.equal(result.kind, 'single-tex')
    assert.deepEqual(calls, ['https://arxiv.org/src/hep-th/9901001v2', 'https://export.arxiv.org/src/hep-th/9901001v2'])
    assert.deepEqual(await fs.readFile(path.join(dest, 'main.tex')), tex)
    await assert.rejects(downloadSource('hep-th/9901001', '2', dest, false, async () => tex), /已有完整/)
    await assert.rejects(downloadSource('hep-th/9901001', '2', dest, false, async () => { throw new Error('NOT_FOUND') }), /编号和版本/)
    assert.deepEqual(await fs.readFile(path.join(dest, 'main.tex')), tex)
  }
  const dest = path.join(root, 'partial')
  await fs.mkdir(dest)
  await fs.writeFile(path.join(dest, 'original.bib'), 'valuable')
  await assert.rejects(installSource(dest + '-missing', dest), /ENOENT/)
  assert.equal(await fs.readFile(path.join(dest, 'original.bib'), 'utf8'), 'valuable')
  await downloadSource('2307.09288', undefined, dest, false, async () => tex)
  const preserved = (await fs.readdir(root)).filter(name => name.startsWith('partial-incomplete-'))
  const files = await Promise.all(preserved.map(name => fs.readFile(path.join(root, name, 'source', 'original.bib'), 'utf8').catch(() => '')))
  assert.ok(files.includes('valuable'))
  assert.deepEqual(await fs.readFile(path.join(dest, 'main.tex')), tex)
  assert.ok(!(await fs.readdir(root)).some(name => name.includes('-extract-')))
})

test('解析 arXiv 版本、旧格式编号与链接，拒绝伪装域名、非法月份和尾随文字', () => {
  const expected = { id: '2501.14787', version: '2' }
  for (const s of ['arXiv:2501.14787v2', 'https://arxiv.org/pdf/2501.14787v2.pdf?download=1', '2501.14787v2']) {
    assert.deepEqual(parseArxivId(s), expected)
  }
  assert.equal(paperId('2501.14787v2', '2'), '2501.14787v2')
  assert.equal(paperId('2501.14787', '1'), '2501.14787v1')
  assert.equal(parseArxivId('https://arxiv.org/abs/hep-th/9901001')?.id, 'hep-th/9901001')
  assert.equal(paperUrl('hep-th/9901001'), '/paper/hep-th%2F9901001')
  for (const s of ['https://notarxiv.org/abs/2501.14787', '2501.14787stuff', '2513.11111', '2501.11111v0']) {
    assert.equal(parseArxivId(s), null)
  }
})

test('源码支持 tar、gzip 单文件和原始 TeX，正确识别 PDF 与错误页面', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'arxiv-source-test-'))
  t.after(async () => {
    if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('arxiv-source-test-')) {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
  const tex = Buffer.from('% \\documentclass{revtex}\n\\documentclass{article}\n\\begin{document}Hello world!\\end{document}')
  await fs.writeFile(path.join(root, 'paper.tex'), tex)
  const archive = Buffer.from(await new Response(create({ cwd: root }, ['paper.tex']) as ReadableStream).arrayBuffer())
  for (const [i, data] of [tex, gzipSync(tex), archive, gzipSync(archive)].entries()) {
    const dir = path.join(root, String(i))
    await fs.mkdir(dir)
    await unpackSource(data, dir)
    const main = await findMainTex(dir)
    assert.equal(main.docClass, 'article')
    assert.deepEqual(await fs.readFile(path.join(dir, main.rel)), tex)
  }
  await assert.rejects(unpackSource(Buffer.from('%PDF-1.7'), root), /PDF/)
  await assert.rejects(unpackSource(Buffer.from('<html>Error</html>'), root), /源码/)
  const native = injectChinese(tex.toString())
  assert.ok(native.injected && native.tex.includes('\\documentclass{article}'))
  assert.ok(native.tex.includes('% arxiv-zh: float layout') && !native.tex.includes('{ctex}'))
  assert.ok(scanLatex('% \\begin{document}\nThis is an included section.').segments.length)
})

test('独立公式保留位置但不计入翻译请求，行内小标题独立分段', () => {
  const source = '\\paragraph{Details} Some text.\n\\begin{equation}x^2\\end{equation}'
  let math = ''
  const scan = scanLatex(source, false, (start, end) => { math = source.slice(start, end) })
  assert.equal(math, '\\begin{equation}x^2\\end{equation}')
  assert.equal(scan.segments[0].kind, 'heading')
  assert.equal(scan.segments.some(s => s.payload.includes('x^2')), false)
})
