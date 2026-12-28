import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { copyFileAtomic, openPublishedFile } from '../src/lib/fsx'

test('正在下载的 PDF 使用旧字节，新版可以同时写入，不残留临时链接', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'arxiv-pdf-publish-'))
  t.after(() => fs.rm(dir, { force: true, recursive: true, maxRetries: 3 }))
  const paper = path.join(dir, 'paper.pdf')
  const next = path.join(dir, 'next.pdf')
  const before = Buffer.alloc(1024 * 64, 65)
  const after = Buffer.alloc(before.length, 66)
  await fs.writeFile(paper, before)
  await fs.writeFile(next, after)
  const handles = await Promise.all(Array.from({ length: 6 }, () => openPublishedFile(paper)))
  try {
    await copyFileAtomic(next, paper)
    assert.deepEqual(await fs.readFile(paper), after)
    for (const handle of handles) assert.deepEqual(await handle.readFile(), before)
  } finally {
    await Promise.all(handles.map(handle => handle.close()))
  }
  assert.deepEqual((await fs.readdir(dir)).sort(), ['next.pdf', 'paper.pdf'])
  // A read-only library or a disk without hard links still supports reading.
  t.mock.method(fs, 'link', async () => { throw Object.assign(new Error('不可用'), { code: 'EPERM' }) })
  const handle = await openPublishedFile(paper)
  try { assert.deepEqual(await handle.readFile(), after) }
  finally { await handle.close() }
  await assert.rejects(openPublishedFile(path.join(dir, 'missing.pdf')), { code: 'ENOENT' })
})
