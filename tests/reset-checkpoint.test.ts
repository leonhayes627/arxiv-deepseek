import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import undici from 'undici'
import type { PaperState, Segment } from '../src/lib/types'

const stamp = '2026-01-01T00:00:00.000Z'
const A = '第一版译文。', B = '用户校对过的内容。', C = '新任务只译完了第一段。'

function row(id: number, zh?: string): Segment {
  const payload = 'A short paragraph.'
  return {
    id, start: id * 30, end: id * 30 + payload.length, line: id + 1, kind: 'para', file: 'article.txt',
    payload, origLatex: payload, tokens: [], status: zh ? 'done' : 'pending', attempts: zh ? 1 : 0,
    zhPayload: zh, zhText: zh, zhLatex: zh, reviewed: zh === B,
  }
}

test('重译下载失败仍能逐次找回人工校对、旧译本和部分进度', { timeout: 15000 }, async t => {
  const parent = await fs.realpath(os.tmpdir())
  const root = await fs.mkdtemp(path.join(parent, 'arxiv-reset-test-'))
  process.env.ARXIV_CACHE_ROOT = root
  process.env.DEEPSEEK_API_KEY = 'offline-reset-fixture'
  process.env.DEEPSEEK_MODEL = 'deepseek-flash'
  t.after(async () => {
    if (path.dirname(root) === parent && path.basename(root).startsWith('arxiv-reset-test-')) {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const now = Date.now
  let clock = 0
  t.mock.method(Date, 'now', () => now() + clock)
  const downloads = t.mock.method(undici, 'fetch', async () => {
    clock += 3500
    return new Response(null, { status: 404 })
  })
  const paid = t.mock.method(globalThis, 'fetch', async () => { throw new Error('禁止联网') })
  const p = await import('../src/lib/paths')
  const { paperAction, activeJobCount, getState, getSegments } = await import('../src/lib/pipeline')
  assert.equal(p.CACHE_ROOT, root)
  const write = (file: string, data: unknown) => fs.writeFile(file, JSON.stringify(data))
  const checkpoints = async (id: string) => (await fs.readdir(p.paperDir(id))).filter(f => f.startsWith('reset-')).sort()
  async function seed(id: string, previousAvailable = true) {
    const state: PaperState = {
      id, meta: { id, title: 'Measurements', abstract: 'Summary.' }, stage: 'degraded',
      segmentDone: 1, segmentTotal: 1, previousAvailable, warnings: [], compileRounds: 0,
      translation: { provider: 'deepseek', model: 'deepseek-flash', concurrency: 1 },
      createdAt: stamp, updatedAt: stamp,
    }
    await fs.mkdir(p.paperDir(id), { recursive: true })
    if (previousAvailable) {
      await write(p.backupPath(id), { ...state, previousAvailable: false })
      await write(p.backupSegmentsPath(id), [row(0, A)])
    }
    await write(p.statePath(id), state)
    await write(p.segmentsPath(id), [row(0, B)])
    return state
  }
  async function interrupt(id: string, text = C) {
    await write(p.statePath(id), { ...await getState(id), stage: 'translating', segmentDone: 1, segmentTotal: 2 })
    await write(p.segmentsPath(id), [row(0, text), row(1)])
  }
  async function failReset(id: string) {
    const before = downloads.mock.callCount()
    const version = (await getState(id))!.updatedAt
    const results = await Promise.allSettled([paperAction(id, 'reset', version), paperAction(id, 'reset', version)])
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
    for (let i = 0; i < 500 && activeJobCount(); i++) await delay(5)
    assert.equal(activeJobCount(), 0)
    assert.equal((await getState(id))?.stage, 'failed')
    assert.equal(downloads.mock.callCount() - before, 3)
    assert.equal(paid.mock.callCount(), 0)
    assert.deepEqual(await getSegments(id), [])
  }
  async function restore(id: string, text: string, more: boolean) {
    const previous = await paperAction(id, 'restore', (await getState(id))!.updatedAt)
    assert.equal(!!previous.previousAvailable, more)
    assert.equal((await getSegments(id))[0].zhPayload, text)
    return previous
  }
  await t.test('空重试不覆盖旧版本，恢复旧版后还能撤回到人工校对', async () => {
    const id = '2601.70301'
    await seed(id)
    await failReset(id)
    const initial = await checkpoints(id)
    assert.equal(initial.length, 2)
    await failReset(id)
    assert.deepEqual(await checkpoints(id), initial)
    await interrupt(id)
    await failReset(id)
    assert.equal((await checkpoints(id)).length, 4)
    await assert.rejects(paperAction(id, 'restore', stamp), /已更新/)
    const partial = await restore(id, C, true)
    assert.equal(partial.stage, 'paused')
    assert.equal((await getSegments(id))[1].status, 'pending')
    await restore(id, B, true)
    await restore(id, A, true)
    await restore(id, B, false)
    assert.deepEqual(await checkpoints(id), [])
  })
  await t.test('上次进程只翻完一部分，没有更早备份', async () => {
    const id = '2601.70302'
    await seed(id, false)
    await interrupt(id)
    await failReset(id)
    await failReset(id)
    assert.equal((await restore(id, C, false)).segmentDone, 1)
  })
  await t.test('反复重译至多增加三个还原点，不会挤掉人工校对和最初的备份', async () => {
    const id = '2601.70305'
    const state = await seed(id)
    await failReset(id)
    const complete = '最近完整译本。'
    await write(p.statePath(id), { ...await getState(id), stage: 'degraded', segmentTotal: 1, segmentDone: 1 })
    await write(p.segmentsPath(id), [row(0, complete)])
    await failReset(id)
    for (let i = 0; i < 5; i++) {
      await interrupt(id, C + i)
      await failReset(id)
      assert.equal((await checkpoints(id)).length, 6)
    }
    assert.deepEqual(JSON.parse(await fs.readFile(p.backupPath(id), 'utf8')), { ...state, previousAvailable: false })
    await restore(id, C + 4, true)
    await restore(id, complete, true)
    await restore(id, B, true)
    await restore(id, A, true)
    await restore(id, B, false)
  })
  await t.test('恢复时替换段落后进程退出，重启后两份原稿仍有入口', async t => {
    const id = '2601.70306'
    const state = await seed(id)
    const rename = fs.rename
    let marker = ''
    t.mock.method(fs, 'rename', async (from: string, to: string) => {
      await rename(from, to)
      if (!marker && to === p.segmentsPath(id)) marker = await fs.readFile(p.statePath(id), 'utf8')
    })
    await restore(id, A, true)
    // Simulate the durable files immediately before the final state commit.
    await fs.writeFile(p.statePath(id), marker)
    await write(p.backupPath(id), { ...state, previousAvailable: false })
    await write(p.backupSegmentsPath(id), [row(0, A)])
    assert.equal((await getState(id))?.error?.code, 'RESTORE_INTERRUPTED')
    await assert.rejects(paperAction(id, 'reset'), /先恢复/)
    await restore(id, B, true)
    await restore(id, A, true)
    await restore(id, B, false)
  })
  await t.test('恢复提交与回滚都失败时仍保留校对的恢复入口', async t => {
    const id = '2601.70308'
    await seed(id)
    const rename = fs.rename
    let commits = 0, replacements = 0
    t.mock.method(fs, 'rename', async (from: string, to: string) => {
      if ((to === p.statePath(id) && ++commits === 2) || (to === p.segmentsPath(id) && ++replacements === 2)) {
        throw Object.assign(new Error('磁盘已满'), { code: 'ENOSPC' })
      }
      return rename(from, to)
    })
    await assert.rejects(paperAction(id, 'restore'), /未能回滚/)
    assert.equal((await getState(id))?.error?.code, 'RESTORE_INTERRUPTED')
    await restore(id, B, true)
    await restore(id, A, true)
    await restore(id, B, false)
  })
  await t.test('复制新译本时空间耗尽，不删除尚未被新版本成功替代的旧还原点', async t => {
    const id = '2601.70307'
    await seed(id)
    await failReset(id)
    const before = await checkpoints(id)
    const state = { ...await getState(id), stage: 'done', segmentTotal: 1, segmentDone: 1, pdfPath: 'paper.pdf' }
    await write(p.statePath(id), state)
    await write(p.segmentsPath(id), [{ ...row(0, C), reviewed: true }])
    const bytes = Buffer.concat([Buffer.from('%PDF-fixture'), Buffer.alloc(1024 * 1024)])
    await fs.writeFile(p.pdfPath(id), bytes)
    const copy = fs.copyFile
    const full = t.mock.method(fs, 'copyFile', async (from: string, to: string) => {
      if (from !== p.pdfPath(id)) return copy(from, to)
      await fs.writeFile(to, bytes.subarray(0, 512))
      throw Object.assign(new Error('磁盘已满'), { code: 'ENOSPC' })
    })
    await assert.rejects(paperAction(id, 'reset'), /磁盘已满/)
    // Restoring B must not overwrite C if its reviewed PDF cannot be saved.
    await assert.rejects(paperAction(id, 'restore'), /恢复写入失败/)
    assert.deepEqual(await getState(id), state)
    assert.equal((await getSegments(id))[0].zhPayload, C)
    assert.deepEqual(await fs.readFile(p.pdfPath(id)), bytes)
    assert.deepEqual(await checkpoints(id), before)
    full.mock.restore()
    await restore(id, B, true)
    await restore(id, C, true)
    assert.deepEqual(await fs.readFile(p.pdfPath(id)), bytes)
    await restore(id, A, true)
    await restore(id, C, false)
    assert.deepEqual(await fs.readFile(p.pdfPath(id)), bytes)
    assert.deepEqual(await checkpoints(id), [])
  })
  await t.test('备份、发布、清空或恢复途中写盘失败都保留两份原稿', async t => {
    const id = '2601.70303'
    const original = await seed(id)
    const rename = fs.rename
    let fail: (file: string) => boolean = () => false
    t.mock.method(fs, 'rename', async (from: string, to: string) => {
      if (fail(to)) throw Object.assign(new Error('磁盘已满'), { code: 'ENOSPC' })
      return rename(from, to)
    })
    const before = downloads.mock.callCount()
    for (const target of ['rows', 'manifest', 'state', 'clear', 'restore', 'restore-commit']) {
      let writes = 0
      fail = file => target === 'restore-commit' ? file === p.statePath(id) && ++writes === 2 :
        target === 'rows' ? file.endsWith('-segments.json') :
        target === 'manifest' ? /reset-[a-f0-9]{32}\.json$/.test(file) :
          file === (target === 'clear' ? p.segmentsPath(id) : p.statePath(id))
      await assert.rejects(paperAction(id, target.startsWith('restore') ? 'restore' : 'reset', stamp))
      assert.equal(activeJobCount(), 0)
      assert.deepEqual(await getState(id), original)
      assert.equal((await getSegments(id))[0].zhPayload, B)
      assert.equal(JSON.parse(await fs.readFile(p.backupSegmentsPath(id), 'utf8'))[0].zhPayload, A)
      assert.deepEqual(await checkpoints(id), [])
    }
    fail = () => false
    await restore(id, A, true)
    await restore(id, B, false)
    assert.equal(downloads.mock.callCount(), before)
  })
  await t.test('导出使用已保存的校对标题，明确列出未译或缺失的段落，拒绝混用新旧译本', async t => {
    const id = '2601.70304'
    const { GET } = await import('../src/app/api/papers/[id]/text/route')
    const state = await seed(id, false)
    state.meta.titleZh = '旧标题'
    state.segmentTotal = 2
    state.stage = 'queued'
    state.compileOnly = true
    await write(p.statePath(id), state)
    const title = { ...row(0, B), kind: 'title' }
    const get = (mode: string, version = stamp) => GET(new Request(
      'http://localhost/api/papers/' + id + '/text?mode=' + mode + '&updatedAt=' + encodeURIComponent(version)),
    { params: Promise.resolve({ id }) })
    for (const mode of ['zh', 'parallel']) {
      await write(p.segmentsPath(id), [title, row(1, C)])
      const text = await (await get(mode)).text()
      assert.ok(text.includes(B) && text.includes(C) && !text.includes('旧标题'))
      assert.equal((await get(mode, 'stale')).status, 409)
      await write(p.segmentsPath(id), [title, row(1)])
      const unfinished = await (await get(mode)).text()
      assert.match(unfinished, /部分导出.*尚无译文/)
      assert.ok(unfinished.includes(row(1).payload))
      await write(p.segmentsPath(id), [title])
      const partial = await (await get(mode)).text()
      assert.match(partial, /部分导出.*缺失段落未导出/)
      assert.ok(partial.includes(B))
    }
    const read = fs.readFile
    t.mock.method(fs, 'readFile', async (file: string, encoding: 'utf8') => {
      if (file === p.segmentsPath(id)) {
        await write(p.statePath(id), { ...state, updatedAt: '2026-01-02T00:00:00.000Z' })
        await write(p.segmentsPath(id), [row(0, A), row(1, A)])
      }
      return read(file, encoding)
    })
    const mixed = await get('zh')
    assert.equal(mixed.status, 409)
    assert.match(await mixed.text(), /刷新/)
  })
  assert.equal(paid.mock.callCount(), 0)
})
