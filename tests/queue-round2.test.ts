import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import undici from 'undici'
import type { PaperState, Segment } from '../src/lib/types'

const stamp = '2026-01-01T00:00:00.000Z'
const fakeKey = 'sk-queue-fixture-offline'
const source = [
  '\\documentclass{article}', '\\title{Small experiments}', '\\begin{document}',
  'A series of experiments produced promising results.', '',
  'This method is easy to implement.', '\\end{document}',
].join('\n')

// Isolate both the settings and the original documents before loading any
// service modules. No HTTP listener is necessary for these queue operations.
test('任务重试和译本恢复不会越过已确认的范围', { timeout: 30000 }, async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-queue-test-'))
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'no-tex')
  process.env.DEEPSEEK_API_KEY = fakeKey
  t.after(async () => {
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-queue-test-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  let calls = 0
  let fail = false
  let blocked: Promise<void> | undefined
  const downloads: string[] = []
  t.mock.method(undici, 'fetch', async (url: string) => {
    downloads.push(url)
    if (url.startsWith('https://arxiv.org/src/')) return new Response(source)
    const id = new URL(url).searchParams.get('id_list')
    if (id) return new Response('<feed><entry><id>https://arxiv.org/abs/' + id +
      '</id><title>Verified edition</title><summary>Verified abstract.</summary></entry></feed>')
    return new Response(null, { status: 404 })
  })
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls++
    assert.equal(url, 'https://api.deepseek.com/chat/completions')
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer ' + fakeKey)
    if (blocked) await blocked
    if (fail) return Response.json({ error: { message: 'offline' } }, { status: 402 })
    return Response.json({ choices: [{ message: { content: '本次补译。' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 6, completion_tokens: 4 } })
  })
  const p = await import('../src/lib/paths')
  const { paperAction, getState, getSegments, enqueue, activeJobCount, listPapers, reviewPaper } = await import('../src/lib/pipeline')
  const { prepareSegments } = await import('../src/lib/latex/segments')
  assert.equal(p.CACHE_ROOT, dir)
  const write = (file: string, value: unknown) => fs.writeFile(file, JSON.stringify(value))
  const load = (file: string) => fs.readFile(file, 'utf8')
  const mainFile = (id: string) => path.join(p.srcDir(id), 'main.tex')
  async function seed(id: string, partial = true, text = source) {
    const state: PaperState = {
      id, meta: { id, title: 'Small experiments', abstract: 'A short summary.' },
      stage: 'done', pdfPath: 'paper.pdf', fallbackCount: partial ? 1 : 0, segmentTotal: 0, segmentDone: 0,
      translation: { provider: 'deepseek', model: 'deepseek-flash', concurrency: 1 },
      compileRounds: 0, warnings: [], createdAt: stamp, updatedAt: stamp,
    }
    const rows = prepareSegments(new Map([['main.tex', text]]), [], state.meta, 'main.tex').get('main.tex')!
    assert.ok(rows.length >= 2)
    for (const row of rows) {
      const old = '已有译文。'
      Object.assign(row, partial && row === rows.at(-1)
        ? { status: 'fallback', zhLatex: row.origLatex, zhText: row.enText, error: '未通过校验' }
        : { status: 'done', zhPayload: old, zhLatex: old, zhText: old })
    }
    state.segmentDone = state.segmentTotal = rows.length
    await fs.mkdir(p.srcDir(id), { recursive: true })
    await fs.writeFile(mainFile(id), text)
    await write(p.statePath(id), state)
    await write(p.segmentsPath(id), rows)
    await fs.writeFile(p.pdfPath(id), '%PDF-old-' + id)
    return { state, rows }
  }
  async function waitUntil(done: () => boolean) {
    for (let i = 0; i < 500 && !done(); i++) await delay(10)
    assert.ok(done(), '等待队列超时')
  }
  const drained = () => waitUntil(() => activeJobCount() === 0)

  await t.test('损坏或版本错配的记录不影响其他论文，也不能校对、编译或覆盖', async () => {
    const good = '2511.11123', bad = '2511.11124v2'
    await seed(good)
    const { state, rows } = await seed(bad)
    const edit = [{ id: rows[0].id, text: '已校订的译文' }]
    const before = calls
    for (const broken of [{}, null, { ...state, meta: { id: '2511.11124', version: '1' } },
      { ...state, id: good, meta: { id: good } }, { ...state, meta: { id: '2511.11124', version: '2' }, updatedAt: 2 }]) {
      await write(p.statePath(bad), broken)
      assert.deepEqual((await listPapers()).map(x => x.id), [good])
      await assert.rejects(reviewPaper(bad, stamp, edit, true), /记录损坏|版本不一致/)
      await assert.rejects(reviewPaper(bad, stamp, edit, false), /记录损坏|版本不一致/)
      await assert.rejects(paperAction(bad, 'recompile'), /记录损坏|版本不一致/)
      await assert.rejects(enqueue(bad), /记录损坏|版本不一致/)
      await assert.rejects(fs.stat(p.backupPath(bad)), { code: 'ENOENT' })
      assert.equal(await load(p.statePath(bad)), JSON.stringify(broken))
    }
    assert.equal(calls, before)
  })

  await t.test('模型或账户设置已更改时拒绝旧窗口的收费操作，缺少主文件时保护已有译文', async () => {
    const id = '2511.11245'
    await seed(id)
    const before = calls
    const rows = await load(p.segmentsPath(id))
    const original = await load(p.statePath(id))
    const old = 'stale-revision'
    await assert.rejects(enqueue('2511.11246', false, false, old), /翻译设置已更改/)
    for (const a of ['reset', 'resume'] as const) {
      await assert.rejects(paperAction(id, a, stamp, old), /翻译设置已更改/)
    }
    assert.equal((await enqueue(id, false, false, old)).id, id)
    await fs.writeFile(mainFile(id), 'A figure without the main document.')
    await assert.rejects(paperAction(id, 'resume'), /缺少原始源码/)
    await assert.rejects(paperAction(id, 'recompile'), /本地论文源码/)
    assert.equal(await load(p.segmentsPath(id)), rows)
    assert.equal(await load(p.statePath(id)), original)
    await assert.rejects(fs.stat(p.backupPath(id)), { code: 'ENOENT' })
    assert.equal(calls, before)
  })

  await t.test('旧页面不得覆盖新版本，恢复前也必须在队列内核对时间', async () => {
    const id = '2511.11120'
    const { state, rows } = await seed(id)
    for (const action of ['reset', 'resume', 'recompile', 'restore'] as const) {
      await assert.rejects(paperAction(id, action, 'stale'), /状态已更新/)
    }
    assert.equal(await load(p.statePath(id)), JSON.stringify(state))
    assert.equal(await load(p.segmentsPath(id)), JSON.stringify(rows))
    await assert.rejects(fs.access(p.backupPath(id)), { code: 'ENOENT' })
    await paperAction(id, 'recompile', state.updatedAt)
    await drained()
    const current = await getState(id)
    assert.equal(current?.previousAvailable, true)
    await assert.rejects(paperAction(id, 'restore', state.updatedAt), /状态已更新/)
    await paperAction(id, 'restore', current!.updatedAt)
    assert.equal((await getState(id))?.stage, 'done')
    assert.equal(calls, 0)
  })

  await t.test('补译拒绝缺失的断点、插入的新内容和移位的旧段落', async () => {
    const id = '2511.11111'
    const { state, rows } = await seed(id)
    await fs.rm(p.segmentsPath(id))
    await assert.rejects(paperAction(id, 'resume'), /缓存译文/)
    await assert.rejects(paperAction(id, 'recompile'), /缓存译文/)
    for (const progress of [{ fallbackCount: 1 }, {
      fallbackCount: 0, usage: { requests: 1, promptTokens: 3, completionTokens: 2 },
    }]) {
      await write(p.statePath(id), { ...state, stage: 'failed', segmentDone: 0, ...progress })
      await assert.rejects(paperAction(id, 'resume'), /缓存译文/)
    }
    await write(p.statePath(id), state)
    await write(p.segmentsPath(id), rows)
    for (const changed of ['% shifted\n' + source, source.replace('\\end{document}', '\nA new result.\n\\end{document}')]) {
      await fs.writeFile(mainFile(id), changed)
      await assert.rejects(paperAction(id, 'resume'), /免费重新编译/)
    }
    assert.equal(await load(p.statePath(id)), JSON.stringify(state))
    assert.equal(await load(p.segmentsPath(id)), JSON.stringify(rows))
    assert.equal(calls, 0)
    assert.equal(activeJobCount(), 0)
  })

  await t.test('多次离线编译仍能恢复最初的译文及 PDF', async () => {
    const id = '2511.11122'
    const { rows } = await seed(id, false)
    for (const insert of ['A different result.', 'Another result.', 'A third result.']) {
      await fs.writeFile(mainFile(id), source.replace('This method is easy to implement.', insert))
      await paperAction(id, 'recompile')
      await drained()
      const current = await getState(id)
      assert.equal(current?.stage, 'degraded')
      assert.equal(current?.previousAvailable, true)
      assert.equal((await getSegments(id)).at(-1)?.origLatex?.trim(), insert)
      assert.equal(await load(p.backupSegmentsPath(id)), JSON.stringify(rows))
      assert.equal(await load(p.backupPdfPath(id)), '%PDF-old-' + id)
    }
    await paperAction(id, 'restore')
    assert.equal(await load(p.segmentsPath(id)), JSON.stringify(rows))
    assert.equal(await load(p.pdfPath(id)), '%PDF-old-' + id)
    assert.equal(calls, 0)
  })

  await t.test('上次离线编译中断、没有缺译或仅剩译文文件时，禁止隐式重译', async () => {
    const id = '2511.11112'
    const { state, rows } = await seed(id, false)
    await assert.rejects(paperAction(id, 'resume'), /没有待补译/)
    await write(p.statePath(id), { ...state, stage: 'compiling', compileOnly: true })
    assert.equal((await getState(id))?.stage, 'paused')
    await assert.rejects(paperAction(id, 'resume'), /离线编译/)
    await fs.rm(p.statePath(id))
    await assert.rejects(enqueue(id), /已有缓存/)
    assert.equal(await load(p.segmentsPath(id)), JSON.stringify(rows))
    assert.equal(await load(p.pdfPath(id)), '%PDF-old-' + id)
    assert.equal(calls, 0)
  })

  await t.test('离线编译失败后，缺失、错配或损坏的备份不得覆盖现有文件', async () => {
    const id = '2511.11113'
    const { rows } = await seed(id, false)
    await paperAction(id, 'recompile')
    await drained()
    const current = await getState(id)
    assert.equal(current?.stage, 'degraded')
    assert.equal(current?.previousAvailable, true)
    const backup = JSON.parse(await load(p.backupPath(id)))
    const pdf = await load(p.backupPdfPath(id))
    const otherId = '2511.22222'
    await fs.writeFile(p.pdfPath(id), '%PDF-current')
    await write(p.segmentsPath(id), [{ ...rows[0], zhText: '正在使用的另一版' }])
    const currentRows = await load(p.segmentsPath(id))
    const rejectRestore = async () => {
      await assert.rejects(paperAction(id, 'restore'), /旧译本/)
      assert.deepEqual(await getState(id), current)
      assert.equal(await getState(otherId), null)
      assert.equal(await load(p.pdfPath(id)), '%PDF-current')
      assert.equal(await load(p.segmentsPath(id)), currentRows)
      await fs.access(p.backupPath(id))
    }
    for (const bad of [{ ...backup, id: otherId }, { ...backup, stage: 'failed' }]) {
      await write(p.backupPath(id), bad)
      await rejectRestore()
    }
    await write(p.backupPath(id), backup)
    await write(p.backupSegmentsPath(id), rows.map(row => ({ ...row, zhText: '错误的备份' })))
    await rejectRestore()
    await write(p.backupSegmentsPath(id), rows)
    await fs.rm(p.backupPdfPath(id))
    await rejectRestore()
    await fs.writeFile(p.backupPdfPath(id), '%PDF-old-' + otherId)
    await rejectRestore()
    await fs.writeFile(p.backupPdfPath(id), pdf)
    // A disk-full error at any commit point must leave the original pair
    // usable, not just the older version which the user tried to restore.
    const rename = fs.rename
    for (const target of [p.segmentsPath(id), p.pdfPath(id), p.statePath(id)]) {
      let active = 0
      const fault = t.mock.method(fs, 'rename', async (from: string, to: string) => {
        if (to === target) {
          active = activeJobCount()
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        }
        return rename(from, to)
      })
      try {
        await assert.rejects(paperAction(id, 'restore'), /保留当前译本和备份/)
      } finally { fault.mock.restore() }
      assert.equal(active, 1)
      assert.equal(activeJobCount(), 0)
      assert.deepEqual(await getState(id), current)
      assert.equal(await load(p.pdfPath(id)), '%PDF-current')
      assert.equal(await load(p.segmentsPath(id)), currentRows)
      assert.equal(await load(p.backupPdfPath(id)), pdf)
      assert.deepEqual((await fs.readdir(p.paperDir(id))).filter(s => s.startsWith('restore-')), [])
    }
    await paperAction(id, 'restore')
    assert.equal((await getState(id))?.stage, 'done')
    assert.ok(!(await load(p.statePath(id))).includes('integrity'))
    assert.equal(await load(p.pdfPath(id)), pdf)
    assert.equal(await load(p.segmentsPath(id)), JSON.stringify(rows))
    await assert.rejects(fs.access(p.backupPath(id)), { code: 'ENOENT' })
    assert.equal(calls, 0)
  })

  await t.test('批量重复点击只接受一次补译，不额外请求元数据标题', async () => {
    const id = '2511.11114'
    const { rows } = await seed(id, true, source.replace('\\title{Small experiments}', ''))
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => paperAction(id, 'resume')))
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
    await drained()
    assert.equal(calls, 1)
    const translated = await getSegments(id)
    assert.equal(translated[0].zhText, rows[0].zhText)
    assert.equal(translated.at(-1)?.zhText, '本次补译。')
    await assert.rejects(paperAction(id, 'resume'), /没有待补译/)
    assert.equal(calls, 1)
  })

  await t.test('扫描器新增图注时，离线校对按源码位置应用，不会把旧编号当作新图注或擅自补译', async () => {
    const id = '2511.11156'
    const text = source.replace('A series', '\\subfloat[Detailed view of a sample.]{\\includegraphics{pic}}\n\nA series')
    const { state, rows } = await seed(id, true, text)
    const caption = rows.find(r => r.kind === 'caption')
    assert.ok(caption)
    const old = rows.filter(row => row !== caption).map((row, id) => ({ ...row, id }))
    const target = old.find(r => r.payload.startsWith('A series'))!
    assert.equal(target.id, caption.id)
    await write(p.statePath(id), { ...state, segmentTotal: old.length, segmentDone: old.length })
    await write(p.segmentsPath(id), old)
    const before = calls
    await assert.rejects(paperAction(id, 'resume'), /免费重新编译/)
    assert.equal(await load(p.segmentsPath(id)), JSON.stringify(old))
    await reviewPaper(id, stamp, [{ id: target.id, text: '实验结果令人鼓舞。' }], false)
    await drained()
    assert.equal(calls, before)
    const current = await getSegments(id)
    assert.equal(current.find(r => r.kind === 'caption')?.status, 'fallback')
    assert.equal(current.find(r => r.start === target.start)?.zhText, '实验结果令人鼓舞。')
    assert.equal(current.find(r => r.start === target.start)?.reviewed, true)
    await paperAction(id, 'restore')
    assert.equal(await load(p.segmentsPath(id)), JSON.stringify(old))
  })

  await t.test('校对在排队等待前已落盘，出队遇到源码变更仍能免费重新编译或恢复旧文', async () => {
    const first = '2511.11125', id = '2511.11126'
    await seed(first)
    const { rows } = await seed(id)
    const before = calls
    let release!: () => void
    blocked = new Promise<void>(resolve => { release = resolve })
    try {
      await paperAction(first, 'resume')
      await waitUntil(() => calls === before + 1)
      const next = await reviewPaper(id, stamp, [{ id: rows[0].id, text: '校对后的标题' }], false)
      assert.equal(next.state?.stage, 'queued')
      assert.equal((await getSegments(id))[0].zhText, '校对后的标题')
      assert.deepEqual(JSON.parse(await load(p.backupSegmentsPath(id))), JSON.parse(JSON.stringify(rows)))
      await fs.writeFile(mainFile(id), '% changed\n' + source)
    } finally {
      release()
      blocked = undefined
    }
    await drained()
    assert.equal((await getState(id))?.stage, 'failed')
    assert.equal((await getSegments(id))[0].zhText, '校对后的标题')
    await fs.writeFile(mainFile(id), source)
    await paperAction(id, 'recompile')
    await drained()
    assert.equal((await getState(id))?.meta.titleZh, '校对后的标题')
    await paperAction(id, 'restore')
    assert.equal((await getSegments(id))[0].zhText, '已有译文。')
    assert.equal(calls, before + 1)
  })

  await t.test('一篇任务排队时源码变化，出队后再次核对，保留恢复入口', async () => {
    const first = '2511.11115'
    const second = '2511.11116'
    const third = '2511.11119'
    await seed(first)
    await seed(second)
    const { rows } = await seed(third)
    const before = calls
    let release!: () => void
    blocked = new Promise<void>(resolve => { release = resolve })
    try {
      await paperAction(first, 'resume')
      await waitUntil(() => calls > before)
      await paperAction(second, 'resume')
      await paperAction(third, 'resume')
      assert.equal(activeJobCount(), 3)
      await fs.writeFile(mainFile(second), '% moved while waiting\n' + source)
      // The number of pending rows is unchanged, but the authorized row
      // has been replaced by a different one while the job was waiting.
      await write(p.segmentsPath(third), rows.map((row, i) => i === 1
        ? { ...row, status: 'fallback', zhPayload: undefined, zhText: row.enText, zhLatex: row.origLatex }
        : { ...row, status: 'done', zhPayload: '已完成。', zhText: '已完成。', zhLatex: '已完成。' }))
    } finally {
      release()
      blocked = undefined
    }
    await drained()
    for (const id of [second, third]) {
      const state = await getState(id)
      assert.equal(state?.stage, 'failed')
      assert.equal(state?.compileOnly, true)
      assert.equal(state?.previousAvailable, true)
      assert.match(state?.error?.message ?? '', /免费重新编译/)
      await paperAction(id, 'restore')
      assert.equal((await getState(id))?.stage, 'done')
    }
    assert.equal(calls - before, 1)
  })

  await t.test('首次任务可从持久化断点继续，补译失败后只重试缺失段落', async () => {
    const id = '2511.11117'
    const before = calls
    const { state, rows } = await seed(id)
    const pending: Segment = { ...rows.at(-1)!, status: 'pending', zhText: undefined, zhLatex: undefined }
    await write(p.segmentsPath(id), [...rows.slice(0, -1), pending])
    await write(p.statePath(id), {
      ...state, segmentDone: rows.length - 1, stage: 'translating', fallbackCount: 0, pdfPath: undefined,
    })
    await paperAction(id, 'resume')
    await drained()
    assert.equal((await getSegments(id))[0].zhText, '已有译文。')
    assert.equal(calls - before, 1)

    const retry = '2511.11118'
    await seed(retry, true, source.replace('\\title{Small experiments}', ''))
    fail = true
    await paperAction(retry, 'resume')
    await drained()
    assert.equal((await getState(retry))?.error?.code, 'DEEPSEEK_402')
    fail = false
    await paperAction(retry, 'resume')
    await drained()
    assert.equal((await getSegments(retry)).at(-1)?.zhText, '本次补译。')
    assert.equal(calls - before, 3)
  })

  await t.test('暂停针对正在执行的任务，进度时间已变化时仍可立即停止', async () => {
    const id = '2511.11121'
    const { state } = await seed(id)
    const before = calls
    let release!: () => void
    blocked = new Promise<void>(resolve => { release = resolve })
    try {
      await paperAction(id, 'resume', state.updatedAt)
      await waitUntil(() => calls > before)
      await paperAction(id, 'pause', 'stale')
    } finally {
      release()
      blocked = undefined
    }
    await drained()
    assert.equal((await getState(id))?.stage, 'paused')
    assert.equal(calls - before, 1)
    // Existing caches from earlier releases have no integrity manifest.
    const old = JSON.parse(await load(p.backupPath(id)))
    delete old.integrity
    await write(p.backupPath(id), old)
    await paperAction(id, 'restore')
    assert.equal((await getState(id))?.stage, 'done')
    assert.equal(calls - before, 1)
  })

  await t.test('跨试排和正式译本复用源码前核对版本，坏记录只按所选版本重新下载', async t => {
    assert.deepEqual(downloads, [])
    let now = 0
    t.mock.method(Date, 'now', () => now += 3100) // Advance the local arXiv cooldown between mocked responses.
    const stale = source.replace('Small experiments', 'Unrelated edition')
    for (const [i, reason] of ['version', 'missing', 'damaged', 'other-id', 'format', 'page-count'].entries()) {
      const base = '2511.1190' + i, id = base + 'v2'
      const preview = reason === 'other-id'
      const pdf = reason === 'format' || reason === 'page-count'
      const other = (preview ? '' : 'preview-') + (pdf ? 'pdf-' : '') + id
      const state: PaperState = {
        id: preview ? '2511.11999v2' : other, preview: !preview, preservePages: pdf,
        meta: { id: preview ? '2511.11999' : base, version: reason === 'version' ? '1' : '2', title: 'Unrelated edition' },
        stage: 'degraded', segmentTotal: 0, segmentDone: 0, compileRounds: 0, warnings: [],
        createdAt: stamp, updatedAt: stamp, pdfSource: pdf ? { pages: 2, textPages: 2 } : undefined,
      }
      const body = reason === 'page-count' ? '% arxiv-reader-pdf-v1\n' + stale : stale
      await fs.mkdir(p.srcDir(other), { recursive: true })
      await fs.writeFile(mainFile(other), body)
      if (reason !== 'missing') await fs.writeFile(p.statePath(other), reason === 'damaged' ? '{' : JSON.stringify(state))
      if (reason === 'page-count') {
        await fs.writeFile(path.join(p.srcDir(other), 'original.pdf'), '%PDF-1.4\nfixture\n%%EOF')
        await write(path.join(p.srcDir(other), 'pdf-source.json'), { pages: 1, textPages: 1 })
      }
      const before = calls
      const target = await enqueue(id, preview, pdf)
      await drained()
      const current = await getState(target.id)
      assert.equal(await load(mainFile(other)), body)
      if (pdf) {
        assert.deepEqual(downloads.splice(0), ['https://arxiv.org/pdf/' + id])
        assert.equal(current?.stage, 'failed') // The mocked PDF is unavailable.
        await assert.rejects(fs.stat(mainFile(target.id)), { code: 'ENOENT' })
        assert.equal(calls, before)
      } else {
        const urls = ['https://arxiv.org/src/' + id]
        if (!preview) urls.push('https://export.arxiv.org/api/query?id_list=' + id)
        assert.deepEqual(downloads.splice(0), urls)
        assert.equal(current?.stage, 'degraded') // This fixture has no TeX engine.
        assert.equal(current?.meta.version, '2')
        assert.equal(current?.meta.title, preview ? 'Small experiments' : 'Verified edition')
        assert.equal(await load(mainFile(target.id)), source)
        assert.equal(calls > before, !preview)
      }
    }
  })

  await t.test('未指定版本时，旧试排的英文元数据不被最新条目覆盖，也不复制占位译文', async () => {
    const id = '2511.11910', trial = 'preview-' + id
    const { state } = await seed(trial)
    await write(p.statePath(trial), { ...state, preview: true,
      meta: { id, title: 'Small experiments', abstract: 'An earlier abstract.', titleZh: '试排标题', abstractZh: '试排摘要' } })
    await enqueue(id)
    await drained()
    const result = await getState(id)
    assert.deepEqual(downloads, [])
    assert.equal(result?.stage, 'degraded')
    assert.equal(result?.meta.title, 'Small experiments')
    assert.equal(result?.meta.abstract, 'An earlier abstract.')
    assert.notEqual(result?.meta.titleZh, '试排标题')
    assert.notEqual(result?.meta.abstractZh, '试排摘要')
    assert.equal((await getSegments(id))[0].zhText, '本次补译。')
  })

  await t.test('旧无版本号任务续译时，缺少摘要也不取最新版标题', async () => {
    const id = '2511.11911'
    const { state } = await seed(id)
    await write(p.statePath(id), { ...state, meta: { id, title: 'Title of the cached edition' } })
    const before = calls
    await paperAction(id, 'resume')
    await drained()
    const current = await getState(id)
    assert.equal(current?.stage, 'degraded')
    assert.equal(current?.meta.title, 'Title of the cached edition')
    assert.deepEqual(downloads, [])
    assert.equal(calls - before, 1)
  })
})
