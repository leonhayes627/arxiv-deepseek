import assert from 'node:assert/strict'
import { test } from 'node:test'
import { injectChinese } from '../src/lib/latex/preamble'

const tex = String.raw
const preload = tex`\ifdefined\XeTeXversion\begingroup\ttfamily\endgroup\fi`
const article = (packages: string) => tex`\documentclass{article}
${packages}
\begin{document}Text \texttt{box}.\end{document}`

test('pdfLaTeX 保留 newtxtext 和 newtxmath 的加载顺序和编译选项', () => {
  for (const packages of [
    tex`\usepackage{newtxtext,newtxmath}`,
    tex`\usepackage[scaled=.9]{ newtxmath, newtxtext }`,
    tex`\RequirePackage{newtxtext}`,
  ]) {
    const input = article(packages)
    const out = injectChinese(input).tex
    assert.ok(out.includes(packages))
    assert.ok(!out.includes(preload))
    assert.doesNotMatch(out, /\\usepackage(?:\[[^\]]*\])?\{(?:ctex|fontspec|xeCJK)\}/)
  }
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
