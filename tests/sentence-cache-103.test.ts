import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import undici from 'undici'
import { setTimeout as wait } from 'node:timers/promises'
import { openSentenceProgress } from '../src/lib/sentence-progress'
import type { Segment } from '../src/lib/types'

async function local(t: TestContext) {
  const base = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(base, 'arxiv-sentence-'))
  t.after(async () => {
    if (path.dirname(dir) === base && path.basename(dir).startsWith('arxiv-sentence-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  return dir
}

function row(id: number): Segment {
  return { id, file: 'article.tex', line: id, start: 20, end: 120, kind: 'para', payload: 'The main measurements.',
    tokens: [], status: 'pending', attempts: 0 }
}

test('分句断点并发保存，仅复用同一论文、版本、模型、源段及指令，磁盘不包含完整提示', async t => {
  const dir = await local(t)
  const fresh = (id = '2501.10683', epoch = 'v1', model = 'deepseek-flash') =>
    openSentenceProgress(dir, id, epoch, model)
  const first = await fresh()
  const scope = 'offline-only: full private context'
  const ids = Array.from({ length: 8 }, (_, i) => i + 1)
  const sample = (i: number) => ['第一项' + i, null, '末尾']
  await Promise.all(ids.map(i => first.save(row(i), scope, sample(i))))
  const second = await fresh()
  await Promise.all(ids.filter(i => i % 2 === 0).map(i => second.clear(row(i))))
  const current = await fresh()
  for (const id of ids) {
    const seg = row(id)
    assert.equal(current.has(seg), id % 2 === 1)
    assert.deepEqual(current.get(seg, scope), id % 2 ? sample(id) : undefined)
    assert.equal(current.get(seg, scope + ' changed'), undefined)
    assert.equal(current.get({ ...seg, start: 30 }, scope), undefined)
    assert.equal(current.get({ ...seg, payload: seg.payload + '!' }, scope), undefined)
    assert.equal(current.get({ ...seg, file: 'changed.tex' }, scope), undefined)
  }
  assert.equal((await fresh('2501.10869')).has(row(1)), false)
  assert.equal((await fresh(undefined, 'v2')).has(row(1)), false)
  assert.equal((await fresh(undefined, undefined, 'deepseek-pro')).has(row(1)), false)
  const files = await fs.readdir(dir)
  assert.equal(files.length, 1)
  const file = path.join(dir, files[0])
  const saved = await fs.readFile(file, 'utf8')
  assert.ok(!saved.includes(scope) && !saved.includes(row(1).payload))
  await assert.rejects(current.save(row(1), scope, ['整段', '已齐']), /断点无效/)
  await assert.rejects(current.save(row(1), scope, [null, null]), /断点无效/)
  await fs.writeFile(file, saved.replace('第一项', '改动过的内容'))
  await assert.rejects(fresh(), /分句断点损坏/)
})

test('分句保存失败仍有原始断点，未写完的文件不冒充已存答案', async t => {
  const dir = await local(t)
  const fresh = () => openSentenceProgress(dir, '2501.10684', 'run', 'deepseek-flash')
  const cache = await fresh()
  const value = ['第一个合格的结果', null, null]
  await cache.save(row(1), 'test', value)
  const rename = fs.rename.bind(fs)
  const fault = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to.startsWith(dir)) throw Object.assign(new Error('模拟断电前写入失败'), { code: 'ENOSPC' })
    return rename(from, to)
  })
  await assert.rejects(cache.save(row(1), 'test', ['第一', null, '第三']), /写入失败/)
  fault.mock.restore()
  assert.deepEqual((await fresh()).get(row(1), 'test'), value)
  assert.equal((await fs.readdir(dir)).length, 1)
})

const original = [
  'Our first experiment compares 3 independent learning methods on 7 separate benchmarks with carefully selected training procedures and a shared evaluation protocol.',
  'The next experiment applies 4 complementary methods to 8 independent datasets and studies the transfer of the learned features across domains.',
  'The final experiment repeats 5 independent trials in each of 9 environments and records the results under the same evaluation procedure.',
]
const answer = [
  '在第一项实验中，我们采用精心选择的训练流程和统一的评估方案，在 7 个不同基准上比较了 3 种独立的学习方法。',
  '在下一项实验中，我们把 4 种互补方法应用于 8 个独立数据集，研究所学特征在不同领域之间的迁移。',
  '最后一项实验在 9 个环境中各重复开展 5 次独立试验，并按照相同的评估流程记录实验结果。',
]

test('整条流水线在补译时断网，重启后只提交一条缺句，先前译句不会作为成品发布', { timeout: 30000 }, async t => {
  const dir = await local(t)
  t.mock.method(undici, 'fetch', async () => { throw new Error('Offline test') })
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'no-tex')
  process.env.DEEPSEEK_API_KEY = 'offline-sentence-storage'
  process.env.DEEPSEEK_MODEL = 'deepseek-flash'
  const files = await import('../src/lib/paths')
  assert.equal(files.CACHE_ROOT, dir)
  const { enqueue, activeJobCount, paperAction, getState, getSegments } = await import('../src/lib/pipeline')
  const id = '2501.30573'
  await fs.mkdir(files.srcDir(id), { recursive: true })
  await fs.writeFile(path.join(files.srcDir(id), 'main.tex'),
    ['% arxiv-reader-pdf-v1', '\\documentclass{article}', '\\begin{document}', original.join(' '), '\\end{document}'].join('\n'))
  await fs.writeFile(path.join(files.srcDir(id), 'original.pdf'), '%PDF-1.4\none\n%%EOF')
  await fs.writeFile(path.join(files.srcDir(id), 'pdf-source.json'), JSON.stringify({ pages: 1, textPages: 1 }))
  let reset = false, badIndex = 1, repairFails = true
  const attempts: number[][] = []
  t.mock.method(globalThis, 'fetch', async (_: string, init: RequestInit) => {
    if (reset) return new Response(null, { status: 402 })
    const messages = JSON.parse(String(init.body)).messages
    const sent: string[] = JSON.parse(messages[1].content.split('按顺序翻译以下数组：').at(-1))
    const order = sent.map(s => original.findIndex(src => s.startsWith(src.split(' ').slice(0, 3).join(' '))))
    attempts.push(order)
    if (repairFails && order.length === 1) throw new Error('simulated connection loss')
    const values = sent.map((s, index) => {
      const i = order[index]
      if (i === badIndex && order.length === 3) return '格式损坏 ⟦998⟧'
      const numbers = original[i].match(/\d+/g)!
      const marks = s.match(/⟦\d+⟧|\d+/g)!
      return answer[i].replace(/\d+/g, n => marks[numbers.indexOf(n)])
    })
    return Response.json({ choices: [{ message: { content: JSON.stringify(values) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 16, completion_tokens: 9 } })
  })
  async function idle(record = id) {
    for (let i = 0; i < 1600 && activeJobCount(); i++) await wait(5)
    assert.equal(activeJobCount(), 0)
    return (await getState(record))!
  }
  await enqueue(id)
  const failed = await idle()
  assert.deepEqual(attempts, [[0, 1, 2], [1]], JSON.stringify(failed.error))
  assert.equal(failed.stage, 'failed')
  assert.equal(failed.segmentDone, 0)
  assert.equal(failed.usage?.requests, 1)
  const checkpoint = (await fs.readdir(files.paperDir(id))).find(name => /^sentences-.*\.json$/.test(name))!
  const saved = () => fs.readFile(path.join(files.paperDir(id), checkpoint), 'utf8')
  assert.ok((await saved()).includes('训练流程'))
  assert.ok(!(await saved()).includes('offline-sentence-storage'))
  assert.ok(!(await saved()).includes('格式损坏'))
  assert.ok(!JSON.stringify(failed).includes('训练流程'))
  assert.equal((await getSegments(id))[0].zhPayload, undefined)
  process.env.DEEPSEEK_MODEL = 'deepseek-v4-pro'
  await assert.rejects(paperAction(id, 'resume', failed.updatedAt), /当前模型与原任务不同/)
  assert.equal(attempts.length, 2)
  process.env.DEEPSEEK_MODEL = 'deepseek-flash'
  await t.test('在第一段完成前切换至原页对照，应指向已保存分句的同一 PDF', async () => {
    assert.deepEqual(failed.pdfSource && [failed.pdfSource.pages, failed.pdfSource.textPages], [1, 1])
    const other = await enqueue(id, false, true)
    assert.equal(other.id, id)
    assert.equal(activeJobCount(), 0)
    assert.equal(attempts.length, 2)
  })
  await t.test('主动重译若在首段失败，可恢复仅有分句断点的旧任务', async () => {
    reset = true
    await paperAction(id, 'reset', failed.updatedAt)
    const stopped = await idle()
    reset = false
    assert.equal(stopped.stage, 'failed')
    assert.equal(stopped.previousAvailable, true)
    await paperAction(id, 'restore', stopped.updatedAt)
    const restored = await idle()
    assert.equal(restored.stage, 'failed')
    assert.equal(restored.usage?.requests, 1)
    assert.equal(restored.segmentDone, 0)
    assert.equal((await getSegments(id))[0].zhPayload, undefined)
  })
  repairFails = false
  await paperAction(id, 'resume', (await idle()).updatedAt)
  const finished = await idle()
  assert.deepEqual(attempts, [[0, 1, 2], [1], [1]], JSON.stringify(finished.error))
  assert.equal(finished.usage?.requests, 2)
  const rows = await getSegments(id)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'done', rows[0].error)
  assert.match(rows[0].zhText!, /训练流程.*不同领域.*试验/)
  assert.deepEqual(JSON.parse(await saved()).rows, [])

  await t.test('新旧两次任务都只有分句时，可以撤销一次恢复，且不会循环创建备份', async () => {
    const other = '2501.30575'
    await fs.mkdir(files.srcDir(other), { recursive: true })
    for (const file of ['main.tex', 'pdf-source.json', 'original.pdf']) {
      await fs.copyFile(path.join(files.srcDir(id), file), path.join(files.srcDir(other), file))
    }
    attempts.length = 0
    repairFails = true
    await enqueue(other)
    const first = await idle(other)
    badIndex = 2
    await paperAction(other, 'reset', first.updatedAt)
    const second = await idle(other)
    assert.deepEqual(attempts, [[0, 1, 2], [1], [0, 1, 2], [2]])
    assert.equal(second.previousAvailable, true)
    await paperAction(other, 'restore', second.updatedAt)
    const prior = await idle(other)
    assert.equal(prior.previousAvailable, true)
    await paperAction(other, 'restore', prior.updatedAt)
    const recent = await idle(other)
    assert.ok(!recent.previousAvailable)
    repairFails = false
    await paperAction(other, 'resume', recent.updatedAt)
    const done = await idle(other)
    assert.deepEqual(attempts.slice(4), [[2]])
    assert.equal(done.usage?.requests, 2)
    assert.equal((await getSegments(other))[0].status, 'done')
  })
})
