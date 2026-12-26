import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import undici from 'undici'
import type { PaperState } from '../src/lib/types'

test('两种正式排版模式只在最终对应同一份 PDF 时阻止重复翻译', { timeout: 15000 }, async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-pdf-dedup-'))
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.DEEPSEEK_API_KEY = 'offline-dedup-test'
  t.after(async () => {
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-pdf-dedup-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const sent: string[] = []
  const network = t.mock.method(undici, 'fetch', async () => { throw new Error('禁止联网') })
  let successful = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions')
    sent.push(JSON.parse(String(init.body)).messages[1].content.split('待译片段：\n')[1])
    if (successful > 0) {
      successful--
      return Response.json({ choices: [{ message: { content: '我们比较实验结果。' }, finish_reason: 'stop' }] })
    }
    return Response.json({ error: { code: 402 } }, { status: 402 })
  })
  const p = await import('../src/lib/paths')
  const { activeJobCount, paperAction, getSegments, getState, enqueue } = await import('../src/lib/pipeline')
  const { prepareSegments } = await import('../src/lib/latex/segments')
  assert.equal(p.CACHE_ROOT, dir)
  const settings = { provider: 'deepseek' as const, model: 'deepseek-flash', concurrency: 1 }
  const stamp = '2026-01-01T00:00:00.000Z'
  const paragraphs = ['We compare the results.', 'We measure the speed of the algorithm.']
  await fs.mkdir(path.join(dir, '_settings'))
  await fs.writeFile(path.join(dir, '_settings', 'translation.json'), JSON.stringify(settings))
  // Seed interrupted tasks before any request. Both the TeX and complete
  // metadata are local, so even arXiv itself is never contacted.
  async function seed(id: string, pdf = true, own = false) {
    const edition = id.replace(/^preview-/, '')
    const preview = id !== edition
    const arxiv = edition.replace(/^pdf-/, '')
    const [base, version] = arxiv.split('v')
    const source = (pdf ? '% arxiv-reader-pdf-v1\n' : '') +
      ['\\documentclass{article}', '\\begin{document}', ...paragraphs, '\\end{document}'].join('\n\n')
    const state: PaperState = {
      id, stage: 'paused', meta: { id: base, version, title: 'Measurements', abstract: 'Experiments.' },
      preview, preservePages: edition.startsWith('pdf-'), segmentTotal: own ? 2 : 0, segmentDone: 0,
      pdfSource: pdf && (preview || own) ? { pages: 1, textPages: 1 } : undefined,
      translation: settings, warnings: [], compileRounds: 0, createdAt: stamp, updatedAt: stamp,
    }
    const src = p.srcDir(id)
    await fs.mkdir(src, { recursive: true })
    await fs.writeFile(path.join(src, 'main.tex'), source)
    if (pdf) {
      await fs.writeFile(path.join(src, 'original.pdf'), '%PDF-1.4\nfirst\n%%EOF')
      await fs.writeFile(path.join(src, 'pdf-source.json'), JSON.stringify({ pages: 1, textPages: 1 }))
    }
    await fs.writeFile(p.statePath(id), JSON.stringify(state))
    const rows = prepareSegments(new Map([['main.tex', source]]), [], state.meta, 'main.tex').get('main.tex')!
    if (own) Object.assign(rows[0], { status: 'done', zhPayload: '本任务的既有译文。', attempts: 1 })
    await fs.writeFile(p.segmentsPath(id), JSON.stringify(own ? rows : []))
  }
  async function wait() {
    for (let i = 0; i < 500 && activeJobCount(); i++) await delay(5)
    assert.equal(activeJobCount(), 0)
  }
  for (const [id, preserveFirst] of [['2602.55111v1', true], ['2602.55112v1', false]] as const) {
    const pdf = 'pdf-' + id
    const [first, second] = preserveFirst ? [pdf, id] : [id, pdf]
    await seed(first)
    await seed(second)
    sent.length = 0
    successful = 1
    await Promise.all([paperAction(first, 'resume'), paperAction(second, 'resume')])
    await wait()
    assert.deepEqual(sent, paragraphs)
    assert.equal((await getState(first))?.error?.code, 'DEEPSEEK_402')
    const other = await getState(second)
    assert.equal(other?.error?.code, 'PDF_ALREADY_TRANSLATED')
    assert.match(other!.error!.message, /部分译文/)
    assert.equal(other?.usage, undefined)
    assert.deepEqual(await getSegments(second), [])
    assert.equal((await enqueue(id, false, !preserveFirst)).id, first)
    const original = await fs.readFile(p.segmentsPath(first))
    await fs.rm(p.segmentsPath(first))
    assert.equal((await enqueue(id, false, !preserveFirst)).id, second)
    await fs.writeFile(p.segmentsPath(first), original)
    assert.equal(activeJobCount(), 0)

    // Neither resuming one's own paid progress nor an explicit retranslation
    // of a previously translated task may be redirected to the other mode.
    await seed(second, true, true)
    sent.length = 0
    await paperAction(second, 'resume')
    await wait()
    assert.deepEqual(sent, [paragraphs[1]])
    assert.equal((await getSegments(second))[0].zhPayload, '本任务的既有译文。')
    await paperAction(second, 'reset')
    await wait()
    assert.deepEqual(sent, [paragraphs[1], paragraphs[0]])
  }
  for (const [base, autoTrial] of [['2602.55114v2', true], ['2602.55115v2', false]] as const) {
    const preview = 'preview-' + (autoTrial ? '' : 'pdf-') + base
    const existing = (autoTrial ? 'pdf-' : '') + base
    await seed(preview)
    await seed(existing, true, true)
    assert.equal((await enqueue(base, true, !autoTrial)).id, preview)
    assert.equal((await enqueue(base, false, !autoTrial)).id, existing)
    assert.equal(activeJobCount(), 0)
  }
  const id = '2602.55113v1'
  await seed(id)
  successful = 1
  await paperAction(id, 'resume')
  await wait()
  assert.equal((await enqueue(id, false, true)).id, id)

  // Equal page counts are not proof of equal contents. An unrelated version,
  // a missing source, or a malformed sibling record must not block a request.
  for (const mode of ['other-version', 'different-pdf', 'missing', 'broken', 'tex']) {
    const next = mode === 'other-version' ? 'pdf-2602.55113v2' : 'pdf-' + id
    await seed(next)
    const file = path.join(p.srcDir(id), 'original.pdf')
    if (mode === 'different-pdf') await fs.writeFile(file, '%PDF-1.4\nother\n%%EOF')
    if (mode === 'missing') await fs.rm(file)
    if (mode === 'broken') await fs.writeFile(p.statePath(id), '{')
    if (mode === 'tex') {
      await seed(id, false)
      await seed(next, true, true)
    }
    sent.length = 0
    await paperAction(mode === 'tex' ? id : next, 'resume')
    await wait()
    assert.deepEqual(sent, [paragraphs[0]], mode)
  }
  assert.equal(network.mock.callCount(), 0)
})
