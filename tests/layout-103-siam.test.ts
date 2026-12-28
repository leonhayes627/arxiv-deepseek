import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { compilerEnv, resolveBin, runLatex } from '../src/lib/latex/compile'
import { injectChinese } from '../src/lib/latex/preamble'

const tex = String.raw
const journal = tex`\documentclass[review]{siamart1116}
\begin{document}A result.\end{document}`

test('旧 SIAM 仅在主文档导入特定类前设置一次性兼容钩子', () => {
  const s = injectChinese(journal).tex
  assert.ok(s.indexOf(tex`\let\ArxivZhSiamStep`) >= 0)
  assert.ok(s.indexOf(tex`\let\ArxivZhSiamStep`) < s.indexOf(tex`\documentclass`))
  assert.ok(s.indexOf(tex`\documentclass[review]{siamart1116}`) < s.indexOf('{ctex}'))
  assert.equal(injectChinese(s).tex.split(tex`\let\ArxivZhSiamStep`).length, 2)
  for (const other of [
    journal.replace('siamart1116', 'siamart220329'), journal.replace('review', 'bakoma'),
    journal.replace('siamart1116', 'siamltex'), journal.replace('siamart1116', 'article'),
  ]) assert.ok(!injectChinese(other).tex.includes('ArxivZhSiamStep'))
})

test('仅为网址内的数学波浪号补字形，普通地址、正文和作者定制保持不变', () => {
  const sample = (s: string) => injectChinese(tex`\documentclass{article}\begin{document}` + s + tex`\end{document}`)
  for (const command of ['url', 'nolinkurl']) {
    const value = '\\' + command + '{https://example.invalid/∼name}'
    const { tex: s, notes } = sample(value)
    assert.ok(s.includes(value))
    assert.ok(s.includes(tex`\ifdefined\XeTeXversion\ifdefined\UrlSpecials`))
    assert.ok(s.includes(tex`\@ifpackageloaded{url}`))
    assert.ok(notes.some(note => note.includes('链接地址不变')))
  }
  for (const value of [
    tex`\url{https://example.invalid/~name}`, tex`\url{https://example.invalid/normal}`,
    tex`Use ∼ in the paragraph. \url{https://example.invalid/other}`,
    tex`\verb|\url{https://example.invalid/∼name}|`, tex`\href{https://example.invalid/∼name}{Documentation}`,
    tex`\def\UrlSpecials{}\url{https://example.invalid/∼name}`,
  ]) assert.ok(!sample(value).tex.includes(tex`\do∼`), value)
})

test('Xe 在精确匹配的旧 SIAM 环境内恢复原计数器，离开类后恢复宏包策略', {
  skip: !resolveBin('xelatex') && '需要 XeLaTeX',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-siam-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const write = (file: string, source: string) => fs.writeFile(path.join(dir, file), source)
  const prefix = injectChinese(journal).tex.split(tex`\documentclass`)[0]
  await write('main.tex', prefix + tex`\documentclass{siamart1116}
\makeatletter
\@ifundefined{@pkg-disable@breakurl.sty}{\typeout{AZ:RESTORED}}{\typeout{AZ:NOTRESTORED}}
\typeout{AZ:EXT=\Gin@extensions}
\makeatother
\begin{document}Sample.\end{document}`)
  await write('hyperref.sty', tex`\ProvidesPackage{hyperref}
\ifdefined\ArxivZhSiamStep\ifx\refstepcounter\ArxivZhSiamStep\typeout{AZ:KERNEL}\fi\fi`)
  await write('graphicx.sty', tex`\ProvidesPackage{graphicx}\def\Gin@extensions{.pdf,.png}`)
  await write('breakurl.sty', tex`\ProvidesPackage{breakurl}\typeout{AZ:BREAKURL}`)
  for (const [date, custom] of [['2016/11/15', false], ['2016/11/16', false], ['2016/11/15', true]] as const) {
    const cls = tex`\ProvidesClass{siamart1116}[` + date + tex` Synthetic article]
\LoadClass{article}
\newif\if@nohypdvips
\def\refstepcounter#1{\stepcounter{#1}\protected@edef\@currentlabel{\csname p@#1\endcsname\csname the#1\endcsname}` +
      (custom ? tex`\relax` : '') + tex`}
\RequirePackage{hyperref}
\RequirePackage{graphicx}
\RequirePackage{breakurl}
\if@nohypdvips\typeout{AZ:NOHYPDVIPS}\fi
\def\Gin@extensions{.eps}`
    await write('siamart1116.cls', cls)
    const run = await runLatex('xelatex', dir, 'main.tex', { draft: true, enableInstaller: false })
    assert.equal(run.code, 0, run.stdout.slice(-900))
    const log = await fs.readFile(path.join(dir, 'main.log'), 'utf8')
    const match = date === '2016/11/15' && !custom
    assert.equal(log.includes('AZ:KERNEL'), match)
    assert.equal(log.includes('AZ:NOHYPDVIPS'), match)
    assert.equal(log.includes('AZ:BREAKURL'), !match)
    assert.ok(log.includes('AZ:EXT=' + (match ? '.pdf,.png' : '.eps')))
    assert.ok(log.includes('AZ:RESTORED'))
    assert.equal(await fs.readFile(path.join(dir, 'siamart1116.cls'), 'utf8'), cls)
  }
})

test('Xe 生成的实际 PDF 同时保留 U+223C 和 ASCII 波浪号地址，无 url 宏包也可编译', {
  skip: (!resolveBin('xelatex') || !resolveBin('pdfinfo') || !resolveBin('pdftotext')) && '需要 XeLaTeX 和 Poppler',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-url-glyph-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const target = 'https://example.invalid/∼name'
  const ordinary = 'https://example.invalid/~name'
  const compile = async (setup: string, draft: boolean) => {
    const src = tex`\documentclass{article}` + setup + tex`\begin{document}
\url{` + target + tex`}\par\url{` + ordinary + tex`}
\end{document}`
    await fs.writeFile(path.join(dir, 'main.tex'), injectChinese(src).tex)
    const result = await runLatex('xelatex', dir, 'main.tex', { draft, enableInstaller: false })
    assert.equal(result.code, 0, result.stdout.slice(-800))
    const log = await fs.readFile(path.join(dir, 'main.log'), 'utf8')
    assert.doesNotMatch(log, /Missing character: There is no ∼/)
  }
  await compile(tex`\providecommand{\url}[1]{Link}`, true)
  await compile(tex`\usepackage{hyperref}\urlstyle{same}`, false)
  const inspect = (name: string, args: string[]) => {
    const bin = resolveBin(name)
    return execFileSync(bin, args, { cwd: dir, env: compilerEnv(bin), windowsHide: true, encoding: 'utf8', timeout: 12_000 })
  }
  const links = inspect('pdfinfo', ['-url', 'main.pdf'])
  const text = inspect('pdftotext', ['-enc', 'UTF-8', 'main.pdf', '-'])
  for (const value of [target, ordinary]) {
    assert.ok(links.includes(value), links)
    assert.ok(text.includes(value), text)
  }
})
