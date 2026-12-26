import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { copyFileAtomic, listFiles, readJson, writeJson } from '../src/lib/fsx'

async function fixture(t: TestContext) {
  const tmp = path.resolve(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(tmp, 'arxiv-atomic-'))
  t.after(async () => {
    if (path.dirname(dir) === tmp && path.basename(dir).startsWith('arxiv-atomic-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 4 })
    }
  })
  return dir
}

function fileError(code: string) {
  return Object.assign(new Error(code), { code })
}

test('状态短暂被占用时保持旧文件可读，后续写入按提交顺序排队', async t => {
  const dir = await fixture(t)
  const file = path.join(dir, 'state.json')
  await writeJson(file, { step: 0 })
  const rename = fs.rename
  const attempts: string[] = []
  const fake = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    attempts.push(from)
    if (attempts.length <= 3) {
      assert.deepEqual(await readJson(file, null), { step: 0 })
      throw fileError(['EPERM', 'EBUSY', 'EACCES'][attempts.length - 1])
    }
    return rename(from, to)
  })
  await Promise.all([writeJson(file, { step: 1 }), writeJson(file, { step: 2 })])
  fake.mock.restore()
  assert.equal(attempts.length, 5)
  assert.equal(new Set(attempts.slice(0, 4)).size, 1)
  assert.notEqual(attempts[3], attempts[4])
  assert.deepEqual(await readJson(file, null), { step: 2 })
  assert.deepEqual(await fs.readdir(dir), ['state.json'])
})

test('PDF 持续被锁定时有界退出，旧文件保持完整，解锁后可以继续', async t => {
  const dir = await fixture(t)
  const file = path.join(dir, 'paper.pdf')
  const input = path.join(dir, 'output.pdf')
  await fs.writeFile(file, 'previous')
  await fs.writeFile(input, 'replacement')
  const locked = t.mock.method(fs, 'rename', async () => { throw fileError('EPERM') })
  await assert.rejects(copyFileAtomic(input, file), { code: 'EPERM' })
  assert.equal(locked.mock.callCount(), 7)
  locked.mock.restore()
  assert.equal(await fs.readFile(file, 'utf8'), 'previous')
  assert.deepEqual((await fs.readdir(dir)).sort(), ['output.pdf', 'paper.pdf'])
  await copyFileAtomic(input, file)
  assert.equal(await fs.readFile(file, 'utf8'), 'replacement')
})

test('磁盘空间不足时立即停止写入并清理临时文件，保留先前状态', async t => {
  const dir = await fixture(t)
  const file = path.join(dir, 'state.json')
  await writeJson(file, { saved: true })
  const full = t.mock.method(fs, 'rename', async () => { throw fileError('ENOSPC') })
  await assert.rejects(writeJson(file, { saved: false }), { code: 'ENOSPC' })
  assert.equal(full.mock.callCount(), 1)
  full.mock.restore()
  assert.deepEqual(await readJson(file, null), { saved: true })
  assert.deepEqual(await fs.readdir(dir), ['state.json'])
})

test('短暂读取失败会重试，缺失的缓存直接返回默认值', async t => {
  let reads = 0
  const fake = t.mock.method(fs, 'readFile', async () => {
    if (++reads === 1) throw fileError('EBUSY')
    if (reads === 2) return '{"ok":true}'
    throw fileError('ENOENT')
  })
  assert.deepEqual(await readJson('cache.json', null), { ok: true })
  assert.equal(await readJson('missing.json', null), null)
  assert.equal(reads, 3)
  fake.mock.restore()
})

test('损坏的缓存不能被当作从未翻译，目录临时锁定时重试', async t => {
  const dir = await fixture(t)
  const file = path.join(dir, 'state.json')
  assert.equal(await readJson(file, null, true), null)
  await fs.writeFile(file, '{"partial":')
  await assert.rejects(readJson(file, null, true), /重复计费/)
  assert.equal(await readJson(file, null), null)
  let attempts = 0
  const readdir = fs.readdir
  const mock = t.mock.method(fs, 'readdir', async () => {
    if (++attempts === 1) throw fileError('EBUSY')
    return readdir(dir, { withFileTypes: true })
  })
  assert.deepEqual(await listFiles(dir), ['state.json'])
  assert.equal(attempts, 2)
  mock.mock.restore()
})
