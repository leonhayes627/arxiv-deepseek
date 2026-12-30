import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import undici from 'undici'
import type { PaperState, Segment } from '../src/lib/types'

test('补译预检和 PDF 分段下载只读取指定的译本', async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-pdf-retry-routes-'))
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'no-compiler')
  delete process.env.DEEPSEEK_API_KEY
  delete process.env.DEEPSEEK_MODEL
  t.after(async () => {
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-pdf-retry-routes-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const offline = async () => { throw new Error('只允许读取本地样稿') }
  const downloads = t.mock.method(undici, 'fetch', offline)
  const requests = t.mock.method(globalThis, 'fetch', offline)
  const paths = await import('../src/lib/paths')
  assert.equal(paths.CACHE_ROOT, dir)
  const paper = await import('../src/app/api/papers/[id]/route')
  const pdf = await import('../src/app/api/papers/[id]/pdf/route')
  const { activeJobCount, getSegments, paperAction } = await import('../src/lib/pipeline')
  const { prepareSegments } = await import('../src/lib/latex/segments')
  const { documentOrder } = await import('../src/lib/latex/document')
  const id = '2501.01234v2', meta = { id: '2501.01234', version: '2' }
  const stamp = '2026-01-02T03:04:05.678Z', later = '2026-01-02T03:04:05.679Z'
  const origin = 'http://localhost:3000'
  const get = (route: typeof paper.GET, suffix: string, headers: Record<string, string> = {}, record = id) =>
    route(new Request(origin + '/api/papers/' + record + suffix, {
      headers: { origin, 'sec-fetch-site': 'same-origin', ...headers },
    }), { params: Promise.resolve({ id: record }) })
  const plan = (revision = stamp, record = id) =>
    get(paper.GET, '?retryPlan=' + encodeURIComponent(revision), {}, record)
  const view = (revision: string, headers: Record<string, string> = {}) =>
    get(pdf.GET, '/pdf?v=' + encodeURIComponent(revision), headers)

  const source = [
    '\\documentclass{article}',
    '\\begin{document}',
    'The first calculation is reproduced in the appendix.',
    '',
    'A second comparison is deferred to the next section.',
    '',
    '\\begin{table}',
    '\\begin{tabular}{ll}',
    '\\texttt{pick\\_blue\\_item} & Failed episodes \\\\',
    '\\end{tabular}',
    '\\caption{Comparison of three sampling methods over time.}',
    '\\end{table}',
    '\\end{document}',
  ].join('\n')
  const main = 'main.tex', sources = new Map([[main, source]])
  const byFile = prepareSegments(sources, [], { ...meta }, main)
  const rows = documentOrder(main, sources, [...byFile.values()].flat())
  assert.deepEqual(rows.map(row => row.kind), ['para', 'para', 'cell', 'cell', 'caption'])
  const fallback = (row: Segment): Segment => ({ ...row, status: 'fallback', attempts: 1,
    zhPayload: undefined, zhText: row.enText, zhLatex: row.origLatex })
  const zh = '附录重现了第一次计算。'
  Object.assign(rows[0], { reviewed: true, status: 'done', zhPayload: zh, zhText: zh, zhLatex: zh })
  const current = rows.map(row => row.status === 'pending' ? fallback(row) : row)
  const state: PaperState = { id, meta, stage: 'done', pdfPath: 'paper.pdf', createdAt: stamp, updatedAt: stamp,
    segmentTotal: current.length, segmentDone: current.length, fallbackCount: 2, warnings: [], compileRounds: 1 }
  const writeState = (s: PaperState) => fs.writeFile(paths.statePath(s.id), JSON.stringify(s))
  const mainPath = path.join(paths.srcDir(id), main)
  await fs.mkdir(paths.srcDir(id), { recursive: true })
  await fs.writeFile(mainPath, source)

  await t.test('本地预检区分已校对文字、表头、标识符、漏扫图注和仍需补译的段落', async () => {
    const legacy = current.filter(row => row.kind !== 'caption').map(row => row.kind === 'cell' ? fallback(row) : row)
    for (const [saved, cached, expected] of [
      [state, current, { refresh: false, preserved: 0, localized: 0, added: 0 }],
      [{ ...state, stage: 'degraded', pdfPath: undefined, segmentDone: 4, segmentTotal: 4, fallbackCount: 3 },
        legacy, { refresh: true, preserved: 1, localized: 1, added: 1 }],
    ] as const) {
      await writeState(saved)
      await fs.writeFile(paths.segmentsPath(id), JSON.stringify(cached))
      const result = await plan()
      assert.equal(result.status, 200)
      assert.equal(result.headers.get('cache-control'), 'no-store')
      assert.deepEqual(await result.json(), { plan: { updatedAt: stamp, remaining: 2, ...expected } })
      assert.equal(await fs.readFile(paths.statePath(id), 'utf8'), JSON.stringify(saved))
      assert.equal(await fs.readFile(paths.segmentsPath(id), 'utf8'), JSON.stringify(cached))
      assert.equal(await fs.readFile(mainPath, 'utf8'), source)
      assert.equal(activeJobCount(), 0)
    }
  })

  await t.test('旧版标注完成也会检查遗漏图注，当前完整译本和试排无需反复扫描', async () => {
    const { shouldInspectScan } = await import('../src/lib/labels')
    const { SCAN_REVISION } = await import('../src/lib/types')
    const legacy = current.filter(row => row.kind !== 'caption').map(row => row.status !== 'fallback' ? row :
      { ...row, status: 'done' as const, zhPayload: '我们再次核对计算结果。', zhText: '我们再次核对计算结果。', zhLatex: '我们再次核对计算结果。' })
    const old = { ...state, scanRevision: 3, segmentTotal: legacy.length, segmentDone: legacy.length, fallbackCount: 0 }
    await writeState(old)
    await fs.writeFile(paths.segmentsPath(id), JSON.stringify(legacy))
    assert.equal(shouldInspectScan(old), true)
    assert.equal(shouldInspectScan({ ...old, scanRevision: SCAN_REVISION }), false)
    assert.equal(shouldInspectScan({ ...old, scanRevision: SCAN_REVISION, fallbackCount: 1 }), true)
    assert.equal(shouldInspectScan({ ...old, preview: true }), false)
    assert.equal(shouldInspectScan({ ...old, stage: 'compiling' }), false)
    const response = await plan()
    assert.equal(response.status, 200)
    const result = (await response.json()).plan
    assert.equal(result.refresh, true)
    assert.equal(result.added, 1)
    assert.equal(result.remaining, 1)
    assert.equal(await fs.readFile(paths.statePath(id), 'utf8'), JSON.stringify(old))
    assert.equal(activeJobCount(), 0)
  })

  await t.test('预检拒绝空版本、过期页面、样张、未完成的译本和已变更的源码', async () => {
    await writeState(state)
    await fs.writeFile(paths.segmentsPath(id), JSON.stringify(current))
    assert.deepEqual(await (await get(paper.GET, '')).json(), { state })
    for (const invalid of ['', 'not-a-revision', later]) {
      const result = await plan(invalid)
      assert.equal(result.status, 409)
      assert.match((await result.json()).error, /刷新/)
    }
    const preview = 'preview-' + id
    await fs.mkdir(paths.paperDir(preview), { recursive: true })
    await writeState({ ...state, id: preview, preview: true })
    assert.equal((await plan(stamp, preview)).status, 409)
    await writeState({ ...state, stage: 'paused' })
    assert.equal((await plan()).status, 409)
    await writeState(state)
    await fs.writeFile(mainPath, source.replace('first', 'third'))
    const changed = await plan()
    assert.equal(changed.status, 409)
    assert.match((await changed.json()).error, /重新编译/)
    assert.equal(await fs.readFile(paths.segmentsPath(id), 'utf8'), JSON.stringify(current))
    await fs.writeFile(mainPath, source)
  })

  await t.test('扫描源码期间版本变化，不能把旧预估返回给新页面', async t => {
    await writeState(state)
    await fs.writeFile(paths.segmentsPath(id), JSON.stringify(current))
    const read = fs.readFile
    let switched = false
    t.mock.method(fs, 'readFile', async (...args: Parameters<typeof read>) => {
      if (!switched && args[0] === mainPath) {
        switched = true
        await writeState({ ...state, updatedAt: later })
      }
      return read(...args)
    })
    const stale = await plan()
    assert.ok(switched)
    assert.equal(stale.status, 409)
    assert.match((await stale.json()).error, /刷新/)
    assert.equal((await plan(later)).status, 200)
  })

  const first = Buffer.from('%PDF-1.7\nOriginal\n%%EOF\n')
  const second = Buffer.from('%PDF-1.7\nReplaced\n%%EOF\n')
  await t.test('损坏的本地版本号不能生成 ETag 或绕过预检', async () => {
    await fs.writeFile(paths.pdfPath(id), first)
    for (const updatedAt of ['', '  ', '\ud800', 'not-a-date', '2026-13-01T12:00:00Z', 'X'.repeat(256)]) {
      await writeState({ ...state, updatedAt })
      assert.equal((await get(pdf.GET, '/pdf')).status, 409)
      assert.equal((await plan('')).status, 409)
    }
    const oldStamp = '2026-01-02T03:04:05Z'
    await writeState({ ...state, updatedAt: oldStamp })
    assert.deepEqual(Buffer.from(await (await view(oldStamp)).arrayBuffer()), first)
  })

  await t.test('等长 PDF 更新后拒绝旧链接，旧 If-Range 只能获取完整新版', async () => {
    assert.equal(first.length, second.length)
    await writeState(state)
    await fs.writeFile(paths.pdfPath(id), first)
    const full = await view(stamp)
    assert.equal(full.status, 200)
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), first)
    const oldTag = full.headers.get('etag')
    assert.ok(oldTag && /^"[^"]+"$/.test(oldTag))
    const range = 'bytes=9-12'
    const part = await view(stamp, { range, 'if-range': oldTag })
    assert.equal(part.status, 206)
    assert.equal(part.headers.get('content-range'), 'bytes 9-12/' + first.length)
    assert.equal(part.headers.get('content-length'), '4')
    assert.equal(part.headers.get('etag'), oldTag)
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), first.subarray(9, 13))

    await fs.writeFile(paths.pdfPath(id), second)
    await writeState({ ...state, updatedAt: later })
    for (const invalid of ['', 'not-a-revision', stamp]) {
      const stale = await view(invalid, { range, 'if-range': oldTag })
      assert.equal(stale.status, 409)
      assert.equal(stale.headers.get('cache-control'), 'no-store')
      assert.equal(stale.headers.has('content-range'), false)
      assert.match(await stale.text(), /重新打开/)
    }
    const next = await view(later, { range: 'bytes=-6' })
    assert.equal(next.status, 206)
    assert.deepEqual(Buffer.from(await next.arrayBuffer()), second.subarray(-6))
    const tag = next.headers.get('etag')
    assert.ok(tag && tag !== oldTag)
    for (const ifRange of [oldTag, 'W/' + tag, 'not-an-etag']) {
      const response = await get(pdf.GET, '/pdf', { range, 'if-range': ifRange })
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('etag'), tag)
      assert.equal(response.headers.get('content-length'), String(second.length))
      assert.equal(response.headers.has('content-range'), false)
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), second)
    }
    const beyond = 'bytes=' + second.length + '-'
    const invalid = await view(later, { range: beyond, 'if-range': tag })
    assert.equal(invalid.status, 416)
    assert.equal(invalid.headers.get('content-range'), 'bytes */' + second.length)
    const download = await get(pdf.GET, '/pdf?download=1&v=' + encodeURIComponent(later),
      { range: beyond, 'if-range': oldTag })
    assert.equal(download.status, 200)
    assert.match(download.headers.get('content-disposition') ?? '', /^attachment;/)
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), second)
  })

  await t.test('切换文件和发布状态之间不能读取中间译本，失败回滚也会使旧读取失效', async t => {
    const previous = current.map((row, i) => i === 1
      ? { ...row, status: 'done', zhPayload: '另一组比较见下一节。' } : row)
    await writeState({ ...state, updatedAt: later, previousAvailable: true })
    await fs.writeFile(paths.pdfPath(id), second)
    await fs.writeFile(paths.segmentsPath(id), JSON.stringify(current))
    await fs.writeFile(paths.backupPath(id), JSON.stringify({ ...state, fallbackCount: 1 }))
    await fs.writeFile(paths.backupSegmentsPath(id), JSON.stringify(previous))
    await fs.writeFile(paths.backupPdfPath(id), first)
    const other = '2501.01235'
    await fs.mkdir(paths.paperDir(other), { recursive: true })
    await writeState({ ...state, id: other, meta: { id: other } })
    await fs.writeFile(paths.pdfPath(other), second)
    const full = await view(later)
    const tag = full.headers.get('etag')
    assert.ok(tag)
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), second)
    const range = { range: 'bytes=9-12', 'if-range': tag }
    const readFile = fs.readFile, rename = fs.rename
    let delayed = true, fail = true
    const responses: number[][] = []
    // Start before the swap, read the temporary rows, return after rollback.
    let release!: (rows: string) => void
    const pending = new Promise<string>(resolve => { release = resolve })
    t.mock.method(fs, 'readFile', async (...args: Parameters<typeof readFile>) => {
      if (delayed && args[0] === paths.segmentsPath(id)) {
        delayed = false
        return pending
      }
      return readFile(...args)
    })
    let temporary = ''
    t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
      // Only fail the final commit, after the new recovery marker and both
      // target files are present. An undo publishes the original state.
      if (args[1] === paths.statePath(id) && String(args[0]).endsWith('.tmp') &&
          JSON.parse(await readFile(String(args[0]), 'utf8')).stage === 'done') {
        temporary = await readFile(paths.segmentsPath(id), 'utf8')
        assert.equal(temporary, JSON.stringify(previous))
        assert.deepEqual(await readFile(paths.pdfPath(id)), first)
        const unrelated = await get(pdf.GET, '/pdf?v=' + encodeURIComponent(stamp), {}, other)
        assert.deepEqual(Buffer.from(await unrelated.arrayBuffer()), second)
        responses.push([(await view(later, range)).status, (await plan(later)).status])
        if (fail) throw Object.assign(new Error('模拟状态提交失败'), { code: 'ENOSPC' })
      }
      return rename(...args)
    })
    const inFlight = assert.rejects(getSegments(id), /刷新/)
    try { await assert.rejects(paperAction(id, 'restore', later), /恢复写入失败/) }
    finally { release(temporary); await inFlight }
    assert.deepEqual(responses, [[409, 409]])
    assert.deepEqual(Buffer.from(await (await view(later)).arrayBuffer()), second)
    assert.equal((await (await plan(later)).json()).plan.remaining, 2)
    fail = false
    const restored = await paperAction(id, 'restore', later)
    assert.deepEqual(responses, [[409, 409], [409, 409]])
    assert.equal((await view(later, range)).status, 409)
    assert.deepEqual(Buffer.from(await (await view(restored.updatedAt)).arrayBuffer()), first)
    assert.equal((await (await plan(restored.updatedAt)).json()).plan.remaining, 1)
  })

  assert.equal(activeJobCount(), 0)
  assert.equal(downloads.mock.callCount(), 0)
  assert.equal(requests.mock.callCount(), 0)
})
