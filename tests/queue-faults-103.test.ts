import test from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { prepareSegments } from '../src/lib/latex/segments'
import { documentOrder } from '../src/lib/latex/document'

const chapter = 'We study the performance of model 7.'
const paper = (lines: string[]) => ['\\documentclass{article}', '\\begin{document}', ...lines,
  '\\end{document}'].join('\n')
const stamp = '2026-08-14T08:00:00.000Z'

test('异常用量与排队期间的缺章都不能让译本丢失或多发请求', async t => {
  const temp = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(temp, 'arxiv-job-check-'))
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.DEEPSEEK_API_KEY = 'offline-injected-queue-check'
  process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'no-compiler')
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  const requests: number[] = []
  let unlock: (() => void) | undefined
  const waitForHead = new Promise<void>(resolve => { unlock = resolve })
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(input), 'https://api.deepseek.com/chat/completions')
    const text = JSON.parse(init!.body as string).messages[1].content as string
    const n = Number(text.match(/model (\d+)\.\s*$/)?.[1])
    assert.ok(n)
    requests.push(n)
    if (n === 4) await waitForHead
    const usage = { prompt_tokens: n < 3 ? Number.MAX_SAFE_INTEGER : 17, completion_tokens: 8 }
    return Response.json({ id: 'sim-' + n, usage,
      choices: [{ message: { role: 'assistant', content: '我们研究模型 ' + n + ' 的表现。' }, finish_reason: 'stop' }] })
  })
  const p = await import('../src/lib/paths')
  const { enqueue, paperAction, activeJobCount, getState, getSegments } = await import('../src/lib/pipeline')
  assert.equal(p.CACHE_ROOT, dir)
  async function prepare(id: string, main: string) {
    await fs.mkdir(p.srcDir(id), { recursive: true })
    await fs.writeFile(path.join(p.srcDir(id), 'main.tex'), main)
  }
  async function drained() {
    for (let i = 0; i < 800 && activeJobCount(); i++) await delay(10)
    assert.equal(activeJobCount(), 0)
  }
  await t.test('超出安全范围的累计 token 数不会损坏任务记录或重发有效译文', async () => {
    const id = '2608.18001'
    await prepare(id, paper([1, 2, 3].map(n => 'We study the performance of model ' + n + '.\n')))
    await enqueue(id)
    await drained()
    assert.deepEqual(requests.sort(), [1, 2, 3])
    const state = (await getState(id))!
    assert.equal(state.stage, 'degraded')
    assert.deepEqual(state.usage, { requests: 3, promptTokens: 17, completionTokens: 8 })
    assert.equal(state.warnings.filter(message => message.includes('用量')).length, 1)
    assert.ok((await getSegments(id)).every(row => row.status === 'done'))
    await assert.rejects(paperAction(id, 'resume'), /没有待补译/)
    assert.equal(requests.length, 3)
  })

  await t.test('重译在队列中等候时丢失章节，旧译稿仍能找回且不发送剩余正文', async () => {
    requests.length = 0
    const head = '2608.18002', id = '2608.18003'
    await prepare(head, paper(['We study the performance of model 4.']))
    const main = paper(['We study the performance of model 6.', '', '\\input{method}'])
    await prepare(id, main)
    const file = path.join(p.srcDir(id), 'method.tex')
    await fs.writeFile(file, chapter)
    const sources = new Map([['main.tex', main], ['method.tex', chapter]])
    const items = [...prepareSegments(sources, [], { id }, 'main.tex').values()].flat()
    const rows = documentOrder('main.tex', sources, items)
    assert.equal(rows.length, 2)
    rows.forEach((r, i) => {
      const text = '我们研究模型 ' + (6 + i) + ' 的表现。'
      Object.assign(r, { reviewed: true, status: 'done', zhPayload: text, zhLatex: text, zhText: text })
    })
    const state = { id, meta: { id }, stage: 'degraded', warnings: [], segmentDone: 2, segmentTotal: 2,
      updatedAt: stamp, createdAt: stamp, compileRounds: 0 }
    await fs.writeFile(p.statePath(id), JSON.stringify(state))
    await fs.writeFile(p.segmentsPath(id), JSON.stringify(rows))
    try {
      await enqueue(head)
      for (let i = 0; i < 300 && !requests.length; i++) await delay(5)
      assert.deepEqual(requests, [4])
      await paperAction(id, 'reset', stamp)
      await fs.rename(file, file + '.old')
    } finally { unlock!() }
    await drained()
    assert.deepEqual(requests, [4])
    const failed = (await getState(id))!
    assert.equal(failed.stage, 'failed')
    assert.match(failed.error!.message, /章节源码/)
    assert.equal(failed.previousAvailable, true)
    await paperAction(id, 'restore', failed.updatedAt)
    assert.deepEqual((await getSegments(id)).map(r => r.zhText), rows.map(r => r.zhText))
  })
})
