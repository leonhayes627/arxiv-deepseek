import test from 'node:test'
import assert from 'node:assert/strict'
import cp from 'node:child_process'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import { runLatex, runBibtex } from '../src/lib/latex/compile'

test('离线 MiKTeX 试编和引用编译显式禁用自动维护，TeX Live 不接收 MiKTeX 参数', async t => {
  const old = process.env.MIKTEX_BIN
  const other = process.env.DEEPSEEK_API_KEY
  t.after(() => {
    if (old === undefined) delete process.env.MIKTEX_BIN
    else process.env.MIKTEX_BIN = old
    if (other === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = other
  })
  const calls: { bin: string; args: string[]; opts: cp.SpawnOptions }[] = []
  t.mock.method(cp,'spawn',(bin: string,args: string[],opts: cp.SpawnOptions)=>{
    calls.push({bin,args,opts})
    const child = new EventEmitter()
    setImmediate(() => child.emit('close',0))
    return child
  })
  process.env.DEEPSEEK_API_KEY = 'mock-key-never-in-compiler'
  process.env.MIKTEX_BIN = path.resolve('fixture','MiKTeX','bin')
  const cwd = path.resolve('fixture','article')
  await runLatex('xelatex',cwd,'main.tex',{ enableInstaller:false,draft:true })
  await runLatex('lualatex',cwd,'main.tex',{ enableInstaller:false })
  await runBibtex(cwd,'main')
  await runLatex('xelatex',cwd,'main.tex',{ enableInstaller:true })
  process.env.MIKTEX_BIN = path.resolve('fixture','texlive','bin')
  await runLatex('xelatex',cwd,'main.tex',{ enableInstaller:false })
  await runBibtex(cwd,'main')
  assert.equal(calls.length,6)
  for (const {args,opts} of calls.slice(0,3)) {
    assert.ok(args.includes('--disable-installer'))
    assert.ok(args.includes('--miktex-disable-maintenance'))
    assert.ok(args.includes('--miktex-disable-diagnose'))
    assert.equal(opts.env?.DEEPSEEK_API_KEY,undefined)
    assert.deepEqual(opts.stdio,['ignore','pipe','pipe'])
  }
  assert.ok(calls[0].args.includes('-no-pdf'))
  assert.equal(calls[2].args.at(-1),'main')
  assert.ok(calls[3].args.includes('--enable-installer'))
  assert.ok(!calls[3].args.includes('--disable-installer'))
  for (const {args} of calls.slice(4)) assert.ok(!args.some(s=>/installer|miktex/.test(s)))
  for (const call of calls) {
    if (!call.bin.includes('bibtex')) assert.ok(call.args.includes('-no-shell-escape'))
  }
})
