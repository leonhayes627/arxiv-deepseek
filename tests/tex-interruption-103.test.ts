import assert from 'node:assert/strict'
import cp from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { compilePaper, parseLog } from '../src/lib/latex/compile'

// A late interruption can leave all the lists opened for output and empty,
// even when TeX had read them successfully from the previous pass.
function render(t: test.TestContext, pass: (round: number, file: (ext: string) => string) => number,
  stderr: (round: number) => string[] = () => []) {
  const temp = fs.realpathSync(os.tmpdir())
  const cwd = fs.mkdtempSync(path.join(temp, 'arxiv-tex-retry-'))
  const old = process.env.ARXIV_PDFTEX_ROOT
  process.env.ARXIV_PDFTEX_ROOT = path.join(cwd, 'isolated-tex')
  t.after(() => {
    if (old === undefined) delete process.env.ARXIV_PDFTEX_ROOT
    else process.env.ARXIV_PDFTEX_ROOT = old
    if (path.dirname(cwd) === temp && path.basename(cwd).startsWith('arxiv-tex-retry-')) {
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const file = (ext: string) => path.join(cwd, 'main.' + ext)
  fs.writeFileSync(file('tex'), '\\documentclass{article}\n\\begin{document}A\\end{document}')
  let round = 0
  t.mock.method(cp, 'spawn', (_bin: string, _args: string[], options: cp.SpawnOptions) => {
    assert.equal(options.cwd, cwd)
    const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter() })
    fs.writeFileSync(file('log'), 'AZP:1:1:1:1:1\n')
    const code = pass(++round, file)
    setImmediate(() => {
      for (const part of stderr(round)) child.stderr.emit('data', Buffer.from(part))
      child.emit('close', code)
    })
    return child
  })
  return compilePaper({ cwd, mainFile: 'main.tex', withBibtex: false })
}

const valid = '%PDF-1.5\nrendered page\n%%EOF\n'

test('中断后同时恢复目录、图表清单、书签与引用，不重用截断的单项文件', async t => {
  const extensions = ['aux', 'toc', 'lof', 'lot', 'out']
  const actual: string[] = []
  const result = await render(t, (round, file) => {
    if (round === 4) {
      for (const ext of extensions) actual.push(fs.readFileSync(file(ext), 'utf8'))
      fs.writeFileSync(file('pdf'), valid)
      return 0
    }
    for (const ext of extensions) fs.writeFileSync(file(ext), round === 3 ? '' : ext + round)
    return round === 3 ? 1 : 0
  })
  assert.equal(result.rounds, 4)
  assert.ok(result.ok)
  assert.deepEqual(actual, extensions.map(ext => ext + 2))
})

test('首次编译中断后不读取损坏的新目录，也不改动其他文件或大型引用文件', async t => {
  let observed: unknown
  const result = await render(t, (round, file) => {
    if (round === 1) {
      fs.writeFileSync(file('toc'), '\\contentsline {section}{')
      fs.writeFileSync(file('aux'), '\\newlabel{a')
      fs.writeFileSync(file('bbl'), 'reference')
      fs.writeFileSync(file('out'), 'x'.repeat(4_000_001))
      return 1
    }
    if (round === 2) observed = ['toc', 'aux', 'bbl', 'out'].map(ext =>
      fs.existsSync(file(ext)) ? fs.statSync(file(ext)).size : 0)
    if (round === 4) fs.writeFileSync(file('pdf'), valid)
    return 0
  })
  assert.ok(result.ok)
  assert.deepEqual(observed, [0, 0, 9, 4_000_001])
})

test('重试进程虽然返回成功，但未重写上次中断的 PDF 时不交付旧文件', async t => {
  const result = await render(t, (round, file) => {
    if (round === 3) {
      fs.writeFileSync(file('pdf'), valid)
      return 1
    }
    return 0
  })
  assert.equal(result.ok, false)
  assert.equal(result.pdfPath, undefined)
  assert.match(result.errors[0].message, /新 PDF/)
})

test('进程返回成功仍要拒绝缺少尾部标记的截断 PDF', async t => {
  const result = await render(t, (round, file) => {
    if (round === 3) fs.writeFileSync(file('pdf'), '%PDF-1.7\npartial stream')
    return 0
  })
  assert.equal(result.ok, false)
  assert.equal(result.pdfPath, undefined)
})

const fatal = 'dvipdfmx:fatal: Cannot proceed without .vf or "physical" font for PDF output...\r\nNo output PDF file written.\r\n'

test('排版末尾驱动缺字库时保留可操作的提示，不截掉长日志末尾或误当作编译中断', async t => {
  const n = 1_010_000
  const result = await render(t, round => round === 3 ? 1 : 0, round => round === 3 ? [
    'x'.repeat(n), '\n[2Trying to make PK font MnSymbolA10 at 600 DPI...\r\n',
    'C:/Users/examplename/Private/run.log\r\n', fatal,
  ] : [])
  assert.equal(result.rounds, 3)
  assert.equal(result.ok, false)
  assert.equal(result.errors[0].kind, 'font-map')
  assert.match(result.errors[0].message, /MnSymbolA10.*刷新字体映射/)
  assert.doesNotMatch(result.errors[0].message, /Users|Private|examplename/)
})

test('明确磁盘已满时不重试第二遍草稿，保留提示', async t => {
  const result = await render(t, round => round === 2 ? 1 : 0, round => round === 2 ? ['No space left on device\r\n'] : [])
  assert.equal(result.ok, false)
  assert.equal(result.rounds, 2)
  assert.equal(result.errors[0].kind, 'disk-full')
  assert.match(result.errors[0].message, /磁盘空间/)
})

test('普通字体警告、缺字、论文中的提示文字不触发字体映射失败，路径不得成为提示', () => {
  assert.deepEqual(parseLog('Trying to make PK font cmr10 at 600 DPI...\nOutput written on main.pdf.'), [])
  assert.deepEqual(parseLog('Missing character: There is no x in font ABC.\nNo output PDF file written.'), [])
  assert.deepEqual(parseLog('Here is an example of an error: No space left on device.\n'), [])
  assert.deepEqual(parseLog(fatal.split('\r')[0]), [])
  const error = parseLog('Trying to make PK font ../private at 600 DPI\n' + fatal)[0]
  assert.equal(error.kind, 'font-map')
  assert.doesNotMatch(error.message, /private/)
  assert.match(parseLog('Could not locate a virtual/physical font for TFM "cmr10"\n' + 'x' + fatal)[0].message, /cmr10/)
})
