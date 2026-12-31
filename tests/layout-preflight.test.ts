import assert from 'node:assert/strict'
import cp from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import undici from 'undici'
import { cleanBuildCopies } from '../src/lib/latex/build-cleanup'
import { needsNumericCitations, numericCitations } from '../src/lib/latex/optional-package'
import { preflightReason } from '../src/lib/latex/preflight'
import { badgeClass, isRunning, paperStatus, progressPercent } from '../src/lib/labels'
import type { PaperState } from '../src/lib/types'

const valid = '%PDF-1.4\nproof\n%%EOF\n'
const article = '\\documentclass{article}\n\\begin{document}\nWe compare the measured results.\n\\end{document}'
const key = 'offline-preflight-fixture'
const absent = async (p: string) => assert.rejects(fs.lstat(p), { code: 'ENOENT' })

async function workspace(t: test.TestContext) {
  const temp = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(temp, 'arxiv-layout-check-'))
  t.after(async () => {
    if (path.dirname(dir) === temp && path.basename(dir).startsWith('arxiv-layout-check-')) {
      await fs.rm(dir, { force: true, recursive: true, maxRetries: 4 })
    }
  })
  return dir
}

test('预检显示为运行中，暂停后区分模板故障与失去连接', () => {
  const job = { stage: 'preflight', segmentTotal: 55, segmentDone: 15 } as PaperState
  assert.equal(isRunning(job.stage), true)
  assert.equal(paperStatus(job), '免费预检')
  assert.equal(badgeClass(job.stage), 'badge run')
  assert.ok(progressPercent({ ...job, stage: 'segmenting' }) < progressPercent(job))
  assert.ok(progressPercent(job) < progressPercent({ ...job, stage: 'translating' }))
  assert.equal(paperStatus({ ...job, stage: 'paused', error: { code: 'LAYOUT_PREFLIGHT', message: '' } }), '预检未通过')
  assert.equal(paperStatus({ ...job, stage: 'paused', error: { code: 'PAUSED', message: '' } }), '已暂停')
})

test('只有 natbib 明确要求数字后备格式时才调整引用，不改正文、文献或注释', () => {
  const trigger = 'Package natbib Error: Bibliography not compatible with author-year citations.\n' +
    '(natbib) Press <return> to continue in numerical citation style.\nl.17 \\NAT@force@numbers'
  assert.equal(needsNumericCitations(trigger), true)
  assert.equal(needsNumericCitations(trigger.replace('Error', 'Warning')), false)
  assert.equal(needsNumericCitations(trigger.replace('NAT@force@numbers', 'other')), false)
  const source = '% \\begin{document}\n\\usepackage{natbib}\n' + article
  const output = numericCitations(source)
  assert.ok(output.startsWith('% \\begin{document}\n\\usepackage{natbib}\n'))
  assert.ok(output.endsWith(article.slice(article.indexOf('\\begin{document}'))))
  assert.match(output, /\\@ifpackageloaded\{natbib\}\{\\setcitestyle\{numbers\}\}/)
  assert.equal(numericCitations(output), output)
})

test('预检将组件和磁盘错误转成可操作的本地提示，不回显日志、路径或密钥', () => {
  const error = (log: string, kind: 'disk-full' | 'other' | 'missing-file' = 'other') =>
    preflightReason({ ok: false, rounds: 1, log, errors: [{ message: 'C:\\private\\' + key, line: 87, kind }] })
  assert.match(error('timedOut=true'), /超时/)
  assert.match(error('[spawn error]'), /排版自检/)
  assert.match(error('', 'disk-full'), /磁盘空间/)
  assert.match(error('', 'missing-file'), /图片.*87/)
  assert.doesNotMatch(error('C:\\private\\' + key), /private|offline-preflight/)
})

test('只清理已发布译本的同内容编译副本，保留原稿、引用及有差异的同名文件', async t => {
  const root = await workspace(t)
  const src = path.join(root, 'src'), build = path.join(root, 'build')
  const dir = path.join(build, 'art')
  await fs.mkdir(dir, { recursive: true })
  await fs.mkdir(path.join(src, 'art'), { recursive: true })
  const files = ['art/p.png', 'art/v.pdf', 'main.tex', 'main.aux', '../paper.pdf', 'art/new.jpg', '/paper.pdf']
  const image = Buffer.alloc(602122, 7)
  for (const folder of [src, build]) {
    await fs.writeFile(path.join(folder, 'art/p.png'), image)
    const changed = Buffer.from(image)
    if (folder === build) changed[changed.length - 1] = 8
    await fs.writeFile(path.join(folder, 'art/v.pdf'), changed)
    await fs.writeFile(path.join(folder, 'main.tex'), article)
    await fs.writeFile(path.join(folder, 'main.aux'), 'kept')
  }
  await fs.writeFile(path.join(dir, 'new.jpg'), image)
  const rendered = path.join(build, 'main.pdf')
  const published = path.join(root, 'paper.pdf')
  await fs.writeFile(rendered, valid)
  assert.equal(await cleanBuildCopies(src, build, files, rendered), 0)
  await fs.writeFile(published, valid)
  assert.equal(await cleanBuildCopies(src, src, files, rendered), 0)
  assert.equal(await cleanBuildCopies(src, build, files, published), 0)
  assert.equal(await cleanBuildCopies(src, build, files, rendered), image.length + valid.length)
  await absent(rendered)
  await absent(path.join(dir, 'p.png'))
  for (const file of ['art/v.pdf', 'main.tex', 'main.aux', 'art/new.jpg']) await fs.access(path.join(build, file))
  assert.deepEqual(await fs.readFile(path.join(src, 'art/p.png')), image)
  assert.equal(await fs.readFile(published, 'utf8'), valid)
})

test('免费预检与正式请求的边界、缓存和中断恢复', { timeout: 30000 }, async t => {
  const dir = await workspace(t)
  process.env.ARXIV_CACHE_ROOT = dir
  const tex = process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'tex')
  delete process.env.ARXIV_TEXMF
  process.env.DEEPSEEK_API_KEY = key
  const p = await import('../src/lib/paths')
  assert.equal(p.CACHE_ROOT, dir)
  const { enqueue, subscribe, getState, activeJobCount, getSegments, paperAction } = await import('../src/lib/pipeline')
  const events: string[] = []
  const calls: string[] = []
  const downloads = t.mock.method(undici, 'fetch', () => { throw new Error('offline') })
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url)
    assert.equal(url, 'https://api.deepseek.com/chat/completions')
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + key)
    assert.ok(String(init.body).includes('We compare the measured results.'))
    assert.ok(!String(init.body).includes('中文排版测试样本'))
    return new Response(null, { status: 402 })
  })
  const probes: string[] = []
  let mode: 'ok' | 'missing' | 'partial' | 'stale' | 'disk' = 'ok'
  let onRender: (() => Promise<void>) | undefined
  t.mock.method(cp, 'spawn', (_bin: string, args: string[], opts: cp.SpawnOptions) => {
    const child = new EventEmitter()
    const cwd = String(opts.cwd)
    assert.equal(path.basename(cwd), 'work')
    assert.equal(path.basename(path.dirname(cwd)), '.layout-check')
    assert.ok(args.includes('-no-shell-escape') && !args.includes('-draftmode'))
    assert.equal(opts.env?.DEEPSEEK_API_KEY, undefined)
    setImmediate(async () => {
      probes.push(await fs.readFile(path.join(cwd, 'main.tex'), 'utf8'))
      const file = path.join(cwd, 'main.pdf')
      if (mode !== 'stale') await fs.writeFile(file, mode === 'partial' ? valid.slice(0, -6) : valid)
      await fs.writeFile(path.join(cwd, 'main.log'), mode === 'missing'
        ? "./main.tex:23: LaTeX Error: File 'absent-widgets.sty' not found."
        : mode === 'disk' ? 'No space left on device' : 'AZP:1:1:1:1:1\n')
      if (onRender) await onRender()
      child.emit('close', mode === 'missing' || mode === 'disk' ? 1 : 0)
    })
    return child
  })
  const make = async (id: string, extra = '') => {
    await fs.mkdir(p.srcDir(id), { recursive: true })
    await fs.writeFile(path.join(p.srcDir(id), 'main.tex'), article + extra)
    const stop = subscribe(id, state => events.push(state.stage))
    t.after(stop)
    return path.join(p.paperDir(id), '.layout-check')
  }
  const drain = async (id: string) => {
    for (let i = 0; i < 500 && activeJobCount(); i++) await delay(8)
    assert.equal(activeJobCount(), 0)
    return (await getState(id))!
  }
  const id = '2506.33001'
  const work = await make(id)
  await fs.mkdir(p.buildDir(id))
  const aux = path.join(p.buildDir(id), 'main.aux')
  await fs.writeFile(aux, 'old references')

  await t.test('无编译器时拒绝默认计费，不动已有引用和进度', async () => {
    await enqueue(id)
    const paused = await drain(id)
    assert.equal(paused.stage, 'paused')
    assert.equal(paused.error?.code, 'LAYOUT_PREFLIGHT')
    assert.match(paused.error!.message, /未调用 DeepSeek.*hjfy-pdflatex/)
    assert.equal(paused.segmentTotal, 0)
    assert.deepEqual(await getSegments(id), [])
    assert.equal(await fs.readFile(aux, 'utf8'), 'old references')
    await absent(work)
    assert.equal(calls.length, 0)
  })
  const engine = process.platform === 'win32' ? 'hjfy-pdflatex.exe' : 'hjfy-pdflatex'
  for (const rel of ['texmf.cnf', 'texmf-dist/web2c/texmf.cnf', 'texmf-dist/ls-R', 'texmf-var/web2c/pdftex/pdflatex.fmt', 'bin/windows/' + engine]) {
    const f = path.join(tex, rel)
    await fs.mkdir(path.dirname(f), { recursive: true })
    await fs.writeFile(f, 'fixture')
  }
  await t.test('宏包错误、无输出、损坏 PDF、磁盘不足均不请求，不缓存失败', async () => {
    for (const failure of ['missing', 'partial', 'stale', 'disk'] as const) {
      mode = failure
      await paperAction(id, 'resume')
      const state = await drain(id)
      assert.equal(state.stage, 'paused')
      assert.equal(state.error?.code, failure === 'disk' ? 'PREFLIGHT_INPUT' : 'LAYOUT_PREFLIGHT')
      if (failure === 'missing') assert.match(state.error!.message, /absent-widgets\.sty/)
      assert.equal(state.usage, undefined)
      assert.deepEqual(await getSegments(id), [])
      await absent(work)
    }
    assert.equal(probes.length, 4)
    assert.equal(calls.length, 0)
    mode = 'ok'
  })
  await t.test('暂停或更换密钥不会在预检结束后偷偷发出第一条请求', async () => {
    onRender = async () => { await paperAction(id, 'pause') }
    await paperAction(id, 'resume')
    assert.equal((await drain(id)).error?.code, 'PAUSED')
    await absent(work)
    onRender = async () => { process.env.DEEPSEEK_API_KEY = 'offline-replaced' }
    await paperAction(id, 'resume')
    assert.match((await drain(id)).error!.message, /密钥.*手动继续/)
    process.env.DEEPSEEK_API_KEY = key
    onRender = undefined
    assert.equal(await fs.readFile(aux, 'utf8'), 'old references')
    assert.equal(calls.length, 0)
  })
  await t.test('复用准确匹配的样张，只有原始英文能进入正式请求，费用错误不触发重发', async () => {
    const count = probes.length
    await paperAction(id, 'resume')
    const finished = await drain(id)
    assert.equal(finished.error?.code, 'DEEPSEEK_402')
    assert.match(finished.notes!.join(''), /复用/)
    assert.equal(probes.length, count)
    assert.equal(calls.length, 1)
    assert.ok(events.indexOf('preflight') < events.indexOf('translating'))
    assert.ok(probes.every(s => !s.includes('We compare the measured results.')))
    assert.equal((await getSegments(id))[0].zhPayload, undefined)
    await absent(work)
  })
  await t.test('同名同长度的插图变化以及编译环境变化都会重做预检', async () => {
    const file = path.join(p.srcDir(id), 'extra.png')
    const count = probes.length
    for (const next of ['imageA', 'imageB', 'imageB']) {
      await fs.writeFile(file, next)
      await paperAction(id, 'resume')
      assert.equal((await drain(id)).error?.code, 'DEEPSEEK_402')
    }
    assert.equal(probes.length, count + 2)
    await fs.appendFile(path.join(tex, 'texmf.cnf'), '\nchanged')
    await paperAction(id, 'resume')
    await drain(id)
    assert.equal(probes.length, count + 3)
    process.env.ARXIV_TEXMF = path.join(dir, 'custom')
    for (let i = 0; i < 2; i++) {
      await paperAction(id, 'resume')
      await drain(id)
    }
    delete process.env.ARXIV_TEXMF
    assert.equal(probes.length, count + 5)
  })
  await t.test('预检过程中章节被改动时暂停，不将旧稿送去翻译', async () => {
    const changed = '2506.33002'
    const scratch = await make(changed, '\n%changed')
    const before = calls.length
    onRender = async () => { await fs.appendFile(path.join(p.srcDir(changed), 'main.tex'), '\n%replacement') }
    await enqueue(changed)
    const result = await drain(changed)
    onRender = undefined
    assert.equal(result.error?.code, 'PREFLIGHT_INPUT')
    assert.match(result.error!.message, /发生变化/)
    assert.equal(calls.length, before)
    await absent(scratch)
  })
  await t.test('保留未知预检目录，只回收本程序留下且属于此任务的工作区', async () => {
    const other = '2506.33003'
    const scratch = await make(other, '\n%another')
    const keep = path.join(scratch, 'owner')
    await fs.mkdir(path.join(scratch, 'work'), { recursive: true })
    await fs.writeFile(keep, 'foreign')
    const before = calls.length
    await enqueue(other)
    const blocked = await drain(other)
    assert.equal(blocked.error?.code, 'PREFLIGHT_INPUT')
    assert.match(blocked.error!.message, /未知文件/)
    assert.equal(calls.length, before)
    assert.equal(await fs.readFile(keep, 'utf8'), 'foreign')
    await fs.writeFile(keep, 'arxiv-reader-layout-check-v1\n')
    await fs.writeFile(path.join(scratch, 'work', 'old.log'), 'left over')
    await paperAction(other, 'resume')
    assert.equal((await drain(other)).error?.code, 'DEEPSEEK_402')
    await absent(scratch)
  })
  await t.test('进程中断只留下空白预检目录时可自动恢复', async () => {
    const other = '2506.33004'
    const scratch = await make(other, '\n%empty')
    await fs.mkdir(scratch)
    await enqueue(other)
    assert.equal((await drain(other)).error?.code, 'DEEPSEEK_402')
    await absent(scratch)
  })
  assert.equal(downloads.mock.callCount(), 0)
})
