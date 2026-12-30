import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import type { PaperState, Segment } from '../src/lib/types'

const child = String.raw`
const fs = require('node:fs')
const p = require('./src/lib/paths')
if (p.CACHE_ROOT !== process.env.ARXIV_CACHE_ROOT) throw Error('Wrong temporary root')
const {enqueue, subscribe} = require('./src/lib/pipeline')
const [id, target] = process.argv.slice(1)
require('undici').fetch = async () => { throw Error('No network') }
globalThis.fetch = async (url,init) => {
  if(url!=='https://api.deepseek.com/chat/completions') throw Error('No network')
  const n = Number(JSON.parse(init.body).messages[1].content.match(/model (\d+)\.\s*$/)?.[1])
  if (!n) throw Error('Missing input')
  return Response.json({id:'mock-'+n, usage:{prompt_tokens:9,completion_tokens:6},
    choices:[{message:{content:'我们研究模型 '+ n +' 的表现。'},finish_reason:'stop'}]})
}
subscribe(id,s=>{
  if(s.stage==='translating' && s.segmentDone>=Number(target)){
    fs.writeSync(1,JSON.stringify({stage:s.stage,done:s.segmentDone,publicKeys:Object.keys(s)}))
    process.exit(0)
  }
  if(s.stage==='failed')throw Error('Unexpected failure')
})
enqueue(id).catch(()=>process.exit(2))
`

test('跨进程强制退出后，已报告的翻译进度可续、可导出、不会重复请求', { timeout: 45000 }, async t => {
  const temp = await fs.realpath(os.tmpdir())
  const root = await fs.mkdtemp(path.join(temp,'arxiv-paid-results-'))
  process.env.ARXIV_CACHE_ROOT = root
  process.env.ARXIV_PDFTEX_ROOT = path.join(root,'no-tex')
  process.env.DEEPSEEK_API_KEY = 'offline-checkpoint'
  process.env.DEEPSEEK_MODEL = 'deepseek-flash'
  const p = await import('../src/lib/paths')
  const { paperAction, getSegments, getState, activeJobCount, listPapers } = await import('../src/lib/pipeline')
  assert.equal(p.CACHE_ROOT,root)
  await fs.mkdir(path.join(root,'_settings'),{recursive:true})
  await fs.writeFile(path.join(root,'_settings/translation.json'),JSON.stringify({
    provider:'deepseek',model:'deepseek-flash',concurrency:1,
  }))
  const requests: number[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url,'https://api.deepseek.com/chat/completions')
    const n = Number(JSON.parse(String(init.body)).messages[1].content.match(/model (\d+)\.\s*$/)?.[1])
    assert.ok(n)
    requests.push(n)
    return Response.json({id:'next-'+n,usage:{prompt_tokens:9,completion_tokens:6},
      choices:[{message:{content:'我们研究模型 '+ n +' 的表现。'},finish_reason:'stop'}]})
  })
  async function wait() {
    for (let i = 0; i < 1600 && activeJobCount(); i++) await delay(5)
    assert.equal(activeJobCount(),0)
  }
  t.after(async () => {
    await wait()
    if (path.dirname(root) === temp && path.basename(root).startsWith('arxiv-paid-results-')) {
      await fs.rm(root,{ recursive:true, force:true, maxRetries:3 })
    }
  })
  async function crash(id: string, count: number, threshold: number) {
    await fs.mkdir(p.srcDir(id),{recursive:true})
    const text = ['\\documentclass{article}', '\\begin{document}',
      ...Array.from({length:count}, (_,i) => 'We study the performance of model '+(1+i)+'.'),
      '\\end{document}'].join('\n\n')
    await fs.writeFile(path.join(p.srcDir(id),'main.tex'),text)
    const before = JSON.parse(execFileSync(process.execPath,['--require','tsx/cjs','-e',child,id,String(threshold)],
      {windowsHide:true,encoding:'utf8',timeout:18000}))
    assert.equal(before.done,threshold)
    assert.equal(before.publicKeys.includes('recentTranslations'),false)
    assert.equal(activeJobCount(),0)
    return before
  }
  await t.test('单独改动最近译文或底稿时禁止把未核对的缓存带入续译', async () => {
    const id = '2503.61100'
    await crash(id, 4, 2)
    const before = requests.length
    const stable = await fs.readFile(p.statePath(id), 'utf8')
    const old = await fs.readFile(p.segmentsPath(id), 'utf8')
    const active = JSON.parse(stable)
    active.recentTranslations.rows[0].zhPayload = '改过的译文'
    await fs.writeFile(p.statePath(id), JSON.stringify(active))
    await assert.rejects(paperAction(id, 'resume', active.updatedAt), /断点/)
    assert.equal(await fs.readFile(p.segmentsPath(id), 'utf8'), old)
    await fs.writeFile(p.statePath(id), stable)
    const changed = JSON.parse(old)
    changed[0].payload = 'Another sentence of the same paper.'
    await fs.writeFile(p.segmentsPath(id), JSON.stringify(changed))
    await assert.rejects(paperAction(id, 'resume', active.updatedAt), /断点/)
    assert.equal(await fs.readFile(p.statePath(id), 'utf8'), stable)
    assert.equal(requests.length, before)
  })

  await t.test('恢复时已经合并段落但尚未更新状态，再次打开仍能无损继续', async t => {
    const id = '2503.61101'
    const before = requests.length
    await crash(id, 4, 3)
    const interrupted = (await getState(id))!
    const rename = fs.rename.bind(fs)
    let stopped = false
    const method = t.mock.method(fs, 'rename', async (from: string, to: string) => {
      if (!stopped && to === p.statePath(id) && !(JSON.parse(await fs.readFile(from,'utf8'))).recentTranslations) {
        stopped = true
        throw Object.assign(new Error('模拟写入中断'), { code: 'ENOSPC' })
      }
      return rename(from,to)
    })
    await assert.rejects(paperAction(id,'resume',interrupted.updatedAt), /模拟写入中断/)
    method.mock.restore()
    const disk: Segment[] = JSON.parse(await fs.readFile(p.segmentsPath(id), 'utf8'))
    assert.equal(disk.filter(r => r.status === 'done').length,3)
    assert.deepEqual(await getSegments(id),disk)
    assert.equal(requests.length,before)
    await paperAction(id,'resume',interrupted.updatedAt)
    await wait()
    assert.deepEqual(requests.slice(before),[4])
    assert.equal((await getState(id))?.usage?.requests,4)
  })

  for(const threshold of [1, 32, 35]){
    await t.test('在报告完成第 '+threshold+' 段时退出，继续只发后续两段', async () => {
      const id='2503.'+(61230+threshold)
      const count=threshold+2
      await crash(id,count,threshold)
      const start=requests.length
      const state=(await getState(id))!
      assert.equal(state.stage,'paused')
      assert.equal(state.segmentDone,threshold)
      assert.deepEqual(state.usage,{requests:threshold,promptTokens:9*threshold,completionTokens:6*threshold})
      const listed=(await listPapers()).find(s=>s.id===id)!
      assert.equal(listed.segmentDone,threshold)
      for(const s of [state,listed]){
        assert.doesNotMatch(JSON.stringify(s),/recentTranslations|offline-checkpoint|我们研究模型/)
      }
      const rows=await getSegments(id)
      assert.equal(rows.length,count)
      assert.equal(rows.filter(r=>r.status==='done'&&r.zhPayload).length,threshold)
      assert.ok(rows.slice(0,threshold).every((r,i)=>r.zhPayload==='我们研究模型 '+(i+1)+' 的表现。'))
      await paperAction(id,'resume',state.updatedAt)
      await wait()
      const done=(await getState(id))!
      assert.equal(done.stage,'degraded',done.error?.message)
      assert.deepEqual(requests.slice(start),[threshold+1,threshold+2])
      assert.deepEqual(done.usage,{requests:count,promptTokens:9*count,completionTokens:6*count})
      const raw=JSON.parse(await fs.readFile(p.statePath(id),'utf8')) as PaperState
      assert.equal('recentTranslations' in raw,false)
      assert.deepEqual(JSON.parse(await fs.readFile(p.segmentsPath(id),'utf8')),await getSegments(id))
    })
  }
})
