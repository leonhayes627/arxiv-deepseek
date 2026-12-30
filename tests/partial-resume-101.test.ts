import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import undici from 'undici'
import type { PaperState, Segment } from '../src/lib/types'

const stamp = '2026-01-01T00:00:00.000Z'
const first = '缓存中的第一段译文。'
const corrected = '第一段人工校订稿。'
const source = [
  '\\documentclass{article}', '\\begin{document}',
  'First we select the relevant observations.', '',
  'Next we estimate the range of the measurements.', '',
  'Finally we compare the two independent samples.', '\\end{document}',
].join('\n')

test('部分译文的离线重编、断点恢复和已确认的补译范围', { timeout: 20000 }, async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-partial-101-'))
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'no-tex')
  process.env.DEEPSEEK_API_KEY = 'offline-partial-fixture'
  process.env.DEEPSEEK_MODEL = 'deepseek-flash'
  t.after(async () => {
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-partial-101-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const downloads = t.mock.method(undici, 'fetch', async () => { throw new Error('本测试禁止下载') })
  const calls: string[] = []
  const api = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions')
    const body = JSON.parse(String(init.body))
    calls.push(body.messages[1].content.split('待译片段：\n').at(-1))
    return Response.json({ error: { code: 402 } }, { status: 402 })
  })
  const p = await import('../src/lib/paths')
  assert.equal(p.CACHE_ROOT, dir)
  const { prepareSegments } = await import('../src/lib/latex/segments')
  const { activeJobCount, getSegments, getState, recompileCachedPaper, paperAction, reviewPaper } =
    await import('../src/lib/pipeline')
  const write = (file: string, value: unknown) => fs.writeFile(file, JSON.stringify(value))
  const file = (id: string) => path.join(p.srcDir(id), 'main.tex')
  const checkpoints = async (id: string) => (await fs.readdir(p.paperDir(id))).filter(f => f.startsWith('reset-')).sort()
  const settings = { provider: 'deepseek' as const, model: 'deepseek-flash', concurrency: 1 }
  await fs.mkdir(path.join(dir, '_settings'))
  await write(path.join(dir, '_settings', 'translation.json'), settings)

  async function seed(id: string, stage: 'paused' | 'failed', text = source) {
    const state: PaperState = {
      id, meta: { id, title: 'Measurements', titleZh: '测量值', abstract: 'Summary.' },
      stage, segmentDone: 1, segmentTotal: 0, compileRounds: 0, warnings: [],
      createdAt: stamp, updatedAt: stamp, translation: settings,
      usage: { requests: 1, promptTokens: 10, completionTokens: 5 },
    }
    const rows = prepareSegments(new Map([['main.tex', text]]), [], state.meta, 'main.tex').get('main.tex')!
    state.segmentTotal = rows.length
    Object.assign(rows[0], { status: 'done', attempts: 1, zhPayload: first, zhText: first, zhLatex: first })
    await fs.mkdir(p.srcDir(id), { recursive: true })
    await fs.writeFile(file(id), text)
    await write(p.segmentsPath(id), rows)
    await write(p.statePath(id), state)
    return { rows: JSON.parse(JSON.stringify(rows)) as Segment[], state }
  }
  async function drain() {
    for (let i = 0; i < 600 && activeJobCount(); i++) await wait(5)
    assert.equal(activeJobCount(), 0)
  }
  const restore = async (id: string) => paperAction(id, 'restore', (await getState(id))!.updatedAt)
  async function edit(id: string) {
    const state = (await getState(id))!
    await reviewPaper(id, state.updatedAt, [{ id: (await getSegments(id))[0].id, text: corrected }], false)
    await drain()
    assert.equal((await getSegments(id))[0].zhPayload, corrected)
  }

  await t.test('暂停和失败的任务重复离线重编后仍能恢复原来的进度、译文和用量', async () => {
    process.env.DEEPSEEK_API_KEY = ''
    try {
      for (const stage of ['paused', 'failed'] as const) {
        const id = stage === 'paused' ? '2606.71001' : '2606.71002'
        const { rows, state } = await seed(id, stage)
        const firstResult = await recompileCachedPaper(id)
        assert.equal(firstResult?.stage, 'degraded')
        assert.equal(firstResult.previousAvailable, true)
        assert.equal(firstResult.fallbackCount, 2)
        assert.deepEqual(firstResult.usage, state.usage)
        assert.deepEqual((await getSegments(id)).map(r => r.status), ['done', 'fallback', 'fallback'])
        const saved = await checkpoints(id)
        assert.equal(saved.length, 2)
        await recompileCachedPaper(id)
        assert.deepEqual(await checkpoints(id), saved)
        const restored = await restore(id)
        assert.equal(restored.stage, stage)
        assert.equal(restored.segmentDone, 1)
        assert.deepEqual(restored.usage, state.usage)
        assert.deepEqual(await getSegments(id), rows)
        assert.deepEqual(await checkpoints(id), [])
      }
      assert.equal(api.mock.callCount(), 0)
    } finally { process.env.DEEPSEEK_API_KEY = 'offline-partial-fixture' }
  })

  await t.test('重编后做过本地校对，恢复到部分译文后仍能撤回到校对版本', async () => {
    const id = '2606.71003'
    const { rows } = await seed(id, 'paused')
    await recompileCachedPaper(id)
    await edit(id)
    const restored = await restore(id)
    assert.deepEqual(await getSegments(id), rows)
    assert.equal(restored.previousAvailable, true)
    assert.equal((await restore(id)).previousAvailable, false)
    assert.equal((await getSegments(id))[0].zhPayload, corrected)
    assert.deepEqual(await checkpoints(id), [])
    assert.equal(api.mock.callCount(), 0)
  })

  await t.test('两个断点都含校对时仍可恢复到最新校对，不会无限互相备份', async () => {
    const id = '2606.71005'
    const { rows } = await seed(id, 'failed')
    rows[0].reviewed = true
    await write(p.segmentsPath(id), rows)
    await recompileCachedPaper(id)
    await edit(id)
    assert.equal((await restore(id)).stage, 'failed')
    assert.deepEqual(await getSegments(id), rows)
    await recompileCachedPaper(id)
    assert.equal((await restore(id)).stage, 'failed')
    assert.deepEqual(await getSegments(id), rows)
    const last = await restore(id)
    assert.equal(last.previousAvailable, false)
    assert.equal('restoreUndo' in last, false)
    assert.equal((await getSegments(id))[0].zhPayload, corrected)
    assert.deepEqual(await checkpoints(id), [])
    await assert.rejects(restore(id), /没有可恢复/)
    assert.equal(api.mock.callCount(), 0)
  })

  await t.test('恢复断点途中提交和回滚都写盘失败，重启后校对和原断点仍可依次找回', async t => {
    const id = '2606.71006'
    const { rows } = await seed(id, 'paused')
    await recompileCachedPaper(id)
    await edit(id)
    const saved = await checkpoints(id)
    const rename = fs.rename
    let commits = 0, replacements = 0
    t.mock.method(fs, 'rename', async (from: string, to: string) => {
      if ((to === p.statePath(id) && ++commits === 2) || (to === p.segmentsPath(id) && ++replacements === 2)) {
        throw Object.assign(new Error('磁盘已满'), { code: 'ENOSPC' })
      }
      return rename(from, to)
    })
    await assert.rejects(restore(id), /未能回滚/)
    assert.equal((await getState(id))?.error?.code, 'RESTORE_INTERRUPTED')
    await assert.rejects(paperAction(id, 'resume'), /先恢复/)
    await assert.rejects(recompileCachedPaper(id), /先恢复/)
    assert.equal((await restore(id)).previousAvailable, true)
    assert.equal((await getSegments(id))[0].zhPayload, corrected)
    assert.deepEqual(await checkpoints(id), saved)
    assert.equal((await restore(id)).stage, 'paused')
    assert.deepEqual(await getSegments(id), rows)
    assert.equal((await restore(id)).previousAvailable, false)
    assert.equal((await getSegments(id))[0].zhPayload, corrected)
    assert.deepEqual(await checkpoints(id), [])
    assert.equal(api.mock.callCount(), 0)
  })

  await t.test('增添段落时禁止直接续译，免费重编后只允许补译当前显示的未译段', async () => {
    const id = '2606.71004'
    const { rows } = await seed(id, 'failed')
    await fs.writeFile(file(id), source.replace('\\end{document}', '\nAdditional measurements were recorded.\n\\end{document}'))
    await assert.rejects(paperAction(id, 'resume', stamp), /免费重新编译/)
    assert.deepEqual(await getSegments(id), rows)
    assert.equal(api.mock.callCount(), 0)
    const refreshed = await recompileCachedPaper(id)
    assert.equal(refreshed?.fallbackCount, 3)
    assert.equal(api.mock.callCount(), 0)
    await assert.rejects(paperAction(id, 'resume', stamp), /已更新/)
    await paperAction(id, 'resume', refreshed.updatedAt)
    await drain()
    assert.deepEqual(calls, [rows[1].payload])
    assert.equal((await getSegments(id))[0].zhPayload, first)
    assert.equal((await getState(id))?.error?.code, 'DEEPSEEK_402')
    await restore(id)
    assert.deepEqual(await getSegments(id), rows)
  })
  await t.test('离线重编后补译成功，再找回原断点时不丢失新译文', async t => {
    const id = '2606.71007'
    const { rows } = await seed(id, 'paused')
    const result = await recompileCachedPaper(id)
    const sent: string[] = []
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      assert.equal(url, 'https://api.deepseek.com/chat/completions')
      const body = JSON.parse(String(init.body))
      sent.push(body.messages[1].content.split('待译片段：\n').at(-1))
      return Response.json({ choices: [{ message: { content: '补译后的段落。' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2 } })
    })
    await paperAction(id, 'resume', result!.updatedAt)
    await drain()
    assert.deepEqual(sent, rows.slice(1).map(row => row.payload))
    const completed = await getSegments(id)
    assert.deepEqual(completed.map(row => row.zhPayload), [first, '补译后的段落。', '补译后的段落。'])
    const restored = await restore(id)
    assert.deepEqual(await getSegments(id), rows)
    assert.equal(restored.previousAvailable, true)
    assert.equal((await restore(id)).previousAvailable, false)
    assert.deepEqual(await getSegments(id), completed)
    assert.equal(sent.length, 2)
  })
  assert.equal(downloads.mock.callCount(), 0)
})
