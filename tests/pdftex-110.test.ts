import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { ENGINE, blockedRepair, compilerEnv, parseLog, resolveBin, runLatex } from '../src/lib/latex/compile'
import { prepareEps } from '../src/lib/latex/eps'
import { nativeCompatibility } from '../src/lib/latex/native-compat'
import { pdftexProse } from '../src/lib/latex/pdftex-prose'
import { prepareSegments } from '../src/lib/latex/segments'
import type { Segment } from '../src/lib/types'

const tex = String.raw
const paper = (text: string) => '\\documentclass{article}\n\\begin{document}\n' + text + '\n\\end{document}'
const prepare = (text: string, previous: Segment[] = []) =>
  prepareSegments(new Map([['main.tex', paper(text)]]), previous, { id: '2401.01234' }, 'main.tex').get('main.tex')![0]

test('pdfTeX 字体嵌入失败与正文无关，不回退已翻译的段落', () => {
  for (const log of [
    '! pdfTeX error: hjfy-pdflatex.exe (file stmary10): Font stmary10 at 600 not found',
    './paper.tex:108: pdfTeX error (font expansion): Font xyz-Regular not found',
  ]) {
    const errors = parseLog(log)
    assert.equal(errors[0].kind, 'font-map')
    assert.ok(blockedRepair({ ok: false, rounds: 3, log, errors }))
  }
  assert.equal(parseLog('Font stmary10 at 600 not found').length, 0)
})

test('没有系统中文字体时使用配套字体，路径不进入 TeX 参数', t => {
  const win = process.env.SystemRoot
  t.after(() => { if (win) process.env.SystemRoot = win; else delete process.env.SystemRoot })
  process.env.SystemRoot = path.resolve('empty-windows-fixture')
  const root = path.resolve('standalone reader')
  const bin = path.join(root, 'bin', 'windows', ENGINE + '.exe')
  const env = compilerEnv(bin, root)
  const fonts = root.replaceAll('\\', '/') + '/cjk/'
  assert.equal(env.HJFY_CJK_SERIF, fonts + 'NotoSerifCJKsc-Regular.otf')
  assert.equal(env.HJFY_CJK_SERIF_BOLD, fonts + 'NotoSansCJKsc-Bold.otf')
  assert.equal(env.HJFY_CJK_MONO, env.HJFY_CJK_SERIF)
  assert.equal(compilerEnv(path.join(root, 'bibtex.exe'), root).HJFY_CJK_SERIF, undefined)
})

test('无花括号的拉丁重音和字母一起保护，旧版校对只在原文相同时复用', () => {
  const text = tex`The caf\'e model gives a useful result in this example.`
  const old = prepare(text)
  assert.equal(old.tokens[0].raw, tex`\'e`)
  assert.equal(old.tokens[0].display, 'é')
  old.tokens[0] = { kind: 'cmd', raw: tex`\'`, display: '' }
  old.payload = old.payload.replace('⟦0⟧', '⟦0⟧e')
  old.status = 'done'
  old.reviewed = true
  old.zhPayload = '这个 caf⟦0⟧e 模型能给出有用的结果。'
  const saved = prepare(text, [old])
  assert.equal(saved.zhPayload, old.zhPayload)
  assert.equal(saved.reviewed, true)
  assert.equal(saved.zhLatex, tex`这个 caf\'e 模型能给出有用的结果。`)
  assert.equal(prepare(text.replace('useful', 'different'), [old]).zhPayload, undefined)
  assert.equal(pdftexProse(saved, tex`正文\'字 % \'字`), tex`正文字 % \'字`)
})

test('字母列表允许换行，地址、作者、引用、代码及校对内容保留', () => {
  const source = tex`\texttt{\{quinn, sam\}@example.org} \mbox{Q. Li}, \mbox{S. Lin}, \mbox{J. Zhang}`
  const row = { ...prepare('A sentence that has several ordinary words.'), origLatex: source }
  const translated = source.replaceAll(', ', '、')
  assert.equal(pdftexProse(row, translated), source)
  assert.equal(pdftexProse({ ...row, reviewed: true }, translated.split(' ')[0]), translated.split(' ')[0])
  const tail = tex`\texttt{A、B} \ref{A、B} \url{A、B} \citep{A、B} \href{A、B}{地址} % C、D`
  assert.equal(pdftexProse(row, 'A、B ' + tail), 'A、\\allowbreak{}B ' + tail)
})

test('允许长坐标序列在成对括号之间换行，不动分组或短公式', () => {
  const raw = tex`$(0,\,1),\,(0,\,2),\,(3,\,4),\,(5,\,6),\,(7,\,8)$`
  const row = prepare('The locations are ' + raw + ' in our coordinate system.')
  const output = pdftexProse(row, raw)
  assert.equal(output.split('\\allowbreak{}').length, 5)
  assert.equal(output.replaceAll('\\allowbreak{}', ''), raw)
  for (const value of [raw.replace('$(0', '$\\left[(0').replace('8)$', '8)\\right]$'), raw.slice(0, 18) + '$']) {
    assert.equal(pdftexProse({ ...row, tokens: [{ raw: value, kind: 'math', display: '' }] }, value), value)
  }
})

test('链接里的波浪号显示正确，同时保留原链接、注释和字面量', () => {
  const literal = tex`\verb|\url{https://example.org/∼dir}|`
  const text = paper(tex`\url{https://example.org/~dir} \url{https://example.org/∼dir} ` + literal)
  const fixed = nativeCompatibility(text, [])
  assert.ok(fixed.includes(tex`\urlstyle{tt}`))
  assert.ok(fixed.includes(tex`\href{https://example.org/∼dir}`))
  assert.ok(fixed.includes(tex`\ensuremath{\sim}`))
  assert.ok(fixed.includes(literal))
})

test('EPS 批处理尊重任务取消，拒绝越界文件名', async () => {
  const names = ['../external.eps', 'C:/absolute.eps', '/absolute.eps', 'ok.pdf']
  assert.deepEqual(await prepareEps('unused', names), { files: names, converted: 0 })
  await assert.rejects(prepareEps('unused', [], AbortSignal.abort()), { name: 'AbortError' })
})

const root = path.dirname(path.dirname(path.dirname(resolveBin(ENGINE))))
test('真实 EPS 在中文路径转换，通过安全模式生成 PDF 并保留现有图片', {
  skip: process.platform !== 'win32' || !existsSync(path.join(root, 'tlpkg/tlgs/bin/gswin64c.exe')),
}, async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), '本地 试排-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 }))
  const build = path.join(tmp, 'build')
  const dir = path.join(build, 'figure set')
  await fs.mkdir(dir, { recursive: true })
  const eps = '%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 120 40\n10 8 moveto 80 22 lineto stroke\nshowpage\n%%EOF\n'
  await fs.writeFile(path.join(dir, 'test.eps'), eps)
  await fs.writeFile(path.join(build, 'keep.eps'), eps)
  await fs.writeFile(path.join(build, 'keep.pdf'), 'unchanged')
  await fs.writeFile(path.join(build, 'unused.eps'), 'This is a text file, not an illustration.')
  const result = await prepareEps(build, ['figure set/test.eps', 'keep.eps', 'keep.pdf', 'unused.eps'])
  assert.equal(result.converted, 1)
  assert.deepEqual(result.files.sort(), ['figure set/test.pdf', 'keep.pdf', 'unused.eps'])
  assert.equal(await fs.readFile(path.join(build, 'keep.pdf'), 'utf-8'), 'unchanged')
  assert.equal(await fs.readFile(path.join(dir, 'test.eps'), 'utf-8'), eps)
  assert.deepEqual(await fs.readdir(tmp), ['build'])
  const doc = paper(tex`中文图形\includegraphics{figure set/test.pdf}`).replace(
    '\\begin{document}', '\\usepackage{graphicx}\n\\begin{document}')
  await fs.writeFile(path.join(build, 'test.tex'), doc)
  const res = await runLatex(ENGINE, build, 'test.tex')
  assert.equal(res.code, 0)
  assert.ok((await fs.stat(path.join(build, 'test.pdf'))).size > 500)
})
