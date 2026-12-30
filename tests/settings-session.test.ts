import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { createHash } from 'node:crypto'

test('环境密钥或模型改变后旧窗口不能提交翻译，版本不携带密钥相关信息', async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-session-'))
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'no-tex')
  const key = 'simulated-account-a'
  const other = 'simulated-account-b'
  process.env.DEEPSEEK_API_KEY = key
  process.env.DEEPSEEK_MODEL = 'deepseek-flash'
  const calls = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 402 }))
  const { getSettings, changeSettings } = await import('../src/lib/settings')
  const { enqueue, activeJobCount, getState } = await import('../src/lib/pipeline')
  const p = await import('../src/lib/paths')
  assert.equal(p.CACHE_ROOT, dir)
  const id = '2510.98765'
  t.after(async () => {
    for (let i = 0; i < 500 && activeJobCount(); i++) await wait(5)
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-session-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  await fs.mkdir(p.srcDir(id), { recursive: true })
  await fs.writeFile(path.join(p.srcDir(id), 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\nWe study a small simulation.\n\\end{document}')
  const signal = new AbortController().signal
  const initial = await getSettings()
  assert.equal(initial.keySource, 'environment')
  assert.deepEqual(await getSettings(), initial)
  process.env.DEEPSEEK_MODEL = 'deepseek-v4-pro'
  const selected = await getSettings()
  assert.equal(selected.model, 'deepseek-v4-pro')
  assert.notEqual(selected.revision, initial.revision)
  const saved = await changeSettings({ action: 'glossary', glossary: 'API = 接口', revision: selected.revision }, signal)
  assert.notEqual(selected.revision, saved.revision)
  const file = path.join(dir, '_settings', 'translation.json')
  const before = await fs.readFile(file, 'utf8')
  process.env.DEEPSEEK_API_KEY = other
  const next = await getSettings()
  assert.notEqual(next.revision, saved.revision)
  assert.equal(next.revision, (await getSettings()).revision)
  for (const secret of [key, other]) {
    const all = JSON.stringify([initial, selected, saved, next, before])
    assert.ok(!all.includes(secret))
    assert.ok(!all.includes(createHash('sha256').update(secret).digest('hex')))
  }
  await assert.rejects(changeSettings({ action: 'glossary', revision: saved.revision, glossary: '' }, signal), /已在其他窗口更改/)
  assert.equal(await fs.readFile(file, 'utf8'), before)
  await assert.rejects(enqueue(id, false, false, saved.revision), /翻译设置已更改/)
  assert.equal(calls.mock.callCount(), 0)
  assert.equal(await getState(id), null)
  await enqueue(id, false, false, next.revision)
  for (let i = 0; i < 500 && activeJobCount(); i++) await wait(5)
  assert.equal(activeJobCount(), 0)
  assert.equal(calls.mock.callCount(), 1)
})
