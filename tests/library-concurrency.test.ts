import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { execFileSync } from 'node:child_process'

// A desktop server and a command-line instance can point to the same library.
// The child has its own process globals, mock key, and blocked network.
test('共享论文库的两个进程不会重复翻译，异常退出后可继续', { timeout: 30000 }, async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-shared-'))
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'no-tex')
  process.env.DEEPSEEK_API_KEY = 'offline-double-instance'
  process.env.DEEPSEEK_MODEL = 'deepseek-flash'
  const p = await import('../src/lib/paths')
  assert.equal(p.CACHE_ROOT, dir)
  const { enqueue, paperAction, getState, activeJobCount } = await import('../src/lib/pipeline')
  const { acquireWriter } = await import('../src/lib/library-writer')
  const a = '2501.45432', b = '2501.45433'
  const tex = '\\documentclass{article}\n\\begin{document}\nWe compare two methods in this experiment.\n\\end{document}'
  let resume!: () => void, started!: () => void
  const hold = new Promise<void>(r => { resume = r })
  const active = new Promise<void>(r => { started = r })
  const mock = t.mock.method(globalThis, 'fetch', async () => {
    started()
    await hold
    return Response.json({ choices: [{ message: { content: '我们在实验中比较两种方法。' }, finish_reason: 'stop' }] })
  })
  async function drained() {
    for (let i = 0; i < 500 && activeJobCount(); i++) await wait(5)
    assert.equal(activeJobCount(), 0)
  }
  t.after(async () => {
    resume()
    await drained()
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-shared-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  for (const id of [a, b]) {
    await fs.mkdir(p.srcDir(id), { recursive: true })
    await fs.writeFile(path.join(p.srcDir(id), 'main.tex'), tex)
  }
  function child(id: string, mode: 'resume' | 'crash' | 'enqueue') {
    const script = [
      "const fs = require('node:fs')",
      "const p = require('./src/lib/paths')",
      "if (p.CACHE_ROOT !== process.env.ARXIV_CACHE_ROOT) throw Error('Wrong isolated cache')",
      "require('undici').fetch = async () => {throw Error('Offline test')}",
      "const { enqueue, getState, paperAction, activeJobCount } = require('./src/lib/pipeline')",
      "const [id, mode] = process.argv.slice(1)",
      "let calls = 0",
      "globalThis.fetch = async () => {",
      "  calls++",
      "  if (mode === 'crash') {fs.writeSync(1, JSON.stringify({crashed:true})); process.exit(0)}",
      "  return Response.json({choices:[{message:{content:'第二进程的译文。'},finish_reason:'stop'}]})",
      "}",
      "async function run() {",
      "  const current = await getState(id)",
      "  let error",
      "  try { if (mode === 'resume') await paperAction(id,'resume',current.updatedAt); else await enqueue(id) }",
      "  catch (e) { error = e.message }",
      "  while (activeJobCount()) await new Promise(r => setTimeout(r,10))",
      "  fs.writeSync(1,JSON.stringify({calls,error,code:current?.error?.code,stage:(await getState(id))?.stage}))",
      "}",
      "run().catch(e => { console.error(e);process.exitCode=1 })",
    ].join('\n')
    return JSON.parse(execFileSync(process.execPath, ['--require', 'tsx/cjs', '-e', script, id, mode],
      { windowsHide: true, timeout: 10000, encoding: 'utf8' }))
  }
  await enqueue(a)
  await active
  const saved = await fs.readFile(p.statePath(a), 'utf8')
  const conflict = child(a, 'resume')
  assert.equal(conflict.calls, 0)
  assert.equal(conflict.code, 'ACTIVE_ELSEWHERE')
  assert.match(conflict.error, /其他|另一个/)
  assert.equal(await fs.readFile(p.statePath(a), 'utf8'), saved)
  assert.equal(child(b, 'crash').crashed, true)
  assert.equal((await getState(b))?.stage, 'paused')
  // Competing restarts can all observe the abandoned writer. No contender
  // may remove another's newly acquired lock.
  const claims = await Promise.allSettled(Array.from({ length: 8 }, () => acquireWriter(b)))
  const acquired = claims.filter(r => r.status === 'fulfilled')
  try {
    assert.equal(acquired.length, 1)
    await assert.rejects(acquireWriter(b), /另一个/)
  } finally {
    for (const claim of acquired) await claim.value()
  }
  resume()
  await drained()
  const result = child(a, 'enqueue')
  assert.equal(result.calls, 0)
  assert.equal(result.stage, 'degraded')
  assert.equal(result.error, undefined)
  await paperAction(b, 'resume', (await getState(b))!.updatedAt)
  await drained()
  assert.equal((await getState(b))?.stage, 'degraded')
  assert.equal(mock.mock.callCount(), 2)
})
