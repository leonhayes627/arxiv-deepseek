import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { PaperState } from '../src/lib/types'

const source = [
  '\\documentclass{article}', '\\title{Current measurements}', '\\begin{document}',
  'Our experiment yielded the following observations.', '',
  'The outcome was consistent across all conditions.', '\\end{document}',
].join('\n')
const stamp = '2026-01-01T00:00:00.000Z'

test('磁盘、免费重编和版本保护', { timeout: 25000 }, async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-recovery-'))
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'no-tex')
  process.env.DEEPSEEK_API_KEY = 'offline-storage-test'
  process.env.DEEPSEEK_MODEL = 'deepseek-flash'
  t.after(async () => {
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-recovery-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const prompt = JSON.parse(String(init.body)).messages[1].content.split('待译片段：\n').at(-1)
    requests.push(prompt)
    return Response.json({ choices: [{ message: { content: '完整的模拟译文。' }, finish_reason: 'stop' }] })
  })
  const p = await import('../src/lib/paths')
  assert.equal(p.CACHE_ROOT, dir)
  const { enqueue, recompileCachedPaper, getSegments, getState, paperAction, retryPlan, activeJobCount, subscribe } =
    await import('../src/lib/pipeline')
  const { prepareSegments } = await import('../src/lib/latex/segments')
  const write = (file: string, obj: unknown) => fs.writeFile(file, JSON.stringify(obj))
  const load = (file: string) => fs.readFile(file, 'utf8')
  const main = (id: string) => path.join(p.srcDir(id), 'main.tex')
  async function seed(id: string, tex = source) {
    const state: PaperState = {
      id, stage: 'done', pdfPath: 'paper.pdf', meta: { id }, segmentDone: 0, segmentTotal: 0,
      translation: { provider: 'deepseek', model: 'deepseek-flash', concurrency: 1 },
      createdAt: stamp, updatedAt: stamp, warnings: [], compileRounds: 0, fallbackCount: 0,
    }
    const rows = prepareSegments(new Map([['main.tex', tex]]), [], state.meta, 'main.tex').get('main.tex')!
    assert.ok(rows.length >= 2)
    for (const row of rows) {
      const value = '缓存中已有的译文。'
      Object.assign(row, { status: 'done', zhPayload: value, zhText: value, zhLatex: value, attempts: 1 })
    }
    state.segmentTotal = state.segmentDone = rows.length
    await fs.mkdir(p.srcDir(id), { recursive: true })
    await fs.writeFile(main(id), tex)
    await write(p.statePath(id), state)
    await write(p.segmentsPath(id), rows)
    await fs.writeFile(p.pdfPath(id), '%PDF-old-' + id)
    return { rows, state }
  }
  async function drained() {
    for (let i = 0; i < 800 && activeJobCount(); i++) await wait(5)
    assert.equal(activeJobCount(), 0)
  }
  const rename = fs.rename.bind(fs)
  const outOfSpace = () => Object.assign(new Error('模拟空间不足'), { code: 'ENOSPC' })
  await t.test('收到完成事件后可立即开始预检与恢复，不必等刷新', async () => {
    const id = '2501.34508'
    await seed(id)
    const ready = new Promise<void>((resolve, reject) => {
      const stop = subscribe(id, state => {
        if (state.stage !== 'degraded') return
        stop()
        void (async () => {
          assert.equal(activeJobCount(), 0)
          assert.equal((await retryPlan(id, state.updatedAt)).remaining, 0)
          assert.equal((await paperAction(id, 'restore', state.updatedAt)).stage, 'done')
        })().then(resolve, reject)
      })
    })
    await paperAction(id, 'recompile')
    await ready
  })

  await t.test('首次切段写入失败后保留空断点，再次继续可以正常启动', async t => {
    const id = '2501.34501'
    await fs.mkdir(p.srcDir(id), { recursive: true })
    await fs.writeFile(main(id), source)
    const start = requests.length
    let writes = 0
    t.mock.method(fs, 'rename', async (from: string, to: string) => {
      if (to === p.segmentsPath(id) && ++writes === 2) throw outOfSpace()
      return rename(from, to)
    })
    await enqueue(id)
    await drained()
    const failed = (await getState(id))!
    assert.equal(failed.stage, 'failed')
    assert.equal(requests.length, start)
    assert.equal((await getSegments(id)).length, 0)
    assert.equal(failed.segmentTotal, 0)
    await paperAction(id, 'resume', failed.updatedAt)
    await drained()
    assert.equal((await getState(id))?.stage, 'degraded')
    assert.equal(requests.length - start, 3)
  })

  await t.test('新扫描结果无法写入时保持旧行数，释放空间后仍可免费重编', async t => {
    const id = '2501.34502'
    const { rows } = await seed(id)
    const start = requests.length
    await fs.writeFile(main(id), source.replace('\\end{document}', '\nAn extra paragraph needs review.\n\\end{document}'))
    let once = true
    t.mock.method(fs, 'rename', async (from: string, to: string) => {
      if (once && to === p.segmentsPath(id)) {
        once = false
        throw outOfSpace()
      }
      return rename(from, to)
    })
    const failed = (await recompileCachedPaper(id))!
    assert.equal(failed.stage, 'failed')
    assert.equal(failed.segmentTotal, rows.length)
    assert.equal(await load(p.segmentsPath(id)), JSON.stringify(rows))
    const restored = await recompileCachedPaper(id)
    assert.equal(restored?.stage, 'degraded')
    assert.equal(restored?.segmentTotal, rows.length + 1)
    assert.equal(restored?.fallbackCount, 1)
    assert.equal(requests.length, start)
  })

  await t.test('重编切换到新行数后突然退出，只接受完整发布的扫描结果', async t => {
    const id = '2501.34509'
    const { rows } = await seed(id)
    const start = requests.length
    await fs.writeFile(main(id), source.replace('\\end{document}', '\nAn extra paragraph needs review.\n\\end{document}'))
    let interrupted = ''
    let published = ''
    t.mock.method(fs, 'rename', async (from: string, to: string) => {
      await rename(from, to)
      if (to === p.segmentsPath(id) && !interrupted) {
        interrupted = await load(p.statePath(id))
        published = await load(p.segmentsPath(id))
      }
    })
    assert.equal((await recompileCachedPaper(id))?.stage, 'degraded')
    // Reproduce the exact files between the row swap and the next state save.
    assert.equal(JSON.parse(interrupted).stage, 'segmenting')
    await fs.writeFile(p.statePath(id), interrupted)
    const changed = JSON.parse(published)
    assert.equal(changed.length, rows.length + 1)
    changed[0].zhText = '改动过的译文'
    await write(p.segmentsPath(id), changed)
    await assert.rejects(recompileCachedPaper(id), /缺失或不完整/)
    await fs.writeFile(p.segmentsPath(id), published)
    const resumed = (await getState(id))!
    assert.equal(resumed.stage, 'paused')
    assert.equal(resumed.segmentTotal, rows.length + 1)
    assert.equal(resumed.fallbackCount, 1)
    assert.equal('pendingScan' in resumed, false)
    assert.equal((await recompileCachedPaper(id))?.stage, 'degraded')
    assert.equal(requests.length, start)
  })

  await t.test('免费重编遇到完全不匹配的源码时保留有效的计数和译文', async () => {
    const id = '2501.34503'
    const { rows } = await seed(id)
    const start = requests.length
    await fs.writeFile(main(id), '\\documentclass{article}\n\\begin{document}\nAn unrelated replacement.\n\\end{document}')
    const failed = await recompileCachedPaper(id)
    assert.equal(failed?.stage, 'failed')
    assert.equal(failed?.segmentTotal, rows.length)
    assert.equal(await load(p.segmentsPath(id)), JSON.stringify(rows))
    await fs.writeFile(main(id), source)
    assert.equal((await recompileCachedPaper(id))?.stage, 'degraded')
    assert.equal(requests.length, start)
  })

  await t.test('PDF 文件损坏不阻止依靠完整的段落缓存免费重建和恢复', async () => {
    const id = '2501.34504'
    const { rows } = await seed(id)
    const start = requests.length
    await fs.writeFile(p.pdfPath(id), 'broken')
    const done = (await recompileCachedPaper(id))!
    assert.equal(done.stage, 'degraded')
    assert.equal(done.previousAvailable, true)
    assert.equal(await load(p.pdfPath(id)), 'broken')
    const previous = await paperAction(id, 'restore', done.updatedAt)
    assert.equal(previous.stage, 'degraded')
    assert.equal(previous.pdfPath, undefined)
    assert.equal(await load(p.segmentsPath(id)), JSON.stringify(rows))
    assert.equal(requests.length, start)
  })

  await t.test('未新增校对时恢复失败且文件回滚中断，不会显示混合版本或允许重译', async t => {
    const id = '2501.34507'
    const { state, rows } = await seed(id)
    const before = requests.length
    await write(p.statePath(id), { ...state, previousAvailable: true })
    await write(p.backupPath(id), state)
    const oldRows = rows.map(r => ({ ...r, zhText: '上一次译文', zhLatex: '上一次译文', zhPayload: '上一次译文' }))
    await write(p.backupSegmentsPath(id), oldRows)
    await fs.writeFile(p.backupPdfPath(id), '%PDF-backup')
    let replaced = false, failed = false
    t.mock.method(fs, 'rename', async (from: string, to: string) => {
      if (to === p.segmentsPath(id)) {
        if (replaced && failed) throw outOfSpace()
        replaced = true
      }
      if (!failed && to === p.pdfPath(id)) {
        failed = true
        throw outOfSpace()
      }
      return rename(from, to)
    })
    await assert.rejects(paperAction(id, 'restore', stamp), /未能回滚/)
    const interrupted = (await getState(id))!
    assert.equal(interrupted.error?.code, 'RESTORE_INTERRUPTED')
    assert.equal(interrupted.pdfPath, undefined)
    assert.equal(interrupted.segmentTotal, 0)
    await assert.rejects(paperAction(id, 'reset'), /先恢复/)
    t.mock.restoreAll()
    const restored = await paperAction(id, 'restore', interrupted.updatedAt)
    assert.equal(restored.stage, 'done')
    assert.ok(!restored.previousAvailable)
    assert.ok(Date.parse(restored.updatedAt) > Date.parse(interrupted.updatedAt))
    assert.equal(await load(p.segmentsPath(id)), JSON.stringify(oldRows))
    assert.equal(await load(p.pdfPath(id)), '%PDF-backup')
    assert.equal(requests.length, before)
  })

  await t.test('系统时钟回拨时，新编译和恢复的版本仍然严格递增', async () => {
    const id = '2501.34505'
    const { state } = await seed(id)
    state.updatedAt = '2090-01-01T00:00:00.000Z'
    await write(p.statePath(id), state)
    const done = (await recompileCachedPaper(id))!
    assert.ok(Date.parse(done.updatedAt) > Date.parse(state.updatedAt))
    const restored = await paperAction(id, 'restore', done.updatedAt)
    assert.ok(Date.parse(restored.updatedAt) > Date.parse(done.updatedAt))
    await assert.rejects(paperAction(id, 'reset', state.updatedAt), /已更新/)
  })

  await t.test('旧版漏译的短正文只在免费重扫后进入待补译列表', async () => {
    const id = '2501.34506'
    const tex = source.replace('The outcome was consistent across all conditions.', 'We failed.')
    const { rows } = await seed(id, tex)
    const last = rows.at(-1)!
    assert.equal(last.payload, 'We failed.')
    delete last.zhPayload
    Object.assign(last, { zhLatex: last.origLatex, zhText: last.enText, attempts: 0 })
    await write(p.segmentsPath(id), rows)
    const start = requests.length
    const plan = await retryPlan(id, stamp)
    assert.equal(plan.refresh, true)
    assert.equal(plan.remaining, 1)
    assert.equal(await load(p.segmentsPath(id)), JSON.stringify(rows))
    await assert.rejects(paperAction(id, 'resume', stamp), /没有待补译/)
    const updated = (await recompileCachedPaper(id))!
    assert.equal(updated.fallbackCount, 1)
    assert.equal(requests.length, start)
    await paperAction(id, 'resume', updated.updatedAt)
    await drained()
    assert.deepEqual(requests.slice(start), ['We failed.'])
    assert.equal((await getState(id))?.fallbackCount, 0)
    assert.equal((await getSegments(id))[0].zhPayload, rows[0].zhPayload)
  })
})
