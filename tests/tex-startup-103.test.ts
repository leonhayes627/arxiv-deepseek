import test from 'node:test'
import assert from 'node:assert/strict'
import cp from 'node:child_process'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import { ENGINE, resolveBin, runLatex, runBibtex } from '../src/lib/latex/compile'

test('排版和文献处理只调用固定组件，不继承密钥、用户格式文件、命令开关或外部安装器', async t => {
  const before = { ...process.env }
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key]
    Object.assign(process.env, before)
  })
  const root = path.resolve('fixture', 'pdftex')
  Object.assign(process.env, {
    ARXIV_PDFTEX_ROOT: root, DEEPSEEK_API_KEY: 'mock-key-never-in-compiler',
    MIKTEX_BIN: path.resolve('fixture', 'other'), HJFY_BIN: path.resolve('fixture', 'wrong'),
    TEXMFCNF: '.', TEXFORMATS: '.', TEXINPUTS: '.', openout_any: 'a', shell_escape: 't',
    HJFY_DOCX_OUT: 'forbidden', ARXIV_DESKTOP_SESSION: 'session', PATH: '.',
  })
  const calls: { bin: string; args: string[]; opts: cp.SpawnOptions }[] = []
  t.mock.method(cp, 'spawn', (bin: string, args: string[], opts: cp.SpawnOptions) => {
    calls.push({ bin, args, opts })
    const child = new EventEmitter()
    setImmediate(() => child.emit('close', 0))
    return child
  })
  const cwd = path.resolve('fixture', 'article')
  await runLatex(ENGINE, cwd, 'main.tex', { draft: true })
  await runLatex(ENGINE, cwd, 'main.tex')
  await runBibtex(cwd, 'main')
  for (const other of ['xelatex', 'lualatex', 'pdflatex', 'latex', 'tex', 'tlmgr', 'miktex']) {
    assert.equal(resolveBin(other), '')
    await assert.rejects(runLatex(other as typeof ENGINE, cwd, 'main.tex'), /hjfy-pdflatex/)
  }
  assert.equal(calls.length, 3)
  for (const [i, { bin, args, opts }] of calls.entries()) {
    assert.equal(path.dirname(bin), path.join(root, 'bin', 'windows'))
    assert.equal(path.basename(bin, '.exe'), i === 2 ? 'bibtex' : 'hjfy-pdflatex')
    const env = opts.env!
    assert.equal(env.DEEPSEEK_API_KEY, undefined)
    assert.equal(env.HJFY_DOCX_OUT, undefined)
    assert.equal(env.ARXIV_DESKTOP_SESSION, undefined)
    assert.equal(env.TEXINPUTS, undefined)
    assert.equal(env.shell_escape, 'f')
    assert.equal(env.openout_any, 'p')
    assert.equal(env.openin_any, 'p')
    assert.equal(env.MKTEXFMT, '0')
    assert.notEqual(env.TEXMFCNF, '.')
    assert.notEqual(env.TEXFORMATS, '.')
    assert.deepEqual(opts.stdio, ['ignore', 'pipe', 'pipe'])
    assert.equal(opts.windowsHide, true)
    assert.ok(!args.some(a => a.includes('installer')))
    if (i !== 2) {
      for (const flag of ['-no-shell-escape', '-no-parse-first-line', '-progname=pdflatex', '-fmt=pdflatex']) assert.ok(args.includes(flag))
      assert.equal(args.includes('-draftmode'), i === 0)
      assert.equal(args.at(-1), './main.tex')
    } else assert.deepEqual(args, ['main'])
  }
})
