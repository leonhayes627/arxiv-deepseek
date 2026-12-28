import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { gzipSync } from 'node:zlib'
import { Header } from 'tar'
import { downloadSource, findMainTex, unpackSource } from '../src/lib/arxiv'
import { decodeTex } from '../src/lib/latex/source'

async function sandbox(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'arxiv-import-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

const tex = String.raw
const paper = tex`% This is a complete single-file submission.
\documentclass{article}
\title{Bilingual abstracts 及图表}
\begin{document}
The measured contrast agrees with the prediction.
\end{document}`
const le = (source: string) => Buffer.from('\ufeff' + source, 'utf16le')

test('裸文件或 gzip 中带 BOM 的 UTF-16 论文直接采用原稿，避免两次重试和回退 PDF', async t => {
  const root = await sandbox(t)
  for (const endian of ['le', 'be']) for (const zip of [false, true]) {
    const dir = path.join(root, endian + (zip ? '-zip' : '-raw'))
    const bytes = endian === 'be' ? le(paper).swap16() : le(paper)
    let requests = 0
    const result = await downloadSource('2307.09288', '2', dir, false, async url => {
      assert.equal(url, 'https://arxiv.org/src/2307.09288v2')
      requests++
      return zip ? gzipSync(bytes) : bytes
    })
    assert.equal(requests, 1)
    assert.equal(result.kind, zip ? 'gzip' : 'single-tex')
    const saved = await fs.readFile(path.join(dir, 'main.tex'))
    assert.deepEqual(saved, bytes)
    assert.equal(decodeTex(saved), '\ufeff' + paper)
    assert.deepEqual(await findMainTex(dir), { rel: 'main.tex', docClass: 'article' })
  }
})

test('单文件导入仍拒绝二进制、截断、字节序不明的内容和代理错误页', async t => {
  const dir = await sandbox(t)
  for (const bytes of [
    le(paper).subarray(0, -1), Buffer.from(paper, 'utf16le'), le('\0' + paper),
    Buffer.concat([le(paper), Buffer.from([0, 216])]), le('hello'), le('% \\documentclass{article}'),
    le('  <html>' + paper + '</html>'), le('<?xml version="1.0"?>' + paper),
    le('{"error":"check"}\n' + paper), le('502 Bad Gateway\n' + paper),
  ]) {
    await assert.rejects(unpackSource(bytes, dir), /源码/)
    assert.deepEqual(await fs.readdir(dir), [])
  }
})

test('主文入口选择也遵守注释续行，避免单独编译被引入的附属文档', async t => {
  const dir = await sandbox(t)
  await fs.writeFile(path.join(dir, 'main.tex'), paper)
  await fs.writeFile(path.join(dir, 'study.tex'), tex`\documentclass{report}
\begin{document}
\input{ma% continue
  in}
\end{document}`)
  assert.deepEqual(await findMainTex(dir), { rel: 'study.tex', docClass: 'report' })
})

// Build independent member names even on a case-insensitive test machine.
function tarFiles(files: [string, string][]) {
  const blocks: Buffer[] = []
  for (const [name, value] of files) {
    const header = Buffer.alloc(512)
    const content = Buffer.from(value)
    new Header({ type: 'File', path: name, size: content.length, mode: 0o644 }).encode(header)
    blocks.push(header, content, Buffer.alloc((512 - content.length % 512) % 512))
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)])
}

function insensitiveTarget(t: TestContext) {
  const stat = fs.stat.bind(fs)
  t.mock.method(fs, 'stat', (file: string, options?: object) =>
    stat(typeof file === 'string' ? file.replace('.arxiv-CASE-', '.arxiv-case-') : file, options))
}

test('同名章节或插图在大小写不敏感的磁盘不能互相覆盖，解包前验证内容', async t => {
  const dir = await sandbox(t)
  insensitiveTarget(t)
  for (const files of [
    [['./parts/A.tex', 'First chapter'], ['parts/a.tex', 'Other chapter']],
    [['plots/A.pdf', 'A'.repeat(8400)], ['Plots/a.PDF', 'A'.repeat(8399) + 'B']],
    [['index.tex', ''], ['Index.tex', 'Main text']],
  ] as [string, string][][]) {
    const input = tarFiles([['main.tex', paper], ...files])
    await assert.rejects(unpackSource(input, dir), /同名文件/)
    assert.deepEqual(await fs.readdir(dir), [])
  }
  const ok = tarFiles([['main.tex', paper], ['Figs/A.jpg', 'data'], ['figs/a.JPG', 'data'],
    ['figs/B.jpg', 'other'], ['more/b.jpg', 'different']])
  assert.equal((await unpackSource(ok, dir)).kind, 'tar')
  assert.deepEqual(await findMainTex(dir), { rel: 'main.tex', docClass: 'article' })
  assert.equal(await fs.readFile(path.join(dir, 'more/b.jpg'), 'utf8'), 'different')
})

test('内容冲突只尝试同版官方 PDF，原稿有非法路径或本地卷不可用则停止', async t => {
  const root = await sandbox(t)
  const target = path.join(root, 'source')
  insensitiveTarget(t)
  const files: [string, string][] = [['main.tex', paper], ['P.png', 'one'], ['p.png', 'two']]
  const calls: string[] = []
  const request = async (url: string) => {
    calls.push(url)
    if (url.includes('/pdf/')) throw new Error('NOT_FOUND')
    return gzipSync(tarFiles(files))
  }
  const run = () => downloadSource('2307.09288', '3', target, false, request)
  await assert.rejects(run(), /同名文件.*PDF/)
  assert.deepEqual(calls, ['https://arxiv.org/src/2307.09288v3', 'https://arxiv.org/pdf/2307.09288v3'])
  assert.deepEqual(await fs.readdir(root), [])
  calls.length = 0
  files.push(['../unsafe.txt', 'unsafe'])
  await assert.rejects(run(), /不安全/)
  assert.deepEqual(calls, ['https://arxiv.org/src/2307.09288v3'])
  files.pop()
  calls.length = 0
  const mkdir = fs.mkdtemp.bind(fs)
  t.mock.method(fs, 'mkdtemp', async (prefix: string) => {
    if (prefix.endsWith('.arxiv-case-')) throw Object.assign(new Error('模拟空间不足'), { code: 'ENOSPC' })
    return mkdir(prefix)
  })
  await assert.rejects(run(), /空间不足/)
  assert.deepEqual(calls, ['https://arxiv.org/src/2307.09288v3'])
  assert.deepEqual(await fs.readdir(root), [])
})
