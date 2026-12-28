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
  const bin = path.join(dir, 'miktex', 'bin', 'x64')
  const config = path.join(dir, 'miktex', 'config')
  const old = process.env.MIKTEX_BIN
  t.after(() => {
    if (old === undefined) delete process.env.MIKTEX_BIN
    else process.env.MIKTEX_BIN = old
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  process.env.MIKTEX_BIN = bin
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
    assert.notEqual(installer, args.includes('--disable-installer'))
    calls.push({ bib, installer })
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter() })
    const failed = !installer && ((mode === 'bibtex' && bib) || (mode === 'tex' && calls.length === 1))
    if (!bib) {
      fs.writeFileSync(file('log'), failed ? "! LaTeX Error: File `" + missing + "' not found.\n" : 'AZP:1:1:1:1:1\n')
      if (!args.includes('-no-pdf')) fs.writeFileSync(file('pdf'), '%PDF-1.4\nok\n%%EOF\n')
    }
    setImmediate(() => {
      if (bib && failed) child.stdout.emit('data', Buffer.from("I couldn't open style file " + missing + '\r\n---line 12 of file main.aux'))
      child.emit('close', failed ? 1 : 0)
    })
    return child
  })
  return async (input: string, enableInstaller?: boolean) => {
    calls.length = 0
    missing = input
    const res = await compilePaper({ cwd, mainFile: 'main.tex', sourceFiles: ['main.tex'],
      withBibtex: mode === 'bibtex', enableInstaller })
    return { res, calls: calls.slice() }
  }
}

test('MiKTeX 只为正式发行清单中的附属输入重试，成功后恢复本地编译', async t => {
  const run = rig(t, 'tex')
  for (const filename of ['binhex.tex', 'known.def', 'missing.sty']) {
    const out = await run(filename)
    assert.ok(out.res.ok, filename)
    assert.deepEqual(out.calls.map(call => call.installer), [false, true, false, false])
  }
  for (const filename of ['intro.tex', 'manuscript.tex', 'example.tex', 'x/binhex.tex', 'hex.tex', '../binhex.tex', 'not-binhex.tex']) {
    const out = await run(filename)
    assert.equal(out.res.ok, false, filename)
    assert.equal(out.calls.length, 1)
  }
  const blocked = await run('binhex.tex', false)
  assert.equal(blocked.res.ok, false)
  assert.deepEqual(blocked.calls, [{ bib: false, installer: false }])
})

test('MiKTeX 缺少正式的 BibTeX 样式时只补跑一次，离线模式和作者私有样式均不启用安装', async t => {
  const run = rig(t, 'bibtex')
  for (const [filename, permitted, retry] of [
    ['amsplain.bst', undefined, true], ['amsplain.bst', false, false],
    ['custom.bst', undefined, false], ['../amsplain.bst', undefined, false],
  ] as const) {
    const out = await run(filename, permitted)
    assert.ok(out.res.ok)
    assert.deepEqual(out.calls.filter(call => call.bib).map(call => call.installer), retry ? [false, true] : [false])
    assert.ok(out.calls.filter(call => !call.bib).every(call => !call.installer))
  }
})
