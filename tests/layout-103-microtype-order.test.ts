import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { resolveBin, runLatex } from '../src/lib/latex/compile'
import { injectChinese, sanitizePreamble } from '../src/lib/latex/preamble'

const tex = String.raw
const early = tex`\ifdefined\XeTeXversion\PassOptionsToPackage{protrusion=false}{microtype}\fi`
const sample = tex`\documentclass{article}
\usepackage{journalstyle}
\usepackage{times}
\usepackage{microtype}
\begin{document}A short document.\end{document}`

test('旧字体模板在间接载入 microtype 前传递 Xe 选项，保留其余参数，重复处理不叠加', () => {
  const input = sample.replace('{microtype}', '[tracking=true]{microtype}')
  const preamble = sanitizePreamble(input).tex
  assert.ok(preamble.startsWith(early + tex`\documentclass`))
  assert.equal(preamble.split('protrusion=false').length, 2)
  assert.ok(preamble.includes(tex`\usepackage[tracking=true]{microtype}`))
  assert.equal(sanitizePreamble(preamble).tex, preamble)
  const full = injectChinese(input)
  assert.ok(full.injected)
  assert.ok(full.tex.indexOf(early) < full.tex.indexOf(tex`\documentclass`))
  assert.ok(full.tex.includes('{ctex}'))
})

test('显式控制悬挂和联合激活的选项优先，普通类、注释和正文示例不触发', () => {
  for (const input of [
    sample.replace('{times}', '{booktabs}'),
    sample.replace('{microtype}', '[protrusion=true]{microtype}'),
    sample.replace('{microtype}', '[activate=false]{microtype}'),
    sample.replace('{microtype}', '[activate={true,nocompatibility}]{microtype}'),
    tex`\PassOptionsToPackage{protrusion=true,tracking=true}{microtype}` + sample,
    sample.replace('{journalstyle}', tex`{journalstyle}\RequirePackage[protrusion=true]{microtype}`),
    sample.replace(tex`\usepackage{microtype}`, tex`% \usepackage{microtype}`),
    sample.replace(tex`\usepackage{times}`, tex`% \usepackage{times}`),
    sample.replace(tex`\usepackage{microtype}`, '').replace('A short document.', tex`\verb|\usepackage{microtype}|`),
  ]) assert.ok(!sanitizePreamble(input).tex.includes(early), input)
})

test('Xe 中先由样式加载的 microtype 已收到 protrusion=false，用户选项不被覆盖', {
  skip: !resolveBin('xelatex') && '需要 XeLaTeX',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-micro-first-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await fs.writeFile(path.join(dir, 'journalstyle.sty'), tex`\ProvidesPackage{journalstyle}
\RequirePackage{microtype}
\@ifpackagewith{microtype}{protrusion=false}{\typeout{AZ:FALSE}}{\typeout{AZ:OTHER}}`)
  for (const input of [sample, tex`\PassOptionsToPackage{protrusion=true}{microtype}` + sample]) {
    await fs.writeFile(path.join(dir, 'main.tex'), sanitizePreamble(input).tex)
    const result = await runLatex('xelatex', dir, 'main.tex', { draft: true, enableInstaller: false })
    assert.equal(result.code, 0, result.stdout.slice(-800))
    const log = await fs.readFile(path.join(dir, 'main.log'), 'utf8')
    assert.ok(log.includes(input === sample ? 'AZ:FALSE' : 'AZ:OTHER'))
  }
})
