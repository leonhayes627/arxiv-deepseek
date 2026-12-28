import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { findMainTex } from '../src/lib/arxiv'
import { documentOrder } from '../src/lib/latex/document'
import { prepareSegments } from '../src/lib/latex/segments'
import { decodeTex } from '../src/lib/latex/source'

const tex = String.raw
const main = tex`\documentclass{article}
\begin{document}
\input{chapters/body}
\end{document}`

test('UTF-16 只按明确的字节顺序标记读取，保留 Unicode、换行和段落位置', async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-bom-'))
  t.after(async () => {
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-bom-'))
      await fs.rm(dir, { recursive: true, force: true })
  })
  const name = path.join(dir, 'article.tex')
  const source = '\ufeff' + main.replaceAll('\n', '\r\n')
  const chapter = '\ufeff% 中文注释 😀\nAn extensive quantitative comparison follows.'
  for (const bigEndian of [false, true]) {
    const encode = (value: string) => {
      const bytes = Buffer.from(value, 'utf16le')
      return bigEndian ? bytes.swap16() : bytes
    }
    const original = encode(source)
    await fs.writeFile(name, original)
    assert.deepEqual(await findMainTex(dir), { rel: 'article.tex', docClass: 'article' })
    assert.deepEqual(await fs.readFile(name), original)
    assert.equal(decodeTex(original), source)
    assert.equal(decodeTex(encode(chapter)), chapter)
    const files = new Map([['article.tex', decodeTex(original)], ['chapters/body.tex', decodeTex(encode(chapter))]])
    const grouped = prepareSegments(files, [], { id: '2501.00002' }, 'article.tex')
    const ordered = documentOrder('article.tex', files, [...grouped.values()].flat())
    assert.equal(ordered.length, 1)
    const row = ordered[0]
    assert.equal(row.file, 'chapters/body.tex')
    assert.equal(row.start, chapter.indexOf('An extensive'))
    assert.equal(chapter.slice(row.start, row.end), row.origLatex)
  }
  for (const bytes of [Buffer.from('ABC', 'utf16le'), Buffer.from([255, 254, 0, 0, 65, 0, 0, 0]),
    Buffer.from([255, 254, 0, 216]), Buffer.from([255, 254, 65])]) {
    assert.equal(decodeTex(bytes), bytes.toString('latin1'))
  }
})

test('只恢复以注释开头且无 LF 的旧 Mac 稿，混合换行及已有可见文本保持原位', () => {
  const original = '\ufeff% source\r% chapter\r' + main.replaceAll('\n', '\r')
  const actual = decodeTex(Buffer.from(original))
  assert.equal(actual.length, original.length)
  assert.equal(actual, original.replace(/\r/g, '\n'))
  const files = new Map([['main.tex', actual], ['chapters/body.tex', 'A complete chapter follows.']])
  assert.deepEqual(documentOrder('main.tex', files, [{ file: 'chapters/body.tex', start: 0 }]).map(s => s.file),
    ['chapters/body.tex'])
  for (const text of ['\ufeff% comment\r\n' + main, '% mixed\rbody\n' + main, 'Existing sentence.\r\rMore prose.',
    'Café — 论文 📝', 'A replacement character \ufffd is intentional.']) {
    assert.equal(decodeTex(Buffer.from(text)), text)
  }
})

test('不让示例、注释和关闭分支中的编码声明破坏西文作者名', () => {
  for (const sample of [
    tex`% \begin{CJK}{GBK}`,
    tex`\verb|\begin{CJK}{GBK}|`,
    tex`\iffalse\usepackage[GBK]{inputenc}\fi`,
    tex`\begin{minted}{tex}
\usepackage[GBK]{inputenc}
\end{minted}`,
  ]) {
    const text = sample + '\nMüller and an étude.'
    assert.equal(decodeTex(Buffer.from(text, 'latin1')), text)
  }
})

test('仅在 inputenc 明示时支持旧稿中欧、土耳其语、Mac 和西里尔字符集', () => {
  for (const [encoding, bytes, value] of [
    ['cp1250', '\xa3\xf3d\x9f', 'Łódź'], ['latin5', '\xd0', 'Ğ'],
    ['applemac', '\x8e', 'é'], ['koi8-r', '\xd1', 'я'], ['GBK', '\xd6\xd0\xce\xc4', '中文'],
  ]) {
    const head = '\\usepackage % input encoding\n [' + encoding + ']{inputenc}\n'
    assert.equal(decodeTex(Buffer.from(head + bytes, 'latin1')), head + value)
    assert.equal(decodeTex(Buffer.from(head + value, 'utf8')), head + value)
  }
  assert.equal(decodeTex(Buffer.from('S\xa1\xaf93-M\xa1\xaf96', 'latin1')), 'S’93-M’96')
})
