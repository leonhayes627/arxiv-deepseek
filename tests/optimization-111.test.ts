import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { copyCachedSource, unavailableDependencies } from '../src/lib/arxiv'
import { upgradeBiblatex32 } from '../src/lib/latex/compile'
import { bundledTexFiles } from '../src/lib/latex/tex-runtime'
import { fitPdfBoxes } from '../src/lib/latex/graphics'
import { layoutSource } from '../src/lib/latex/layout-source'
import { scanLatex } from '../src/lib/latex/scan'
import { prepareSegments } from '../src/lib/latex/segments'
import { mathNotation } from '../src/lib/latex/reader-math'
import { renderFormula } from '../src/lib/latex/render-math'
import { injectChinese, mixedSubfigures, sanitizePreamble } from '../src/lib/latex/preamble'
import type { Segment } from '../src/lib/types'

const tex = String.raw
const paper = (body: string, prefix = '') => '\\documentclass{article}\n' + prefix + '\n\\begin{document}\n' + body + '\n\\end{document}'
const rows = (body: string, cache: Segment[] = []) =>
  prepareSegments(new Map([['main.tex', paper(body)]]), cache, { id: '2401.12345' }, 'main.tex').get('main.tex')!

test('行内列表跨行参数和注释中的方括号不会送入翻译', () => {
  for (const name of ['itemize*', 'enumerate*', 'description*']) {
    const source = '\\begin{' + name + tex`}% [ignored]
      [label=(\roman*),itemjoin={, }]
      \item These results are consistent.
      \item Accuracy increased in both tests.
      \end{` + name + '}'
    const prose = scanLatex(source).segments.map(r => r.payload).join(' ')
    assert.doesNotMatch(prose, /label|itemjoin|ignored|roman/)
    assert.match(prose, /These results/)
    assert.match(prose, /Accuracy increased/)
  }
})

test('控制词重音与字母一起保留，旧版人工校对仅在逐字匹配时迁移', () => {
  const source = tex`The proof by Erd\H os is an earlier result.`
  const row = rows(source)[0]
  assert.equal(row.tokens[0].raw, '\\H o')
  assert.match(row.enText!, /Erdős/)
  const old: Segment = { ...row, reviewed: true, status: 'done', zhPayload: '早期证明来自 Erd⟦0⟧ os。',
    payload: row.payload.replace('⟦0⟧', '⟦0⟧ o'), tokens: [{ ...row.tokens[0], raw: '\\H', display: '' }] }
  const restored = rows(source, [old])[0]
  assert.equal(restored.reviewed, true)
  assert.equal(restored.zhPayload, '早期证明来自 Erd⟦0⟧s。')
  assert.match(restored.zhLatex!, /Erd\\H os/)
  assert.equal(rows(source, [{ ...old, zhPayload: '旧译名 Erd⟦0⟧ as。' }])[0].status, 'pending')
  assert.equal(old.tokens[0].raw, '\\H')
  assert.equal(rows(tex`We compare Fran\c cais and \v Sato in the text.`)[0].tokens.map(t => t.display).join(''), 'çŠ')
})

test('子图宏包混用时仅转换旧命令，保留现代环境、注释和代码', () => {
  const head = paper('body', tex`\usepackage{subfigure}
\usepackage{subcaption}`)
  const chapter = tex`\subfigure[Caption]{\includegraphics{one.pdf}}
\begin{subfigure}[t]{.45\linewidth}More text.\end{subfigure}
% \subfigure[Comment]{x}
\begin{verbatim}
\subfigure[Literal]{x}
\end{verbatim}`
  const out = sanitizePreamble(chapter, false, mixedSubfigures(head)).tex
  assert.match(out, /\\subfloat\[Caption\]/)
  for (const part of ['\\begin{subfigure}', '\\subfigure[Comment]', '\\subfigure[Literal]']) assert.ok(out.includes(part))
  assert.equal(sanitizePreamble(chapter).tex, chapter)
  assert.equal(mixedSubfigures(head.replace('subcaption', 'caption')), false)
  assert.equal(mixedSubfigures(head.replace('\\begin{document}', '\\renewcommand{\\subfigure}{X}\\begin{document}')), false)
})

test('OT1 代码直引号兼容只对使用 upquote 的代码清单启用', () => {
  const head = '\\usepackage{listings,upquote}'
  assert.match(injectChinese(paper('Text', head)).tex, /\\DeclareTextCommand\{\\textquotedbl\}\{OT1\}/)
  assert.doesNotMatch(injectChinese(paper('Text', '% ' + head)).tex, /OT1\\string\\textquotedbl/)
})

test('旧 biblatex 数据同时升级条目和引用上下文，不改普通或混合格式文献', () => {
  const v32 = tex`% $ biblatex auxiliary file $
% $ biblatex bbl format version 3.2 $
  \datalist[entry]{nyt/global//global/global}
    \entry{key}{article}{}
      \name{author}{1}{}{Name}
    \endentry
  \enddatalist
`
  for (const raw of [v32, v32.replaceAll('\n', '\r\n')]) {
    const out = upgradeBiblatex32(raw)
    assert.ok(out.includes('nyt/global//global/global/global}'))
    assert.ok(out.includes('\\entry{key}{article}{}{}'))
    assert.ok(out.includes('\\name{author}{1}{}{Name}'))
    assert.equal(upgradeBiblatex32(out), out)
    assert.equal(out.split('\n').length, raw.split('\n').length)
  }
  for (const raw of [v32.replace('3.2', '3.3'), v32 + '\\entry{k}{misc}{}{}', '\\begin{thebibliography}{12}']) {
    assert.equal(upgradeBiblatex32(raw), raw)
  }
})

test('只对可确定缺失的模板建议原版 PDF，保留条件分支及可替换依赖', () => {
  const index = new Set(['article.cls', 'diagbox.sty', 'cite.sty', 'mnras.cls', 'amsmath.sty'])
  const check = (head: string) => unavailableDependencies(paper('body', head), 'article', index)
  assert.deepEqual(check('\\usepackage[one]{amsmath,missing}'), ['missing.sty'])
  assert.deepEqual(unavailableDependencies(paper('x').replace('article', 'myclass'), 'myclass', index), ['myclass.cls'])
  assert.equal(unavailableDependencies(paper('x').replace('article', 'mn2e'), 'mn2e', index), undefined)
  assert.equal(check('\\usepackage{slashbox,citesort,minted,CJKutf8}'), undefined)
  assert.equal(check('\\ifpdf\\usepackage{missing}\\fi'), undefined)
  assert.equal(check('\\newcommand{\\setup}{\\usepackage{missing}}'), undefined)
  assert.equal(check('\\begin{filecontents}{custom.sty}x\\end{filecontents}\\usepackage{custom}'), undefined)
  assert.equal(unavailableDependencies(paper('x', '\\usepackage{missing}'), 'article'), undefined)
})

test('缺包检查尊重作者自带样式、独立宏包目录和已有的译文源码', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'az-pkg-'))
  const vars = ['ARXIV_PDFTEX_ROOT', 'ARXIV_TEXMF'] as const
  const saved = vars.map(key => process.env[key])
  t.after(async () => {
    vars.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i] })
    await fs.rm(root, { recursive: true, force: true })
  })
  const source = path.join(root, 'src')
  process.env.ARXIV_PDFTEX_ROOT = root
  delete process.env.ARXIV_TEXMF
  assert.equal(await bundledTexFiles(), undefined)
  for (const name of ['src/styles', 'texmf-dist', 'texmf-var/web2c/pdftex']) await fs.mkdir(path.join(root, name), { recursive: true })
  await fs.writeFile(path.join(root, 'texmf.cnf'), '')
  await fs.writeFile(path.join(root, 'texmf-var/web2c/pdftex/pdflatex.fmt'), '')
  await fs.writeFile(path.join(root, 'texmf-dist/ls-R'), '% ls-R -- filename database for kpathsea\narticle.cls\namsmath.sty\nhyperref.sty\ngraphicx.sty\n')
  await fs.writeFile(path.join(source, 'main.tex'), paper('We describe the full experiment with qualitative and quantitative results.', '\\usepackage{custom}'))
  assert.equal(await copyCachedSource(source, path.join(root, 'fresh')), false)
  assert.equal(await copyCachedSource(source, path.join(root, 'existing'), true), true)
  const main = path.join(source, 'main.tex')
  const original = await fs.readFile(main, 'utf8')
  await fs.writeFile(main, original.replace('\\usepackage', '\\begin{filecontents}{custom.sty}x\\end{filecontents}\\usepackage'))
  assert.equal(await copyCachedSource(source, path.join(root, 'generated')), true)
  await fs.writeFile(main, original)
  await fs.writeFile(path.join(source, 'styles/CUSTOM.sty'), '')
  assert.equal(await copyCachedSource(source, path.join(root, 'local')), true)
  process.env.ARXIV_TEXMF = path.join(root, 'styles')
  assert.equal(await bundledTexFiles(), undefined)
})

test('数学预览支持集合差、堆叠定义、文字缩写和局部 SI 单位', () => {
  const notation = mathNotation([tex`\usepackage{siunitx}
    \newcommand{\sm}{\setminus}
    \newcommand{\eqdef}{\mathrel{\ensurestackMath{\stackon[1pt]{=}{\scriptscriptstyle\Delta}}}}
    \newcommand{\BN}{\normalfont\textsc{B\hskip -0.1em N}\xspace}
    \newcommand{\CommaBin}{\mathbin{\raisebox{0.5ex}{,}}}`])
  const result = notation(tex`A\sm B \eqdef x_\text{\BN}\CommaBin \qty{-0.5}{\m}+\num{1e4}`)
  assert.match(result, /\\setminus/)
  assert.match(result, /\\overset/)
  assert.match(result, /-0\.5\\,\\mathrm\{m\}/)
  assert.match(result, /1\\times 10\^\{4\}/)
  assert.match(renderFormula(result), /class="katex"/)
  for (const raw of [tex`\m`, tex`\qty{2}{\unknown}`, tex`\num{a+b}`, tex`\qty(1+x)`]) assert.equal(notation(raw), raw)
  const physics = mathNotation([tex`\usepackage{siunitx,physics}`])
  assert.equal(physics(tex`\qty{1}{\m}`), tex`\qty{1}{\m}`)
})

test('框线、子图间隔和等宽表格按可用栏宽排版，保留非等宽设计', () => {
  const box = tex`\noindent\fbox{%
\parbox{\textwidth}{Example text.}%
}`
  assert.match(layoutSource(box), /\\linewidth-2\\fboxsep-2\\fboxrule/)
  const tab = tex`\begin{tabularx}{\linewidth}{p{.46\linewidth}p{.46\linewidth}}A&B\end{tabularx}`
  assert.match(layoutSource(tab), /\{XX\}/)
  const uneven = tab.replace('.46', '.48')
  assert.equal(layoutSource(uneven), uneven)
  const panel = tex`\begin{subfigure}[t]{.5\textwidth}\includegraphics[height=4cm]{x.pdf}\end{subfigure}`
  const pair = '\\begin{figure*}\\centering\n' + panel + '%\n ~ \n ' + panel + '\n\\end{figure*}'
  assert.equal(layoutSource(pair).match(/\\fontdimen2/g)?.length, 2)
})

test('浮动图表避免正文遮挡，保留细微间距和固定定位浮动体', () => {
  const image = '\\begin{figure}[!ht]\n\\vskip -35em\n\\centering\\includegraphics{a}\\caption{Image}\\end{figure}'
  assert.doesNotMatch(layoutSource(image), /-35em/)
  for (const other of [image.replace('-35em', '-.5em'), image.replace('!ht', 'H')]) assert.equal(layoutSource(other), other)
  const table = '\\begin{table*}[t!]\\caption{Example}\n\\vspace{-0.2in}\n\\end{table*}'
  assert.doesNotMatch(layoutSource(table), /0\.2in/)
  const small = table.replace('0.2in', '2pt')
  assert.equal(layoutSource(small), small)
})

test('旧像素边框仅在与 PDF 原图成比例且明显偏大时修正，保留裁剪和原始尺寸意图', async () => {
  const source = tex`\includegraphics[bb=0 0 1200 600]{fig/a.pdf}`
  const measure = async () => ({ width: 400, height: 200 })
  assert.deepEqual(await fitPdfBoxes(source, measure), { text: '\\includegraphics{fig/a.pdf}', count: 1 })
  const pair = source + '\n' + source.replace('bb=', 'width=.8\\linewidth,bb=')
  assert.deepEqual(await fitPdfBoxes(pair, measure),
    { text: '\\includegraphics{fig/a.pdf}\n\\includegraphics[width=.8\\linewidth]{fig/a.pdf}', count: 2 })
  for (const raw of [source.replace('1200', '1000'), source.replace('1200 600', '400 200'),
    source.replace('bb=', 'clip,bb='), source.replace('bb=', 'trim=1 2 3 4,bb='),
    source.replace('0 0', '4 5'), source.replace('fig/', '../'), '% ' + source,
    '\\begin{verbatim}\n' + source + '\n\\end{verbatim}']) {
    assert.deepEqual(await fitPdfBoxes(raw, measure), { text: raw, count: 0 })
  }
  assert.equal((await fitPdfBoxes(source, async () => undefined)).text, source)
})

test('已调用的插图宏内可声明文件路径模板，译文只包含可见图注', () => {
  const definition = tex`\newcommand{\fullpanel}{
\begin{figure}[!h]
\renewcommand{\imagepath}[1]{img/samples/##1}
\includegraphics{\imagepath{sample-003}}
\caption{\label{fig:results}The generated images show the results of the experiment.}
\end{figure}}`
  const get = (macro: string, body = '\\fullpanel') => prepareSegments(new Map([
    ['main.tex', paper(body, '\\input{figures}')], ['figures.tex', macro],
  ]), [], { id: '2401.01234' }, 'main.tex').get('figures.tex')!
  const [caption] = get(definition)
  assert.equal(caption.kind, 'caption')
  assert.match(caption.payload, /generated images/)
  assert.doesNotMatch(caption.payload, /##1|img\/|sample-003|fig:results|imagepath/)
  assert.equal(definition.slice(caption.start, caption.end), caption.origLatex)
  assert.equal(get(definition, '% \\fullpanel').length, 0)
  for (const unsafe of [definition.replace('##1', '#1'), definition.replace('generated', '##1'),
    definition.replace('img/samples/', '\\directory/'), definition.replace('{\\fullpanel}', '{\\fullpanel}[1]')]) {
    assert.equal(get(unsafe).length, 0)
  }
})
