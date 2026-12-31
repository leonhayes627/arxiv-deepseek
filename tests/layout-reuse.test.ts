import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import undici from 'undici'
import { compilePaper, installedEngines, resolveBin } from '../src/lib/latex/compile'
import { privateRoot } from '../src/lib/latex/tex-runtime'

test('已有整篇 PDF 包装稿可免费试排和重排，正式翻译复用同一次通过的检查', {
  skip: (!privateRoot() || !installedEngines().length || !resolveBin('pdftotext') || !resolveBin('pdftoppm')) && '需要完整的排版组件',
  timeout: 90000,
}, async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-cover-'))
  t.after(async () => {
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-cover-') && await fs.realpath(dir) === dir) {
      await fs.rm(dir, { recursive: true, maxRetries: 3, force: true })
    }
  })
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.DEEPSEEK_API_KEY = 'offline-pdf-wrapper-fixture'
  delete process.env.ARXIV_TEXMF
  const network = t.mock.method(undici, 'fetch', () => { throw new Error('unexpected download') })
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url)
    assert.equal(url, 'https://api.deepseek.com/chat/completions')
    assert.doesNotMatch(String(init.body), /中文排版测试样本/)
    return new Response(null, { status: 402 })
  })
  const p = await import('../src/lib/paths')
  assert.equal(p.CACHE_ROOT, dir)
  const { enqueue, activeJobCount, getState, recompileCachedPaper, getSegments } = await import('../src/lib/pipeline')
  const id = '2407.34567'
  const sample = 'preview-' + id
  const wait = async (record: string) => {
    for (let i = 0; i < 3000 && activeJobCount(); i++) await delay(15)
    assert.equal(activeJobCount(), 0)
    return (await getState(record))!
  }
  const cwd = path.join(dir, 'fixture')
  await fs.mkdir(cwd)
  const tex = [
    '\\documentclass{article}', '\\begin{document}',
    'A series of experiments demonstrates the accuracy of the proposed method.',
    'The following section discusses the relationship between the two procedures.',
    'In particular, the current setting improves performance across different scales.',
    '\\end{document}',
  ].join('\n')
  await fs.writeFile(path.join(cwd, 'full.tex'), tex)
  const pdf = await compilePaper({ cwd, mainFile: 'full.tex', sourceFiles: ['full.tex'] })
  assert.ok(pdf.ok && pdf.pdfPath, pdf.errors[0]?.message)
  const cover = '\\documentclass{article}\n\\usepackage{pdfpages}\n\\begin{document}\n' +
    '\\includepdf[pages=1-last]{full.pdf}\n\\end{document}'
  const source = p.srcDir(sample)
  await fs.mkdir(source, { recursive: true })
  await fs.writeFile(path.join(source, 'main.tex'), cover)
  await fs.copyFile(pdf.pdfPath, path.join(source, 'full.pdf'))
  await enqueue(id, true)
  const preview = await wait(sample)
  assert.equal(preview.stage, 'done', preview.error?.message)
  assert.equal(preview.pdfSource?.pages, 1)
  assert.equal(preview.layout?.status, 'pass')
  assert.equal(await p.activeSourceDir(sample), p.wrappedPdfDir(sample))
  assert.deepEqual(await fs.readFile(path.join(p.wrappedPdfDir(sample), 'original.pdf')), await fs.readFile(pdf.pdfPath))
  assert.equal((await recompileCachedPaper(sample))?.stage, 'done')
  assert.equal(await fs.readFile(path.join(source, 'main.tex'), 'utf8'), cover)
  assert.deepEqual(await fs.readFile(path.join(source, 'full.pdf')), await fs.readFile(pdf.pdfPath))
  assert.equal(calls.length, 0)
  await enqueue(id)
  const result = await wait(id)
  assert.equal(result.error?.code, 'DEEPSEEK_402', result.error?.message)
  assert.equal(result.pdfSource?.pages, 1)
  assert.ok(result.notes?.some(note => note.includes('复用本次启动')), result.notes?.join('\n'))
  assert.ok(calls.length)
  assert.equal(network.mock.callCount(), 0)
  assert.ok((await getSegments(id)).every(row => !row.zhPayload?.includes('中文排版测试样本')))
})
