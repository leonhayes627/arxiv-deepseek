import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import undici from 'undici'

test('同一论文两个进程的自动与原页模式不会并发翻译同一 PDF', { timeout: 45000 }, async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-pdf-modes-'))
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.DEEPSEEK_API_KEY = 'offline-pdf-writer'
  process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'no-tex')
  const p = await import('../src/lib/paths')
  assert.equal(p.CACHE_ROOT, dir)
  const { paperAction, activeJobCount, getState } = await import('../src/lib/pipeline')
  const stamp = '2026-03-01T06:00:00Z'
  const first = '%PDF-1.4\nfirst\n%%EOF'
  const second = '%PDF-1.4\nother\n%%EOF'
  const digest = (s: string) => createHash('sha256').update(s).digest('hex')
  const network = t.mock.method(undici, 'fetch', async () => { throw new Error('Offline test') })
  let blocked: (() => void) | undefined, running: (() => void) | undefined
  const calls = t.mock.method(globalThis, 'fetch', async () => {
    if (running) {
      const start = running
      running = undefined
      await new Promise<void>(resolve => { blocked = resolve; start() })
    }
    return new Response(null, { status: 402 })
  })
  async function drained() {
    for (let i = 0; i < 500 && activeJobCount(); i++) await wait(10)
    assert.equal(activeJobCount(), 0)
  }
  t.after(async () => {
    blocked?.()
    await drained()
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-pdf-modes-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  async function seed(id: string, pdf: string | null, pdfSha256?: string) {
    const source = p.srcDir(id)
    await fs.mkdir(source, { recursive: true })
    await fs.writeFile(path.join(source, 'main.tex'), ['% arxiv-reader-pdf-v1', '\\documentclass{article}',
      '\\begin{document}', 'Here is the only paragraph in the test.', '\\end{document}'].join('\n'))
    if (pdf) await fs.writeFile(path.join(source, 'original.pdf'), pdf)
    await fs.writeFile(path.join(source, 'pdf-source.json'), JSON.stringify({ pages: 1, textPages: 1, pdfSha256 }))
    const state = { id, stage: 'paused', preservePages: id.startsWith('pdf-'), createdAt: stamp, updatedAt: stamp,
      meta: { id: id.replace(/^pdf-/, ''), title: 'Paper', abstract: 'Example.' }, warnings: [],
      segmentDone: 0, segmentTotal: 0, compileRounds: 0 }
    await fs.writeFile(p.statePath(id), JSON.stringify(state))
    await fs.writeFile(p.segmentsPath(id), '[]')
  }
  function child(id: string) {
    const script = [
      "const p = require('./src/lib/paths')",
      "if (p.CACHE_ROOT !== process.env.ARXIV_CACHE_ROOT) throw Error('Wrong isolated directory')",
      "require('undici').fetch = async () => {throw Error('Offline test')}",
      "const { paperAction, activeJobCount, getState } = require('./src/lib/pipeline')",
      "const id = process.argv[1]",
      "let calls = 0",
      "globalThis.fetch = async () => {calls++; return new Response(null,{status:402})}",
      "async function main(){",
      "  await paperAction(id,'resume')",
      "  while (activeJobCount()) await new Promise(r=>setTimeout(r,10))",
      "  const s = await getState(id)",
      "  console.log(JSON.stringify({calls,stage:s.stage,code:s.error?.code}))",
      "}",
      "main().catch(e=>{console.error(e.message);process.exitCode=1})",
    ].join('\n')
    return JSON.parse(execFileSync(process.execPath, ['--require', 'tsx/cjs', '-e', script, id],
      { encoding: 'utf8', timeout: 16000, windowsHide: true }))
  }
  await t.test('先开始的任务结束后锁释放，另一个模式可明确继续；不同原稿可独立处理', async () => {
    for (const [id, autoFirst, same] of [['2602.30101', true, true], ['2602.30102', false, true],
      ['2602.30103', false, false]] as const) {
      const [a, b] = autoFirst ? [id, 'pdf-' + id] : ['pdf-' + id, id]
      await seed(a, first, digest(first))
      await seed(b, same ? first : second)
      const ready = new Promise<void>(resolve => { running = resolve })
      await paperAction(a, 'resume')
      let reply
      try {
        await ready
        reply = child(b)
      } finally {
        blocked?.()
        await drained()
      }
      assert.equal((await getState(a))?.error?.code, 'DEEPSEEK_402')
      if (same) {
        assert.equal(reply.calls, 0)
        assert.equal(reply.stage, 'paused')
        assert.match((await getState(b))!.error!.message, /原始 PDF|同一.*PDF/)
        assert.equal(await fs.readFile(p.segmentsPath(b), 'utf8'), '[]')
        assert.equal(child(b).calls, 1)
      } else assert.equal(reply.calls, 1)
    }
  })
  await t.test('自动模式检测到原页缺失、截断或与提取来源不符时，在请求前停止', async () => {
    const before = calls.mock.callCount()
    for (const [id, pdf, expected] of [['2602.30104', null], ['2602.30105', first.slice(0, -5)],
      ['2602.30106', second, digest(first)]] as const) {
      await seed(id, pdf, expected)
      await paperAction(id, 'resume')
      await drained()
      assert.equal(calls.mock.callCount(), before)
      assert.equal((await getState(id))?.stage, 'failed')
      assert.match((await getState(id))!.error!.message, /原页|原始 PDF/)
      assert.equal(await fs.readFile(p.segmentsPath(id), 'utf8'), '[]')
    }
    assert.equal(network.mock.callCount(), 0)
  })
})
