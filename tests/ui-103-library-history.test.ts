import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import React, { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import PaperHistory from '../src/components/PaperHistory'
import { parseRecordId } from '../src/lib/paper-id'
import type { PaperState } from '../src/lib/types'

const stamp = '2026-01-02T03:04:05.000Z'
function fixture(id: string): PaperState {
  const p = parseRecordId(id)!
  return { id, preview: p.preview, preservePages: p.preservePages, meta: { id: p.id, version: p.version },
    stage: 'done', segmentDone: 4, segmentTotal: 4, compileRounds: 1, pdfPath: 'paper.pdf',
    createdAt: stamp, updatedAt: stamp, warnings: [] }
}

test('论文库读取失败、缺失记录与初次空库分开提示，不改动已有缓存', async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-history-check-'))
  process.env.ARXIV_CACHE_ROOT = dir
  delete process.env.DEEPSEEK_API_KEY
  t.after(async () => {
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-history-check-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const paths = await import('../src/lib/paths')
  assert.equal(paths.CACHE_ROOT, dir)
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline') })
  const { GET } = await import('../src/app/api/papers/route')
  const { listPapers } = await import('../src/lib/pipeline')
  const read = () => GET(new Request('http://localhost/api/papers'))
  const originals = new Map<string, string>()
  async function write(file: string, text: string) {
    assert.equal(path.resolve(file).startsWith(dir + path.sep), true)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, text)
    originals.set(file, text)
  }
  await t.test('空工作目录、仅源码、编译副本与临时写入文件不计为损坏', async () => {
    await fs.mkdir(paths.paperDir('2506.00001'))
    await write(path.join(paths.srcDir('2506.00002'), 'main.tex'), 'source only')
    await write(path.join(paths.buildDir('2506.00003'), 'paper.pdf'), 'temporary')
    await write(paths.statePath('2506.00004') + '.tmp', 'temporary')
    await write(path.join(dir, 'not-a-paper', 'state.json'), 'temporary')
    assert.deepEqual(await (await read()).json(), { papers: [] })
  })
  const samePaper = ['hep-th/9901001v2', 'pdf-hep-th/9901001v2', 'preview-hep-th/9901001v2', 'preview-pdf-hep-th/9901001v2']
  await t.test('保留旧式编号的两个布局及两份试排，单项损坏、版本错配及孤立备份逐条计数', async () => {
    for (const id of samePaper) await write(paths.statePath(id), JSON.stringify(fixture(id)))
    await write(paths.statePath('2506.00005'), '{"private-marker":')
    await write(paths.statePath('2506.00006'), JSON.stringify(fixture('2506.00006v2')))
    await write(paths.statePath('2506.00007'), 'null')
    await write(paths.segmentsPath('2506.00008'), '[]')
    await write(paths.backupPdfPath('2506.00009'), 'private-marker')
    await write(path.join(paths.paperDir('2506.00010'), 'reset-' + 'a'.repeat(32) + '-segments.json'), '[]')
    await write(paths.pdfPath('2506.00011'), 'private-marker')
    const result = await read()
    assert.equal(result.status, 200)
    assert.equal(result.headers.get('cache-control'), 'no-store')
    const body = await result.json()
    assert.equal(body.unreadable, 7)
    assert.deepEqual(body.papers.map((p: PaperState) => p.id).sort(), [...samePaper].sort())
    assert.deepEqual(body.papers, await listPapers())
    assert.doesNotMatch(JSON.stringify(body), /private-marker|arxiv-history-check-/)
  })
  await t.test('单条 I/O 故障仍显示其他项，恢复后重读，不公开错误内容', async sub => {
    const readFile = fs.readFile
    const failure = sub.mock.method(fs, 'readFile', async (file: string, ...args: unknown[]) => {
      if (file === paths.statePath(samePaper[0])) throw Object.assign(new Error('private-marker'), { code: 'EIO' })
      return Reflect.apply(readFile, fs, [file, ...args])
    })
    const body = await (await read()).json()
    assert.equal(body.unreadable, 8)
    assert.equal(body.papers.length, 3)
    assert.doesNotMatch(JSON.stringify(body), /private-marker/)
    failure.mock.restore()
    assert.equal((await listPapers()).length, 4)
  })
  await t.test('目录权限、磁盘故障与根目录不存在分别处理，避免误清空翻译列表', async sub => {
    let code = 'ENOENT'
    sub.mock.method(fs, 'readdir', async () => { throw Object.assign(new Error('private-marker'), { code }) })
    assert.deepEqual(await (await read()).json(), { papers: [], missing: true })
    for (code of ['EIO', 'EACCES', 'ENOTDIR']) {
      const response = await read()
      assert.equal(response.status, 503)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      const body = await response.json()
      assert.match(body.error, /论文库/)
      assert.ok(!Object.hasOwn(body, 'papers'))
      assert.doesNotMatch(JSON.stringify(body), /private-marker|arxiv-history-check-/)
    }
  })
  for (const [file, content] of originals) assert.equal(await fs.readFile(file, 'utf8'), content)
  assert.equal(network.mock.callCount(), 0)
})

test('历史故障时不展示初次空库提示，旧记录不可点击，部分损坏仍允许打开可读项', t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { configurable: true, value: React })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'React', descriptor)
    else Reflect.deleteProperty(globalThis, 'React')
  })
  const initial = [fixture('2506.10001')]
  const render = (props: React.ComponentProps<typeof PaperHistory>) => renderToStaticMarkup(createElement(PaperHistory, props))
  assert.match(render({ initial: [] }), /暂无翻译记录/)
  for (const html of [render({ initial: [], initialUnavailable: true }), render({ initial: [], initialUnreadable: 2 })]) {
    assert.doesNotMatch(html, /暂无翻译记录/)
    assert.match(html, /重新加载/)
  }
  const stale = render({ initial, initialUnavailable: true })
  assert.match(stale, /上次记录/)
  assert.doesNotMatch(stale, /href=|quick-download/)
  const partial = render({ initial, initialUnreadable: 1 })
  assert.match(partial, /1 条本地记录无法读取/)
  assert.match(partial, /href="\/paper\/2506.10001"/)
  assert.match(partial, /quick-download/)
})
