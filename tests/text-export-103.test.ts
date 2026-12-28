import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import test from 'node:test'
import { prepareSegments } from '../src/lib/latex/segments'
import { readReferences } from '../src/lib/latex/references'
import { authorNames } from '../src/lib/labels'
import type { PaperState } from '../src/lib/types'

const tex = String.raw
const manuscript = 'A separate manuscript title'
const source = tex`\documentclass{article}
\title{A separate manuscript title}
\begin{document}
\maketitle
The scheme.\footnote[4]{See \textit{the proof} in \cite[Sec.~3]{author}.} The next observation follows.
\end{document}`

test('TXT 保留稿件与系列题名、完整作者、未译内容和脚注，不改动缓存', async t => {
  const base = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(base, 'arxiv-txt-'))
  t.after(async () => {
    if (path.dirname(dir) === base && path.basename(dir).startsWith('arxiv-txt-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  process.env.ARXIV_CACHE_ROOT = dir
  const { CACHE_ROOT, srcDir, buildDir, statePath, segmentsPath } = await import('../src/lib/paths')
  assert.equal(CACHE_ROOT, dir)
  const { GET } = await import('../src/app/api/papers/[id]/text/route')
  const id = '2512.01553'
  const date = '2026-01-02T03:04:05.000Z'
  const authors = ['Anne Brown', '张三', 'Fred Sun', 'Peter White', 'Rob Yang', 'Tina Lin']
  assert.equal(authorNames(authors), 'Anne Brown、张三、Fred Sun、Peter White、Rob Yang 等')
  const state: PaperState = { id, stage: 'degraded', meta: { id, authors }, warnings: [], segmentTotal: 2, segmentDone: 2,
    compileRounds: 0, createdAt: date, updatedAt: date }
  const rows = prepareSegments(new Map([['main.tex', source]]), [], { id }, 'main.tex').get('main.tex')!
  assert.equal(rows.length, 2)
  assert.equal(rows[0].kind, 'title')
  await fs.mkdir(srcDir(id), { recursive: true })
  await fs.mkdir(buildDir(id))
  await fs.writeFile(path.join(srcDir(id), 'main.tex'), source)
  await fs.writeFile(path.join(buildDir(id), 'main.aux'), tex`\bibcite{author}{17}`)
  const text = '该方案。⟦0⟧证明见⟦1⟧文献⟦2⟧⟦3⟧。⟦4⟧接下来给出观察结果。'
  Object.assign(rows[1], { status: 'done', zhPayload: text })
  const call = (mode: string, stamp = date) => GET(new Request(
    'http://localhost/api/papers/' + id + '/text?mode=' + mode + '&updatedAt=' + encodeURIComponent(stamp)),
  { params: Promise.resolve({ id }) })
  for (const type of ['exact', 'alternate', 'pending', 'checked', 'absent', 'alternate-en']) {
    const saved = structuredClone(rows)
    if (type !== 'pending') Object.assign(saved[0], { status: 'done', zhPayload: '稿件标题', reviewed: type === 'checked' || undefined })
    const meta = { ...state.meta }
    if (type !== 'absent') {
      meta.title = type === 'exact' ? manuscript : 'The series name'
      meta.titleZh = ['exact', 'alternate-en'].includes(type) ? '稿件标题' : '旧系列标题'
    }
    const record = JSON.stringify({ ...state, meta, segmentDone: type === 'pending' ? 1 : 2 })
    await fs.writeFile(statePath(id), record)
    await fs.writeFile(segmentsPath(id), JSON.stringify(saved))
    for (const mode of ['zh', 'parallel']) {
      const response = await call(mode)
      assert.equal(response.status, 200)
      const result = await response.text()
      const lines = result.split(/\r?\n/)
      assert.equal(lines.filter(s => s === manuscript).length, Number(type === 'pending' || mode === 'parallel'), result)
      assert.equal(lines.filter(s => s === '稿件标题').length, Number(type !== 'pending'), result)
      if (type === 'checked') assert.ok(!result.includes('旧系列标题'))
      assert.ok(lines.includes(authors.join('、')))
      if (mode === 'parallel') assert.ok(result.includes('The scheme. [Note 4 See the proof in [17, Sec. 3].] The next observation follows.'), result)
      assert.ok(result.includes('该方案。〔注 4 证明见文献[17, Sec. 3]。〕接下来给出观察结果。'), result)
      assert.ok(!result.includes('⟦'))
    }
    assert.equal((await call('zh', '')).status, 409)
    assert.equal(await fs.readFile(statePath(id), 'utf8'), record)
    assert.equal(await fs.readFile(segmentsPath(id), 'utf8'), JSON.stringify(saved))
  }

  // A link at the end of a footnote can split the closing brace and
  // the next sentence into a separate segment.
  const doc = tex`\documentclass{article}
\begin{document}
The training data.\footnote{See \href{https://example.org/data}{the public archive}} Additional examples are provided.
\end{document}`
  await fs.writeFile(path.join(srcDir(id), 'main.tex'), doc)
  const parts = prepareSegments(new Map([['main.tex', doc]]), [], { id }, 'main.tex').get('main.tex')!
  Object.assign(parts[0], { status: 'done', zhPayload: '训练数据。⟦0⟧参见⟦1⟧⟦2⟧公开存档⟦3⟧' })
  const { readerSegments } = await import('../src/lib/reader')
  const before = structuredClone(parts)
  const read = await readerSegments(id, parts)
  assert.equal(read[0].en, 'The training data. [Note] See the public archive')
  assert.equal(read[0].zh, '训练数据。〔注〕 参见公开存档')
  assert.equal(read[1].en, 'Additional examples are provided.')
  assert.deepEqual(parts, before)
})

test('引文前后注去掉普通 TeX 不断行空格，保留数学式、网址和自定义命令', () => {
  const cite = readReferences(tex`\bibcite{x}{9}`)
  const render = (opts: string) => cite({ raw: '\\cite' + opts + '{x}', kind: 'cite', display: '' })
  assert.equal(render('[cf.~Sec.~2][pp.~10–12]'), '[cf. Sec. 2, 9, pp. 10–12]')
  assert.equal(render('[https://example.org/~a]'), '[9, https://example.org/~a]')
  assert.equal(render(tex`[$a~b$]`), '[9, $a~b$]')
  assert.equal(render(tex`[\url{~/paper}]`), tex`[9, \url{~/paper}]`)
})
