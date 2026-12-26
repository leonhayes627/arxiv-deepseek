import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

test('保存与清除本地词表，不把词表或密钥写入任务参数，移除密钥保留术语', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'arxiv-local-terms-'))
  const original = process.env.ARXIV_CACHE_ROOT
  const oldKey = process.env.DEEPSEEK_API_KEY
  process.env.ARXIV_CACHE_ROOT = dir
  delete process.env.DEEPSEEK_API_KEY
  t.after(async () => {
    if (original === undefined) delete process.env.ARXIV_CACHE_ROOT
    else process.env.ARXIV_CACHE_ROOT = original
    if (oldKey !== undefined) process.env.DEEPSEEK_API_KEY = oldKey
    await fs.rm(dir, { force: true, recursive: true })
  })
  const model = 'deepseek-flash'
  const { CACHE_ROOT } = await import('../src/lib/paths')
  assert.equal(CACHE_ROOT, path.resolve(dir))
  const { getSettings, changeSettings, parseSettings } = await import('../src/lib/settings')
  let requests = 0
  let delay: (() => Promise<void>) | undefined
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests++
    if (delay) await delay()
    assert.equal(url, 'https://api.deepseek.com/models')
    return Response.json({ data: [{ id: model }] })
  })
  const base = { provider: 'deepseek', model, concurrency: 1 }
  const saved = { ...base, action: 'save', apiKey: 'local-offline-fixture', glossary: 'VLA＝视觉语言动作模型' }
  const signal = new AbortController().signal
  assert.deepEqual(parseSettings(saved), base)
  process.env.ARXIV_CACHE_ROOT = path.join(dir, 'other')
  await assert.rejects(changeSettings(saved, signal), /缓存路径/)
  process.env.ARXIV_CACHE_ROOT = dir
  await assert.rejects(changeSettings({ ...saved, glossary: 'bad input' }, signal), /术语/)
  assert.equal(requests, 0)
  const local = await changeSettings({ action: 'glossary', glossary: saved.glossary, apiKey: saved.apiKey }, signal)
  assert.equal(local.keySource, null)
  assert.equal(local.glossary, 'VLA = 视觉语言动作模型')
  assert.equal(requests, 0)
  const current = await changeSettings(saved, signal)
  assert.equal(current.glossary, 'VLA = 视觉语言动作模型')
  assert.equal(current.keySource, 'memory')
  const file = path.join(dir, '_settings', 'translation.json')
  assert.ok(!(await fs.readFile(file, 'utf8')).includes(saved.apiKey))
  assert.equal((await changeSettings({ ...base, action: 'save' }, signal)).glossary, current.glossary)
  const wait = Promise.withResolvers<void>()
  const verifying = Promise.withResolvers<void>()
  delay = () => { verifying.resolve(); return wait.promise }
  const stale = changeSettings(saved, signal)
  await verifying.promise
  const forgot = await changeSettings({ action: 'forget' }, signal)
  delay = undefined
  wait.resolve()
  await assert.rejects(stale, /其他窗口/)
  assert.equal((await getSettings()).keySource, null)
  assert.equal(forgot.glossary, current.glossary)
  assert.equal(forgot.keySource, null)
  assert.equal((await changeSettings({ ...saved, glossary: '' }, signal)).glossary, undefined)
  await changeSettings({ action: 'forget' }, signal)
  const encryptedFixture = Buffer.from('opaque-local-test-fixture').toString('base64')
  await fs.writeFile(file, JSON.stringify({ ...base, protectedKey: encryptedFixture }))
  const before = requests
  const edited = await changeSettings({ action: 'glossary', glossary: 'VLA = 新术语' }, signal)
  assert.equal(edited.keySource, 'windows')
  assert.equal(requests, before)
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).protectedKey, encryptedFixture)
  assert.ok(!JSON.stringify(edited).includes(encryptedFixture))
  await fs.writeFile(file, JSON.stringify({ ...base, glossary: { old: true } }))
  assert.equal((await getSettings()).glossary, undefined)
  assert.equal((await getSettings()).concurrency, 1)

  // Mutations from a dialog opened *before* another save must be refused
  // before any verification call, including an explicit key removal.
  await fs.writeFile(file, JSON.stringify({ ...base, protectedKey: encryptedFixture }))
  const open = await getSettings()
  const updated = await changeSettings({ action: 'glossary', revision: open.revision, glossary: saved.glossary }, signal)
  assert.notEqual(open.revision, updated.revision)
  const protectedFile = await fs.readFile(file, 'utf8')
  for (const action of ['save', 'glossary', 'forget']) {
    await assert.rejects(changeSettings({ ...saved, action, remember: false, revision: open.revision }, signal), /其他窗口/)
  }
  await assert.rejects(changeSettings({ ...saved, revision: updated.revision }, signal), /继续加密/)
  assert.equal(await fs.readFile(file, 'utf8'), protectedFile)
  assert.equal(requests, before)
  const { POST } = await import('../src/app/api/settings/route')
  const response = await POST(new Request('http://localhost:3000/api/settings', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'forget', revision: open.revision }),
  }))
  assert.equal(response.status, 409)
  const conflict = await response.json()
  assert.deepEqual(conflict.current, updated)
  assert.ok(!JSON.stringify(conflict).includes(encryptedFixture))
  for (const damaged of ['{"protectedKey":', 'null', '[]']) {
    await fs.writeFile(file, damaged)
    assert.equal((await getSettings()).keySource, null)
    await assert.rejects(changeSettings({ action: 'glossary', glossary: saved.glossary }, signal), /translation\.json/)
    assert.equal(await fs.readFile(file, 'utf8'), damaged)
  }
  assert.equal(requests, before)
})
