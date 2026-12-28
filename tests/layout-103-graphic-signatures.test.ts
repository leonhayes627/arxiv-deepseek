import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assembleWithMap } from '../src/lib/latex/assemble'
import { matchLocalScan } from '../src/lib/latex/cache-match'
import { collectMacroSpecs, scanLatex } from '../src/lib/latex/scan'
import { prepareSegments } from '../src/lib/latex/segments'

const tex = String.raw
const caption = 'The samples vary with the ambient temperature.'
const path = 'Data folder/Experiment five result figure.pdf'
const args = tex`{.65\linewidth}{Plate label stays unchanged}{` + path + '}{' + caption + '}'
const body = tex`{\includegraphics[width=#1]{#3}\caption{#4}\label{#2}}`
const scan = (defs: string[], call: string) => scanLatex(call, false, undefined, collectMacroSpecs(defs)).segments

test('xparse 和连续编号的 TeX 图形宏只提取图注，不改文件名、尺寸和标签', () => {
  for (const head of [
    tex`\NewDocumentCommand{\plate}{m m m m}`,
    tex`\RenewDocumentCommand\plate{mmmm}`,
    tex`\ProvideDocumentCommand{\plate}{+m m m +m}`,
    tex`\DeclareDocumentCommand\plate{mmmm}`,
    tex`\def\plate#1#2#3#4`,
    tex`\gdef\plate#1#2#3#4`,
  ]) {
    const src = head + body + '\n\\plate' + args
    const sources = new Map([['main.tex', src]])
    const rows = prepareSegments(sources, [], { id: 'example' }, 'main.tex').get('main.tex')!
    assert.deepEqual(rows.map(r => [r.kind, r.payload]), [['caption', caption]], head)
    assert.equal(rows[0].origLatex, caption)
    const zhLatex = '样本随环境温度变化。'
    assert.equal(assembleWithMap(src, [{ ...rows[0], zhLatex, status: 'done' }]).text, src.replace(caption, zhLatex))
  }
})

test('可选默认值与跨行公式不会改变参数编号，定义体中的英文不参与翻译', () => {
  const shown = tex`Measured at $T_i$ in \ref{sec:setup}.`
  const content = args.replace(caption, shown)
  for (const opt of ['o', tex`O{{a nested default}}`]) {
    const def = tex`\NewDocumentCommand % comment
      \plate{` + opt + tex` m m m m}{\includegraphics[trim=#1,width=#2]{#4}
      \captionof{figure}[Fixed short heading]{\textit{#5}}\label{#3}}`
    for (const value of ['', '[2 0 2 0]']) {
      const src = def + '\n\\plate' + value + '% keep this\n' + content
      const rows = scanLatex(src).segments
      assert.deepEqual(rows.map(r => [r.kind, src.slice(r.start, r.end)]), [['caption', shown]])
      assert.deepEqual(rows[0].tokens.map(t => t.raw), ['$T_i$', tex`\ref{sec:setup}`])
    }
  }
})

test('跨文件严格转发可以换序和省略无关参数，保留图注中的引用', () => {
  const defs = [
    tex`\NewDocumentCommand\plate{mmmm}{\copyplate{#4}{#1}{#3}}`,
    tex`\newcommand{\copyplate}[3]{\drawplate{#2}{#3}{#1}}`,
    tex`\def\drawplate#1#2#3{\includegraphics[width=#1]{#2}\caption{#3}}`,
  ]
  const src = '\\plate' + args.replace(caption, tex`The samples reported by \cite{team}.`)
  for (const order of [defs, [...defs].reverse()]) {
    const rows = scan(order, src)
    assert.deepEqual(rows.map(r => [r.kind, r.payload]), [['caption', 'The samples reported by ⟦0⟧.']])
    assert.equal(rows[0].tokens[0].raw, tex`\cite{team}`)
  }
})

test('混用声明、参数重用或非完整转发时不把路径或标签当作图注', () => {
  const leaf = tex`\newcommand{\leaf}[4]` + body
  const alt = tex`{\includegraphics[width=#1]{#4}\caption{#3}\label{#2}}`
  const direct = tex`\NewDocumentCommand\plate{mmmm}` + body
  for (const defs of [
    [direct, tex`\RenewDocumentCommand\plate{mmmm}` + alt],
    [direct, tex`\RenewDocumentCommand\plate{>{\TrimSpaces}m m m m}` + alt],
    [direct, tex`\let\plate=\anotherMacro`],
    [direct, tex`\let\plate\anotherMacro`],
    [direct, tex`\renewcommand\plate[4]` + alt],
    [tex`\newcommand\plate[4]` + alt, direct],
    [tex`\NewDocumentCommand\plate{mmmm}{\includegraphics{#3}\caption{#3}}`],
    [tex`\def\plate#1#2#3#4{\includegraphics{#3}\caption{#4}\label{#4}}`],
    [leaf, tex`\newcommand\plate[4]{\leaf{#1}{#2}{#3}{#3}}`],
    [leaf, tex`\newcommand\plate[4]{\leaf{#1}{#2}{#3}{#4}\label{#4}}`],
    [leaf, tex`\newcommand\plate[4]{\leaf{#1}{#2}{#3}{#4}}
      \renewcommand\plate[4]{\leaf{#1}{#2}{#4}{#3}}`],
  ]) {
    assert.deepEqual(scan(defs, '\\plate' + args), [], defs.join('\n'))
  }
  for (const decl of [
    tex`\NewDocumentCommand\plate{s m m m}`,
    tex`\NewDocumentCommand\plate{m O{x} m m}`,
    tex`\def\plate#1,#2#3#4`,
    tex`\def\plate#1#3#2#4`,
  ]) assert.equal(collectMacroSpecs([decl + body]).has('plate'), false)
  assert.equal(collectMacroSpecs([tex`\NewDocumentCommand\plate{mmmm}{\textit{#4}}`]).has('plate'), false)
})

test('仅同位置相同的旧图注可直接复用，新增图注留待补译，不默删已有路径译文', () => {
  const src = tex`\newcommand{\plate}[4]{\drawplate{#1}{#2}{#3}{#4}}
\newcommand{\drawplate}[4]` + body + '\n\\plate' + args + '\n\nThe remaining discussion follows.'
  const sources = new Map([['main.tex', src]])
  const meta = { id: 'example' }
  const [first, last] = prepareSegments(sources, [], meta, 'main.tex').get('main.tex')!
  const done = { ...first, kind: 'para' as const, status: 'done' as const, zhPayload: '已校对的图注。', reviewed: true, attempts: 1 }
  const rows = prepareSegments(sources, [done, last], meta, 'main.tex').get('main.tex')!
  assert.equal(rows[0].kind, 'caption')
  assert.equal(rows[0].zhPayload, done.zhPayload)
  assert.equal(rows[0].reviewed, true)
  assert.deepEqual(matchLocalScan([done, last], rows, sources), { added: 0, removed: 0 })
  assert.deepEqual(matchLocalScan([last], [first, last], sources), { added: 1, removed: 0 })
  assert.equal(first.status, 'pending')
  const start = src.indexOf(path)
  const oldPath = { ...done, start, end: start + path.length, origLatex: path, payload: path }
  assert.equal(matchLocalScan([oldPath, done, last], rows, sources), undefined)
})
