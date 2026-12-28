import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import { explainTestFailure, testLocalLayout } from '../src/lib/latex/self-test'
import { POST } from '../src/app/api/layout-test/route'

test('self-test explains missing dependencies without returning a log, a user directory or a key', () => {
  const text = explainTestFailure("C:/Users/example/site/private.tex:42: LaTeX Error: File 'ctex.sty' not found.", false)
  assert.ok(text.includes('ctex.sty'))
  assert.doesNotMatch(text, /Users|example|private/)
  assert.match(explainTestFailure('untrusted path', true), /超时/)
  assert.match(explainTestFailure('dvipdfmx:fatal: Cannot proceed without .vf or "physical" font for PDF output...\nNo output PDF file written.', false), /刷新字体映射/)
  assert.match(explainTestFailure('The disk is full.', false), /磁盘空间不足/)
  assert.match(explainTestFailure('! Package fontspec Error: The font is missing.', false), /字体/)
  assert.doesNotMatch(explainTestFailure('private-source.tex', false), /private-source/)
})

test('layout self-test only allows a local POST with an empty object, never paper content', async () => {
  const api = 'http://127.0.0.1:3000/api/layout-test'
  const request = (origin: string, body: string) => new Request(api, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body,
  })
  assert.equal((await POST(request('https://example.net', '{}'))).status, 403)
  for (const arg of ['[]', '{"tex":"input"}', '{"path":"readme"}', ' '.repeat(160) + '{}']) {
    assert.equal((await POST(request('http://127.0.0.1:3000', arg))).status, 400)
  }
})

test('missing local compiler is actionable, multiple windows share a single check', async () => {
  const old = process.env.MIKTEX_BIN
  try {
    process.env.MIKTEX_BIN = path.join(os.tmpdir(), 'not-a-tex-installation-' + process.pid)
    const first = testLocalLayout()
    assert.equal(first, testLocalLayout())
    const result = await first
    assert.equal(result.status, 'error')
    assert.match(result.message, /MiKTeX/)
    assert.doesNotMatch(result.message, /not-a-tex-installation/)
    const next = testLocalLayout()
    assert.notEqual(next, first)
    await next
  } finally {
    if (old === undefined) delete process.env.MIKTEX_BIN
    else process.env.MIKTEX_BIN = old
  }
})

test('Windows 缺少任一中文字体时选择 Fandol，完整字体集保留系统字体', async t => {
  const fs = await import('node:fs/promises')
  const { chineseFontset } = await import('../src/lib/latex/preamble')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'arxiv-fonts-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await fs.mkdir(path.join(dir, 'Fonts'))
  for (const file of ['simsun.ttc', 'simhei.ttf', 'simkai.ttf', 'simfang.ttf']) {
    assert.equal(chineseFontset('win32', dir), 'fandol')
    await fs.writeFile(path.join(dir, 'Fonts', file), '')
  }
  assert.equal(chineseFontset('win32', dir), 'windows')
  assert.equal(chineseFontset('linux', dir), 'fandol')
})
