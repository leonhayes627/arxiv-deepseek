import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chineseFontset, injectChinese } from '../src/lib/latex/preamble'

const tex = String.raw
const preload = tex`\ifdefined\XeTeXversion\begingroup\ttfamily\endgroup\fi`
const article = (packages: string) => tex`\documentclass{article}
${packages}
\begin{document}Text \texttt{box}.\end{document}`

test('只有 Windows 字体预设在 XeTeX 下为 newtxtext 提前初始化等宽中文字体', () => {
  for (const packages of [
    tex`\usepackage{newtxtext,newtxmath}`,
    tex`\usepackage[scaled=.9]{ newtxmath, newtxtext }`,
    tex`\RequirePackage{newtxtext}`,
  ]) {
    const input = article(packages)
    const out = injectChinese(input).tex
    const active = chineseFontset() === 'windows'
    assert.equal(out.includes(preload), active, packages)
    assert.equal(out.includes('\\IfFontExistsTF{Microsoft YaHei}{\\begingroup\\sffamily\\endgroup}{}'), active)
    assert.equal(out.split(preload).length, active ? 2 : 1)
    assert.ok(out.includes(packages))
    if (active) {
      assert.ok(out.indexOf('{ctex}') < out.indexOf(preload))
      assert.ok(out.indexOf(preload) < out.indexOf(packages))
      assert.equal(injectChinese(out).tex.split(preload).length, 2)
    } else assert.ok(out.includes('fontset=fandol'))
  }
  assert.equal(chineseFontset('linux'), 'fandol')
})

test('既有 ctex、无注入片段、独立数学字体、正文和注释示例不改变字体加载顺序', () => {
  for (const input of [
    tex`\usepackage{newtxtext}`,
    article(tex`\usepackage{ctex}\usepackage{newtxtext}`),
    article(tex`\usepackage{newtxtext}`).replace('{article}', '{ctexart}'),
    article(tex`\usepackage{newtxmath}`),
    article(tex`\usepackage{newtxtext-extra}`),
    article(tex`% \usepackage{newtxtext}`),
    article('').replace('Text', tex`\verb|\usepackage{newtxtext}|`),
    article('').replace('Text', tex`\usepackage{newtxtext}`),
  ]) assert.ok(!injectChinese(input).tex.includes(preload), input)
})
