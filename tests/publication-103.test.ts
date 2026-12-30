import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { prepareSegments } from '../src/lib/latex/segments'
import { acceptPaper } from '../src/components/paper-session'
import type { PaperState } from '../src/lib/types'

const stamp = '2026-08-14T08:00:00.000Z'
const doc = '\\documentclass{article}\n\\begin{document}\nThe method improves accuracy.\n\\end{document}'
const original = '此方法提高准确率。'
const edited = '这种方法提高了准确率。'

test('跨窗口读取不会永久停在撤销的排队或恢复状态', { timeout: 30000 }, async t => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'arxiv-publication-'))
  process.env.ARXIV_CACHE_ROOT = root
  process.env.ARXIV_PDFTEX_ROOT = path.join(root, 'no-compiler')
  process.env.DEEPSEEK_API_KEY = 'offline-local-publication'
  const requests = t.mock.method(globalThis, 'fetch', async () => { throw new Error('禁止调用模型') })
  const p = await import('../src/lib/paths')
  const { paperAction, activeJobCount, getState, getSegments, listPapers, reviewPaper, subscribe } = await import('../src/lib/pipeline')
  assert.equal(p.CACHE_ROOT, root)
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }))

  async function seed(id: string) {
    await fs.mkdir(p.srcDir(id), { recursive: true })
    await fs.writeFile(path.join(p.srcDir(id), 'main.tex'), doc)
    const rows = prepareSegments(new Map([['main.tex', doc]]), [], { id }, 'main.tex').get('main.tex')!
    assert.equal(rows.length, 1)
    const state: PaperState = { id, meta: { id }, stage: 'degraded', warnings: [], previousAvailable: true,
      segmentDone: 1, segmentTotal: 1, createdAt: stamp, updatedAt: stamp, compileRounds: 0 }
    const row = { ...rows[0], status: 'done', attempts: 1, zhPayload: original, zhLatex: original, zhText: original }
    await fs.writeFile(p.statePath(id), JSON.stringify(state))
    await fs.writeFile(p.segmentsPath(id), JSON.stringify([row]))
    await fs.writeFile(p.backupPath(id), JSON.stringify({ ...state, previousAvailable: false }))
    await fs.writeFile(p.backupSegmentsPath(id), JSON.stringify([{ ...row, zhPayload: edited, zhLatex: edited, zhText: edited }]))
    return state
  }

  const secondWindow = async (id: string) => {
    const script = [
      "const p=require('./src/lib/paths')",
      "if(p.CACHE_ROOT!==process.env.ARXIV_CACHE_ROOT)throw Error('Wrong test workspace')",
      "const id=process.argv[1], url='http://localhost/api/papers/'+id+'/'",
      "const ctx={params:Promise.resolve({id})}",
      "const request=async (route, query)=>{ const api=require('./src/app/api/papers/[id]/'+route+'/route');" +
        "return (await api.GET(new Request(url+route+query),ctx)).status }",
      "require('./src/lib/pipeline').getState(id).then(async state=>{const v=encodeURIComponent(state.updatedAt);" +
        "const conflicts=await Promise.all([request('segments','?updatedAt='+v),request('segments','')," +
        "request('text','?updatedAt='+v),request('pdf','?v='+v)]);console.log(JSON.stringify({state,conflicts}))})",
    ].join(';')
    const { stdout } = await promisify(execFile)(process.execPath, ['--require', 'tsx/cjs', '-e', script, id],
      { timeout: 12000, windowsHide: true })
    const { state, conflicts } = JSON.parse(stdout)
    assert.deepEqual(conflicts, [409, 409, 409, 409])
    return state as PaperState
  }
  for (const [i, action] of (['review', 'reset', 'restore'] as const).entries()) {
    await t.test('替换段落失败时，其他窗口和迟到的读取都能回到原版本 ' + action, async t => {
      const id = '2608.2190' + i
      const saved = await seed(id)
      const events: PaperState[] = []
      const unsubscribe = subscribe(id, state => events.push(structuredClone(state)))
      t.after(unsubscribe)
      const get = fs.readFile, rename = fs.rename
      let marker = '', current: PaperState | null = null, listed: PaperState | undefined
      let later: Promise<PaperState | null> | undefined, remote: PaperState | undefined
      let resume!: () => void
      const held = new Promise<void>(resolve => { resume = resolve })
      t.mock.method(fs, 'rename', async (from: string, to: string) => {
        if (to !== p.segmentsPath(id)) return rename(from, to)
        marker = await get(p.statePath(id), 'utf8')
        current = await getState(id)
        listed = (await listPapers()).find(row => row.id === id)
        remote = await secondWindow(id)
        const delayed = t.mock.method(fs, 'readFile', async (...args: Parameters<typeof get>) => {
          if (args[0] !== p.statePath(id)) return get(...args)
          delayed.mock.restore()
          await held
          return marker
        })
        later = getState(id)
        throw Object.assign(new Error('模拟磁盘已满'), { code: 'ENOSPC' })
      })
      try {
        const op = action === 'review' ? reviewPaper(id, stamp, [{ id: 0, text: edited }], false) : paperAction(id, action, stamp)
        await assert.rejects(op, action === 'review' ? /校对未保存/ : action === 'restore' ? /恢复写入失败/ : /模拟磁盘已满/)
      } finally { resume() }
      assert.ok(Date.parse(JSON.parse(marker).updatedAt) > Date.parse(stamp))
      const done = (await getState(id))!
      assert.deepEqual(done, saved)
      assert.deepEqual(await later, done)
      for (const transient of [current, listed, remote] as (PaperState | undefined | null)[]) {
        assert.equal(transient?.error?.code, 'ACTIVE_ELSEWHERE')
        assert.equal(transient?.updatedAt, stamp)
        assert.deepEqual(acceptPaper(transient!, done), saved)
      }
      assert.ok(events.every(event => event.stage === 'degraded' && event.updatedAt === stamp))
      assert.equal((await getSegments(id))[0].zhPayload, original)
      assert.equal(activeJobCount(), 0)
    })
  }


  await t.test('另一实例打开的是恢复中的临时文件，回滚后也不能按原版本导出', { timeout: 15000 }, async t => {
    const id = '2608.21906'
    const state = { ...await seed(id), stage: 'done', pdfPath: 'paper.pdf' }
    const old = '%PDF-1.4\nOld PDF\n%%EOF\n'
    const replacement = old.replace('Old', 'New')
    await fs.writeFile(p.statePath(id), JSON.stringify(state))
    await fs.writeFile(p.backupPath(id), JSON.stringify({ ...state, previousAvailable: false }))
    await fs.writeFile(p.pdfPath(id), old)
    await fs.writeFile(p.backupPdfPath(id), replacement)

    // A real second process prevents the in-memory queue from catching
    // this race. It begins at t0, opens tentative bytes, then finishes at t0.
    const child = String.raw`
      const p = require('./src/lib/paths'), fs = require('node:fs/promises')
      const { once } = require('node:events')
      const id = process.argv[1], url = 'http://localhost/api/papers/' + id + '/'
      if (p.CACHE_ROOT !== process.env.ARXIV_CACHE_ROOT) throw Error('Wrong test workspace')
      const read = fs.readFile, open = fs.open
      let arrived = 0, opened = 0
      const swapped = once(process, 'message')
      const restored = swapped.then(() => once(process, 'message'))
      async function delayed(operation) {
        if (++arrived === 3) process.send('ready')
        await swapped
        const value = await operation()
        if (++opened === 3) process.send('holding')
        await restored
        return value
      }
      fs.readFile = (...args) => args[0] === p.segmentsPath(id) ? delayed(() => read(...args)) : read(...args)
      // On Windows the reader opens a private hard link. Delay the link
      // as well, so that the name resolves during the swap on all platforms.
      const link = fs.link
      fs.link = async (...args) => {
        if (args[0] === p.pdfPath(id)) {
          if (++arrived === 3) process.send('ready')
          await swapped
        }
        return link(...args)
      }
      fs.open = async (...args) => {
        if (args[0] === p.pdfPath(id)) return delayed(() => open(...args))
        const handle = await open(...args)
        if (String(args[0]).startsWith(p.pdfPath(id) + '.') && String(args[0]).endsWith('.view')) {
          if (++opened === 3) process.send('holding')
          await restored
        }
        return handle
      }
      async function get(route) {
        const api = require('./src/app/api/papers/[id]/' + route + '/route')
        const param = route === 'pdf' ? '?v=' : '?updatedAt='
        const req = new Request(url + route + param + encodeURIComponent(process.argv[2]))
        const result = await api.GET(req, { params: Promise.resolve({ id }) })
        await result.arrayBuffer()
        return result.status
      }
      Promise.all(['segments', 'text', 'pdf'].map(get)).then(
        codes => { process.send(codes); process.disconnect() },
        error => { console.error(error); process.exit(1) })
    `
    const view = spawn(process.execPath, ['--require', 'tsx/cjs', '-e', child, id, stamp], {
      windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], timeout: 12000,
    })
    t.after(() => { if (view.exitCode === null && !view.killed) view.kill() })
    async function receive() {
      const remove = new AbortController()
      try {
        return await Promise.race([
          once(view, 'message', { signal: remove.signal }).then(([info]) => info),
          once(view, 'exit', { signal: remove.signal }).then(() => { throw new Error('第二个窗口提前退出') }),
        ])
      } finally { remove.abort() }
    }
    assert.equal(await receive(), 'ready')
    const rename = fs.rename
    let pinned = false
    t.mock.method(fs, 'rename', async (from: string, to: string) => {
      if (to === p.statePath(id) && from.endsWith('.tmp') && JSON.parse(await fs.readFile(from, 'utf8')).stage === 'done') {
        assert.equal(await fs.readFile(p.pdfPath(id), 'utf8'), replacement)
        assert.equal(JSON.parse(await fs.readFile(p.segmentsPath(id), 'utf8'))[0].zhPayload, edited)
        const pending = receive()
        view.send('read')
        pinned = await pending === 'holding'
        throw Object.assign(new Error('模拟状态提交失败'), { code: 'ENOSPC' })
      }
      return rename(from, to)
    })
    await assert.rejects(paperAction(id, 'restore', stamp), /恢复写入失败/)
    assert.ok(pinned)
    assert.deepEqual(await getState(id), state)
    assert.equal(await fs.readFile(p.pdfPath(id), 'utf8'), old)
    assert.equal((await getSegments(id))[0].zhPayload, original)
    const pending = receive()
    view.send('finish')
    assert.deepEqual(await pending, [409, 409, 409])
  })

  await t.test('收到排队通知时校对已落盘，保存成功和失败均不重发翻译', async () => {
    const id = '2608.21908'
    await seed(id)
    let atQueue: Promise<string> | undefined
    const stop = subscribe(id, state => {
      if (state.stage === 'queued') atQueue = fs.readFile(p.segmentsPath(id), 'utf8')
    })
    try {
      await reviewPaper(id, stamp, [{ id: 0, text: edited }], false)
      assert.ok(atQueue)
      assert.equal(JSON.parse(await atQueue)[0].zhPayload, edited)
      for (let i = 0; i < 500 && activeJobCount(); i++) await delay(10)
      assert.equal(activeJobCount(), 0)
      assert.equal((await getSegments(id))[0].zhPayload, edited)
      assert.ok(!('publishingFrom' in JSON.parse(await fs.readFile(p.statePath(id), 'utf8'))))
      assert.equal(requests.mock.callCount(), 0)
    } finally { stop() }
  })
})
