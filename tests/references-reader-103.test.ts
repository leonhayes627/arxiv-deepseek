import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { Segment } from '../src/lib/types'

const tex = String.raw
const source = tex`\documentclass{article}
\begin{document}
    \citet{study} reported an observation.

\citep[see][p. 21]{study}, with two other studies, provided the data.

\cite{study} is a useful report.

\ref*{fig:a} shows the result.

\pageref{fig:a} gives the page.

\nameref{fig:a} is the caption.

\Cref{fig:a} contains a summary.

\eqref{eq:b} gives the equation.

An inline reference to \citet{study} still appears once.

% \cite{draft}
Another uncited paragraph.

\nocite{other}No visible citation.

\citet{study} reports $x=1$.
\end{document}`
const aux = tex`\newlabel{fig:a}{{4}{19}{An example}{figure.4}{}}
\newlabel{fig:a@cref}{{[figure][4][]4}{[1][19][]19}}
\newlabel{eq:b}{{3b}{5}}
\bibcite{study}{{7}{2020}{{Smith}}{{}}}`

test('仅有 BOM、空白或逐行注释视作空章节，正文中的百分号和代码保持可读', async () => {
  const { decodeTex, missingChapter } = await import('../src/lib/latex/source')
  for (const bytes of [Buffer.of(0xff, 0xfe), Buffer.of(0xfe, 0xff), Buffer.of(0xef, 0xbb, 0xbf)]) {
    assert.equal(decodeTex(bytes), '\ufeff')
    assert.equal(missingChapter(decodeTex(bytes)), true)
  }
  for (const text of [undefined, '', '\t \r\n', '% test', '\ufeff % file \r\n % unused \r\n',
    '% first line\r    % second line\r', '% removed \n'.repeat(5000)]) {
    assert.equal(missingChapter(text), true)
  }
  for (const text of ['\\%', '% comment\n\\% remaining', '% comment\n\\input{child}', 'Visible % note',
    '% first\r\n第二行。', '\\begin{verbatim}\n% code\n\\end{verbatim}']) {
    assert.equal(missingChapter(text), false)
  }
})

test('引用前后注保留作者的标点，不在已有逗号或分号旁再插入逗号', async () => {
  const { readReferences } = await import('../src/lib/latex/references')
  const numeric = readReferences(aux)
  const author = readReferences('% arxiv-zh-cites:author-year\n' + aux)
  const citation = (raw: string, resolve = numeric) => {
    const token = { raw, kind: 'cite' as const, display: '' }
    const value = resolve(token)
    assert.equal(token.raw, raw)
    return value
  }
  assert.equal(citation(tex`\citep[e.g.,][]{study}`), '[e.g., 7]')
  assert.equal(citation(tex`\citep[e.g., ][]{study}`, author), '(e.g., Smith, 2020)')
  assert.equal(citation(tex`\citep[see;][p. 2]{study}`), '[see; 7, p. 2]')
  assert.equal(citation(tex`\citep[, p. 18]{study}`), '[7, p. 18]')
  assert.equal(citation(tex`\citep[; additional data]{study}`), '[7; additional data]')
  assert.equal(citation(tex`\citep[pp. 1--3]{study}`), '[7, pp. 1--3]')
  assert.equal(citation(tex`\citet[p. 5]{study}`), 'Smith [7], p. 5')
  assert.equal(citation(tex`\citep[cf.][pp. 5, 7]{study}`, author), '(cf., Smith, 2020, pp. 5, 7)')
})

test('长文阅读和文本导出恢复行首引用，保留旧稿段号和原始标记', async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-reader-'))
  process.env.ARXIV_CACHE_ROOT = dir
  delete process.env.DEEPSEEK_API_KEY
  const remote = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline') })
  const { CACHE_ROOT, srcDir, buildDir } = await import('../src/lib/paths')
  assert.equal(CACHE_ROOT, dir)
  t.after(async () => {
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-reader-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const { readerSegments } = await import('../src/lib/reader')
  const { prepareSegments } = await import('../src/lib/latex/segments')
  const { documentOrder } = await import('../src/lib/latex/document')
  const id = '2501.01995'
  const entry = path.join(srcDir(id), 'article.tex')
  const auxFile = path.join(buildDir(id), 'article.aux')
  await fs.mkdir(srcDir(id), { recursive: true })
  await fs.mkdir(buildDir(id), { recursive: true })
  await fs.writeFile(entry, source)
  await fs.writeFile(auxFile, aux)
  const files = new Map([['article.tex', source]])
  const saved = prepareSegments(files, [], { id }, 'article.tex').get('article.tex')!
    .map((s, i): Segment => ({ ...s, id: 1200 + 3 * i, status: 'done', reviewed: true,
      zhPayload: ['', '，结合其他两篇研究，给出了数据。', '', '', '', '', '总结了结果。'][i] || s.payload }))
  const original = structuredClone(saved)
  await t.test('作者、文献、带附注的组合、节号和页码不会丢失，标点前无额外空格', async () => {
    const rows = await readerSegments(id, saved)
    assert.deepEqual(rows.map(row => row.id), saved.map(s => s.id))
    assert.deepEqual(rows.map(row => row.en), [
      'Smith [7] reported an observation.',
      '[see, 7, p. 21], with two other studies, provided the data.',
      '[7] is a useful report.',
      '4 shows the result.',
      '19 gives the page.',
      'An example is the caption.',
      'Figure 4 contains a summary.',
      '(3b) gives the equation.',
      'An inline reference to Smith [7] still appears once.',
      'Another uncited paragraph.',
      'No visible citation.',
      'Smith [7] reports $x=1$.',
    ])
    assert.equal(rows[1].zh, '[see, 7, p. 21]，结合其他两篇研究，给出了数据。')
    assert.equal(rows[6].zh, '图 4 总结了结果。')
    assert.deepEqual(saved, original)
    assert.equal(await fs.readFile(entry, 'utf8'), source)
  })
  await t.test('旧版源区间已变化时不盲目补齐其他段落的引用', async () => {
    const changed = saved.map((row, i) => i === 6 ? { ...row, origLatex: 'An earlier version.' } : row)
    const rows = await readerSegments(id, changed)
    assert.equal(rows[6].en, 'contains a summary.')
    assert.equal(rows[6].zh, '总结了结果。')
  })
  await t.test('没有原始区间副本的旧稿也只补回能核对原文的引用', async () => {
    const legacy = saved.map(row => ({ ...row, origLatex: undefined }))
    const same = await readerSegments(id, legacy)
    assert.equal(same[0].en, 'Smith [7] reported an observation.')
    assert.equal(same[6].zh, '图 4 总结了结果。')
    assert.equal(same[11].en, 'Smith [7] reports $x=1$.')
    legacy[0].payload = 'Text from an older revision.'
    legacy[0].zhPayload = '来自较早稿件的段落。'
    legacy[11].tokens = [{ ...legacy[11].tokens[0], raw: '$x=2$' }]
    const changed = await readerSegments(id, legacy)
    assert.equal(changed[0].en, legacy[0].payload)
    assert.equal(changed[0].zh, legacy[0].zhPayload)
    assert.equal(changed[11].en, 'reports $x=2$.')
  })
  await t.test('没有辅助文件时保留原稿标签，禁止猜测编号', async () => {
    await fs.writeFile(auxFile, '')
    const rows = await readerSegments(id, saved)
    assert.equal(rows[0].en, 'study reported an observation.')
    assert.equal(rows[2].en, '[study] is a useful report.')
    assert.equal(rows[7].en, '(eq:b) gives the equation.')
    assert.deepEqual(saved, original)
  })
  await t.test('缺失或截空章节、整个源码目录丢失时，仍可按原顺序阅读和导出旧译文', async () => {
    const partial = '2501.01996'
    const main = tex`\documentclass{article}
\begin{document}
An opening sentence.
\input{chapter}
A closing sentence.
\end{document}`
    const complete = new Map([['main.tex', main], ['chapter.tex', 'The original chapter.']])
    const scanned = prepareSegments(complete, [], { id: partial }, 'main.tex')
    const visible = documentOrder('main.tex', complete, [...scanned.values()].flat())
      .map((s, i): Segment => ({ ...s, id: 1203 + i * 3, status: 'done', reviewed: true,
        zhPayload: ['开头。', '已经校对的章节。', '结尾。'][i] }))
    assert.deepEqual(visible.map(s => s.file), ['main.tex', 'chapter.tex', 'main.tex'])
    const previous = [{ ...saved[0], file: 'main.tex', runningTitle: true }, ...visible]
    const verify = async () => {
      const result = await readerSegments(partial, previous)
      assert.deepEqual(result.map(row => row.id), visible.map(row => row.id))
      assert.deepEqual(result.map(row => row.zh), visible.map(row => row.zhPayload))
      assert.equal(result[0]?.missingSource, true)
      assert.equal(result.filter(row => row.missingSource).length, 1)
      assert.ok(result.every(row => row.reviewed))
    }
    await verify()
    await fs.mkdir(srcDir(partial), { recursive: true })
    await fs.writeFile(path.join(srcDir(partial), 'main.tex'), main)
    await verify()
    for (const content of ['', '\ufeff', '\ufeff  \r\n\t', ' \n  \n', Buffer.of(0xff, 0xfe), Buffer.of(0xfe, 0xff),
      '% deleted', '\ufeff% filename\r\n  % copied\r\n', '% note \n'.repeat(120)]) {
      await fs.writeFile(path.join(srcDir(partial), 'chapter.tex'), content)
      await verify()
    }
    await fs.writeFile(path.join(srcDir(id), 'unused.tex'), '\ufeff')
    assert.equal((await readerSegments(id, saved))[0].missingSource, undefined)
  })
  await t.test('一千多段的相同公式按当前稿件的宏和辅助文件解析，不复用旧编号', async () => {
    const long = '2501.01997'
    await fs.mkdir(srcDir(long), { recursive: true })
    await fs.mkdir(buildDir(long), { recursive: true })
    const main = tex`\documentclass{article}
\newcommand{\vecname}[1]{\mathbf{#1}}
\begin{document}
` + (tex`We use $\vecname{x} = \eqref{example}$ in this analysis.` + '\n\n').repeat(1050) + '\\end{document}'
    const sources = new Map([['main.tex', main]])
    const cached = prepareSegments(sources, [], { id: long }, 'main.tex').get('main.tex')!
    const inspect = async (type: string, label: string) => {
      await fs.writeFile(path.join(srcDir(long), 'main.tex'), main.replace('mathbf', type))
      await fs.writeFile(path.join(buildDir(long), 'main.aux'), '\\newlabel{example}{{' + label + '}{8}}')
      const result = await readerSegments(long, cached)
      assert.equal(result.length, 1050)
      assert.ok(result.every(row => row.en.includes('\\' + type + '{x}') && row.en.includes('\\text{(' + label + ')}')))
      assert.ok(result.every(row => !/[⟦⟧]/.test(row.en) && !row.missingSource))
      assert.ok(cached.every(row => row.tokens[0].raw.includes('\\vecname{x}')))
    }
    await inspect('mathbf', 'A.3')
    await inspect('mathsf', 'B.7')
  })
  assert.equal(remote.mock.callCount(), 0)
})
