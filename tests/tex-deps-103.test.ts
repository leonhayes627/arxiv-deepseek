import assert from 'node:assert/strict'
import cp from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { compilePaper } from '../src/lib/latex/compile'

function rig(t: TestContext, mode: 'tex' | 'bibtex') {
  const temp = fs.realpathSync(os.tmpdir())
  const dir = fs.mkdtempSync(path.join(temp, 'arxiv-deps-'))
  const cwd = path.join(dir, 'article')
  const bin = path.join(dir, 'bin', 'windows')
  const config = path.join(dir, 'miktex', 'config')
  const old = process.env.ARXIV_PDFTEX_ROOT
  t.after(() => {
    if (old === undefined) delete process.env.ARXIV_PDFTEX_ROOT
    else process.env.ARXIV_PDFTEX_ROOT = old
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  process.env.ARXIV_PDFTEX_ROOT = dir
  for (const folder of [cwd, bin, config]) fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(config, 'package-manifests.ini'), [
    '[binhex]', 'run[]=texmf/tex/generic/binhex/binhex.tex',
    'run[]=texmf/tex/latex/example/known.def',
    'run[]=texmf/doc/latex/binhex/manuscript.tex',
    'doc[]=texmf/tex/latex/example/example.tex',
    'run[]=texmf/tex/latex/strange/not-binhex.tex.disabled',
    'run[]=texmf/bibtex/bst/amscls/amsplain.bst',
  ].join('\r\n'))
  const file = (ext: string) => path.join(cwd, 'main.' + ext)
  fs.writeFileSync(file('tex'), '\\documentclass{article}\n\\begin{document}A\\end{document}')
  const calls: { bib: boolean; installer: boolean }[] = []
  let missing = ''
  t.mock.method(cp, 'spawn', (exe: string, args: string[], options: cp.SpawnOptions) => {
    assert.equal(options.cwd, cwd)
    assert.equal(path.dirname(exe), bin)
    const bib = path.basename(exe).startsWith('bibtex')
    const installer = args.includes('--enable-installer')
    assert.equal(installer, false)
    assert.equal(args.includes('--disable-installer'), false)
    if (!bib) assert.ok(args.includes('-no-shell-escape'))
    calls.push({ bib, installer })
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter() })
    const failed = !installer && ((mode === 'bibtex' && bib) || (mode === 'tex' && calls.length === 1))
    if (!bib) {
      fs.writeFileSync(file('log'), failed ? "! LaTeX Error: File `" + missing + "' not found.\n" : 'AZP:1:1:1:1:1\n')
      if (!args.includes('-draftmode')) fs.writeFileSync(file('pdf'), '%PDF-1.4\nok\n%%EOF\n')
    }
    setImmediate(() => {
      if (bib && failed) child.stdout.emit('data', Buffer.from("I couldn't open style file " + missing + '\r\n---line 12 of file main.aux'))
      child.emit('close', failed ? 1 : 0)
    })
    return child
  })
  return async (input: string) => {
    calls.length = 0
    missing = input
    const res = await compilePaper({ cwd, mainFile: 'main.tex', sourceFiles: ['main.tex'],
      withBibtex: mode === 'bibtex' })
    return { res, calls: calls.slice() }
  }
}

test('缺包和路径报错都只在本地处理，不启动外部安装器', async t => {
  const run = rig(t, 'tex')
  for (const filename of ['binhex.tex', 'known.def', 'missing.sty', 'intro.tex', 'manuscript.tex',
    'example.tex', 'x/binhex.tex', '../binhex.tex', 'not-binhex.tex']) {
    const out = await run(filename)
    assert.equal(out.res.ok, false, filename)
    assert.deepEqual(out.calls, [{ bib: false, installer: false }])
  }
})

test('本地 BibTeX 不会因缺少引用样式而安装包或发起网络请求', async t => {
  const run = rig(t, 'bibtex')
  for (const filename of ['amsplain.bst', 'custom.bst', '../amsplain.bst']) {
    const out = await run(filename)
    assert.ok(out.res.ok)
    assert.match(out.res.bibliographyWarning ?? '', /参考文献.*免费重新编译/)
    if (filename.startsWith('..')) assert.doesNotMatch(out.res.bibliographyWarning!, /amsplain|\.\./)
    else assert.ok(out.res.bibliographyWarning?.includes(filename))
    assert.deepEqual(out.calls.filter(call => call.bib), [{ bib: true, installer: false }])
    assert.ok(out.calls.every(call => !call.installer))
  }
})
