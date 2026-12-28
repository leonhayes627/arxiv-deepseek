import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

test('共享设置的不同进程不能都确认写入或切换到未经确认的另一个密钥', async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-settings-race-'))
  process.env.ARXIV_CACHE_ROOT = dir
  delete process.env.DEEPSEEK_API_KEY
  const { CACHE_ROOT } = await import('../src/lib/paths')
  assert.equal(CACHE_ROOT, dir)
  const { changeSettings, getSettings, getDeepSeekKey, SettingsChanged } = await import('../src/lib/settings')
  const file = path.join(dir, '_settings', 'translation.json')
  const credentials: string[] = []
  const base = { provider: 'deepseek', concurrency: 2, model: 'deepseek-flash' }
  const signal = new AbortController().signal
  const temporary = 'isolated-temporary-credential'
  const protectedKey = Buffer.from('isolated-opaque-test-data').toString('base64')
  t.after(async () => {
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-settings-race-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  let duringCheck: (() => Promise<void>) | undefined
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.deepseek.com/models')
    credentials.push(new Headers(init.headers).get('Authorization')!)
    if (duringCheck) await duringCheck()
    return Response.json({ data: [{ id: base.model }] })
  })
  await t.test('一个进程即将提交文件时另一个进程必须收到冲突，之后可重新保存', async t => {
    const rename = fs.rename
    let result: string | undefined
    t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
      if (args[1] === file && result === undefined) {
        const script = [
          "globalThis.fetch = () => { throw Error('Offline test') }",
          "if (require('./src/lib/paths').CACHE_ROOT !== process.env.ARXIV_CACHE_ROOT) throw Error('Wrong cache')",
          "const { changeSettings, SettingsChanged } = require('./src/lib/settings')",
          "changeSettings({action:'glossary',glossary:'API = 子窗口',revision:'0'}, new AbortController().signal)",
          "  .then(() => process.stdout.write('saved'), e => {",
          "    if (!(e instanceof SettingsChanged)) throw e",
          "    process.stdout.write('conflict')",
          "  })",
        ].join('\n')
        result = execFileSync(process.execPath, ['--require', 'tsx/cjs', '-e', script],
          { encoding: 'utf8', timeout: 20000, windowsHide: true })
      }
      return rename(...args)
    })
    const saved = await changeSettings({ action: 'glossary', glossary: 'API = 接口', revision: '0' }, signal)
    assert.equal(result, 'conflict')
    assert.equal((await getSettings()).glossary, 'API = 接口')
    const next = await changeSettings({ action: 'glossary', glossary: 'API = 新接口', revision: saved.revision }, signal)
    assert.equal(next.glossary, 'API = 新接口')
  })
  await t.test('密钥验证完成前配置被改动，测试连接不能宣称当前账户有效', async () => {
    const saved = await changeSettings({ ...base, action: 'save', remember: false, apiKey: temporary }, signal)
    duringCheck = async () => { await changeSettings({ action: 'glossary', glossary: 'AI = 人工智能' }, signal) }
    try {
      await assert.rejects(changeSettings({ ...base, action: 'test', revision: saved.revision }, signal), SettingsChanged)
    } finally {
      duringCheck = undefined
    }
  })
  async function newWindow() {
    await fs.writeFile(file, JSON.stringify({ ...base, protectedKey }))
    const current = await getSettings()
    assert.equal(current.keySource, 'memory')
    assert.equal(current.hasSeparateSavedKey, true)
    assert.ok(!JSON.stringify(current).includes(protectedKey))
    assert.ok(!JSON.stringify(current).includes(temporary))
    return current
  }
  await t.test('另一个窗口后来保存了其他密钥，验证临时密钥不应转用磁盘密钥', async () => {
    const current = await newWindow()
    const before = credentials.length
    await assert.rejects(changeSettings({ ...base, action: 'save', remember: true, revision: current.revision }, signal),
      /另一个窗口|其他窗口/)
    assert.equal(credentials.length, before)
    assert.equal((await getSettings()).keySource, 'memory')
    assert.equal(await getDeepSeekKey(), temporary)
  })
  await t.test('继续临时使用或清除临时密钥时保留其他窗口的已保存密钥', async () => {
    const current = await newWindow()
    const next = await changeSettings({ ...base, action: 'save', remember: false, revision: current.revision }, signal)
    assert.equal(next.keySource, 'memory')
    assert.equal(credentials.at(-1), 'Bearer ' + temporary)
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).protectedKey, protectedKey)
    const cleared = await changeSettings({ action: 'forget', revision: next.revision }, signal)
    assert.equal(cleared.keySource, 'windows')
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).protectedKey, protectedKey)
    const empty = await changeSettings({ action: 'forget', revision: cleared.revision }, signal)
    assert.equal(empty.keySource, null)
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).protectedKey, undefined)
  })
  if (process.platform === 'win32') await t.test('确认覆盖另一个密钥后，Windows 加密保存的是刚验证的临时密钥', async () => {
    await changeSettings({ ...base, action: 'save', remember: false, apiKey: temporary }, signal)
    const current = await newWindow()
    const saved = await changeSettings({ ...base, action: 'save', remember: true, replaceSavedKey: true,
      revision: current.revision }, signal)
    assert.equal(saved.keySource, 'windows')
    assert.equal(saved.hasSeparateSavedKey, undefined)
    assert.equal(credentials.at(-1), 'Bearer ' + temporary)
    const content = await fs.readFile(file, 'utf8')
    assert.ok(!content.includes(temporary))
    assert.notEqual(JSON.parse(content).protectedKey, protectedKey)
    assert.equal(await getDeepSeekKey(), temporary)
  })
})
