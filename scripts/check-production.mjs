// 需先构建并安装 LaTeX。使用独立缓存与模拟端点，经本地 HTTP 检验成品应用。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Next installs process-wide error handlers. Keep a failing exit code until
// every assertion has run, including the rollback request.
process.exitCode = 1
const dir = await fs.mkdtemp(path.join(tmpdir(), 'arxiv-smoke-'))
process.env.ARXIV_CACHE_ROOT = dir
process.env.NODE_ENV = 'production'
process.env.DEEPSEEK_API_KEY = ''
const key = 'sk-only-a-local-test'
const model = 'deepseek-v4-pro'
const originalFetch = globalThis.fetch
let calls = 0
let matchedTerms = 0
globalThis.fetch = async (url, init) => {
  const target = new URL(url instanceof Request ? url.url : url)
  if (target.hostname === '127.0.0.1') return originalFetch(url, init)
  assert.equal(target.origin, 'https://api.deepseek.com')
  assert.equal(new Headers(init?.headers ?? url.headers).get('authorization'), 'Bearer ' + key)
  if (target.pathname === '/models') return Response.json({ data: [{ id: model }] })
  assert.equal(target.pathname, '/chat/completions')
  const body = init?.body ? JSON.parse(init.body) : await url.json()
  assert.equal(body.model, model)
  calls++
  await delay(80)
  const userPrompt = body.messages.at(-1).content
  assert.doesNotMatch(userPrompt, /未命中的本地词条/)
  if (userPrompt.includes('sample = 样本')) matchedTerms++
  const segment = userPrompt.split('待译片段：\n').pop()
  const content = segment.includes('⟦0⟧') ? '我们研究了 16 个样本中的 ⟦0⟧。' : '测试结果'
  return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }],
    usage: { prompt_tokens: 123, completion_tokens: 12 } })
}
const next = (await import('next')).default
const app = next({ dev: false, dir: process.cwd(), hostname: '127.0.0.1' })
const server = createServer(app.getRequestHandler())

try {
  const serverDir = path.resolve('.next/server')
  const manifests = (await fs.readdir(serverDir, { recursive: true })).filter(name => name.endsWith('.nft.json'))
  assert.ok(manifests.length, '请先运行 npm run build 生成服务端依赖清单。')
  for (const name of manifests) {
    const file = path.join(serverDir, name)
    const deps = JSON.parse(await fs.readFile(file, 'utf8')).files
    for (const entry of deps) {
      const rel = path.relative(process.cwd(), path.resolve(path.dirname(file), entry))
      const first = rel.split(path.sep)[0]
      assert.ok(!['.cache', 'papers', 'release'].includes(first) && !/^\.env(?:\.|$)/.test(first),
        '服务端依赖清单包含本机运行数据。')
    }
  }
  const id = '2511.01234v2'
  const paper = path.join(dir, createHash('sha1').update(id).digest('hex').slice(0, 12))
  await fs.mkdir(path.join(paper, 'src'), { recursive: true })
  await fs.writeFile(path.join(paper, 'src', 'main.tex'), String.raw`\documentclass{article}
\title{Test paper}
\begin{document}
\maketitle
\section{Results}
We study $x^2$ in 16 samples.
\end{document}`)
  const now = new Date().toISOString()
  await fs.writeFile(path.join(paper, 'state.json'), JSON.stringify({
    id, stage: 'translating', segmentDone: 0, segmentTotal: 0, compileRounds: 0, warnings: [],
    createdAt: now, updatedAt: now, meta: { id: '2511.01234', version: '2', title: 'Test paper', abstract: 'A short summary.' },
  }))
  await app.prepare()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  const request = (p, body) => originalFetch(origin + p, body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json', origin }, body: JSON.stringify(body),
  } : {})
  const invalid = await request('/api/layout-test', { source: 'not permitted' })
  assert.equal(invalid.status, 400)
  const check = await request('/api/layout-test', {})
  assert.equal(check.status, 200, await check.clone().text())
  const selfTest = await check.json()
  assert.equal(selfTest.status, 'pass', selfTest.message)
  assert.equal(calls, 0)
  console.log('排版自检通过')
  const localTerms = await request('/api/settings', { action: 'glossary', glossary: 'sample = 样本' })
  assert.equal(localTerms.status, 200)
  const preferences = await localTerms.json()
  assert.equal(preferences.glossary, 'sample = 样本')
  assert.equal(preferences.keySource, null)
  assert.equal(calls, 0)
  const saved = await request('/api/settings', { action: 'save', provider: 'deepseek', model, concurrency: 2, apiKey: key,
    glossary: 'sample = 样本\nterminology = 未命中的本地词条' })
  assert.equal(saved.status, 200, await saved.clone().text())
  assert.equal((await saved.json()).keySource, 'memory')
  assert.ok(!(await (await request('/')).text()).includes(key))
  const api = '/api/papers/' + id
  for (const [route, body] of [[api + '?action=resume', {}], [api + '?action=reset', {}],
    ['/api/papers', { input: '2511.00333' }]]) {
    const stale = await originalFetch(origin + route, { method: 'POST',
      headers: { origin, 'Content-Type': 'application/json', 'X-Arxiv-Settings-Revision': preferences.revision },
      body: JSON.stringify(body) })
    assert.ok(stale.status === 400 || stale.status === 409)
    assert.match((await stale.json()).error, /翻译设置已更改/)
  }
  assert.equal(calls, 0)
  const latest = await (await request('/api/settings')).json()
  // A real compiler error stops the request before any charge, including
  // when this is a resumed legacy task. No sample can become a checkpoint.
  const entry = path.join(paper, 'src', 'main.tex')
  const pristine = await fs.readFile(entry, 'utf8')
  await fs.writeFile(entry, pristine.replace('\\begin{document}', '\\usepackage{azmissingprobe}\n\\begin{document}'))
  const stopped = await originalFetch(origin + api + '?action=resume', {
    method: 'POST', headers: { origin, 'X-Arxiv-Settings-Revision': latest.revision },
  })
  assert.equal(stopped.status, 200)
  const failureStream = await originalFetch(origin + api + '/events', { signal: AbortSignal.timeout(180000) })
  const failure = (await failureStream.text()).split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6))).at(-1)
  assert.equal(failure.stage, 'paused')
  assert.equal(failure.error?.code, 'LAYOUT_PREFLIGHT')
  assert.match(failure.error.message, /azmissingprobe\.sty/)
  assert.equal(failure.segmentTotal, 0)
  assert.equal(calls, 0)
  assert.ok(!(await fs.readdir(paper)).includes('.layout-check'))
  const staleText = await request(api + '?action=resume&output=text&updatedAt=stale', {})
  assert.equal(staleText.status, 409)
  assert.equal(calls, 0)
  console.log('缺宏包时已暂停，调用次数为零')
  await fs.writeFile(entry, pristine)
  const task = await originalFetch(origin + api + '?action=resume', {
    method: 'POST', headers: { origin, 'X-Arxiv-Settings-Revision': latest.revision },
  })
  assert.equal(task.status, 200, await task.clone().text())
  const stream = await originalFetch(origin + api + '/events', { signal: AbortSignal.timeout(180000) })
  const events = await stream.text()
  assert.ok(!events.includes(key))
  assert.doesNotMatch(events, /未命中的本地词条|sample = 样本/)
  assert.equal(matchedTerms, 1)
  const messages = events.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)))
  console.log('任务进度', messages.map(m => m.stage).join(' → '))
  const state = messages.at(-1)
  assert.equal(state.stage, 'done', JSON.stringify({ error: state.error, warnings: state.warnings }))
  assert.equal(state.translation.model, model)
  assert.ok(state.notes.some(note => note.includes('试编译')))
  assert.ok(!(await fs.readdir(paper)).includes('.layout-check'))
  assert.ok(!(await fs.readdir(path.join(paper, 'build'))).includes('main.pdf'))
  await fs.access(path.join(paper, 'build', 'main.aux'))
  assert.ok(messages.some(m => m.stage === 'checking'))
  assert.equal(state.layout?.status, 'pass', JSON.stringify(state.layout))
  assert.equal(state.layout.rendered, 1)
  assert.equal(state.layout.textPages, 1)
  assert.equal(calls, 3)
  const rows = (await (await request(api + '/segments')).json()).segments
  assert.ok(rows.some(row => row.zh?.includes('16 个样本中的 $x^2$')))
  const result = await request(api + '/pdf?download=1')
  assert.match(result.headers.get('content-disposition'), /attachment/)
  const pdf = Buffer.from(await result.arrayBuffer())
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-')
  // Verify that the last good PDF can be restored after a completed
  // compilation with a deliberately clipped second page.
  const main = path.join(paper, 'src', 'main.tex')
  const source = await fs.readFile(main, 'utf8')
  await fs.writeFile(main, source.replace('\\end{document}', String.raw`\clearpage
\noindent\makebox[0pt][r]{\rule{180mm}{5mm}}\par
\end{document}`))
  const recompile = await request(api + '?action=recompile', {})
  assert.equal(recompile.status, 200)
  const updating = await originalFetch(origin + api + '/events', { signal: AbortSignal.timeout(180000) })
  const revised = (await updating.text()).split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6))).at(-1)
  assert.equal(revised.stage, 'done', JSON.stringify(revised.error))
  assert.ok(revised.previousAvailable)
  assert.equal(revised.layout?.status, 'review', JSON.stringify(revised.layout))
  assert.ok(revised.layout.issues.some(issue => issue.page === 2 && issue.kind === 'edge'))
  assert.equal(calls, 3)
  const restore = await request(api + '?action=restore', {})
  assert.equal(restore.status, 200)
  assert.equal((await restore.json()).state.layout.status, 'pass')
  assert.ok(Buffer.from(await (await request(api + '/pdf')).arrayBuffer()).equals(pdf))
  console.log('测试通过', { rows: rows.length, calls, pdfBytes: pdf.length, restored: true })
  process.exitCode = 0
} finally {
  server.closeAllConnections()
  server.close()
  await app.close()
  if (path.dirname(dir) === path.resolve(tmpdir()) && path.basename(dir).startsWith('arxiv-smoke-')) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
