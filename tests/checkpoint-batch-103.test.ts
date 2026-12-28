import { test } from 'node:test'
import assert from 'node:assert/strict'
import { progressWriter, recoveredRows, type RecentTranslations } from '../src/lib/translation-progress'
import type { Segment } from '../src/lib/types'

function paper(count: number) {
  return Array.from({length: count}, (_, i):Segment => ({
    id: count-i, kind: 'para', file: 'main.tex', line: i+1, start: i*50, end:i*50+4, attempts:0,
    payload:'Test', origLatex:'Test', tokens:[], status:'pending',
  }))
}
function accept(row: Segment) {
  Object.assign(row,{status:'done',zhText:'完成 '+row.id,zhPayload:'完成 '+row.id,zhLatex:'完成 '+row.id,attempts:1})
  return row
}

test('并发请求在同一轮返回时合并保存，不让先完成的进度遮住其他已完成段落',async()=>{
  const input=paper(12)
  const disk=structuredClone(input)
  const reports:number[]=[]
  const writer=progressWriter('sample',input,async(done,delta)=>{
    assert.ok(delta)
    const read=recoveredRows('sample',disk,delta)
    assert.equal(read.filter(r=>r.zhPayload).length,done)
    reports.push(done)
  },async(copy)=>{assert.fail('不应过早写入整篇，共 '+copy.length+' 行')})
  await writer.update(0,input.length)
  await Promise.all([3,0,2,1,7,4,5,6].map((n,i)=>writer.update(i+1,12,[accept(input[n])])))
  assert.deepEqual(reports,[8])
})

test('在上一个断点写入期间完成的组不能被状态覆盖，整篇替换前后均可读回',async()=>{
  const input=paper(42)
  let disk=structuredClone(input)
  const snapshots:RecentTranslations[]=[]
  const started=Promise.withResolvers<void>()
  const release=Promise.withResolvers<void>()
  const writer=progressWriter('sample',input,async(done,delta)=>{
    assert.ok(delta)
    snapshots.push(structuredClone(delta))
    if(done===2){started.resolve(); await release.promise}
    assert.equal(recoveredRows('sample',disk,delta).filter(r=>r.zhPayload).length,done)
  },async(rows)=>{
    const last=snapshots.at(-1)!
    assert.deepEqual(recoveredRows('sample',disk,last),rows)
    disk=structuredClone(rows)
    assert.deepEqual(recoveredRows('sample',disk,last),rows)
  })
  const first=writer.update(2,42,input.slice(0,2).map(accept))
  await started.promise
  const more=[5,8,32].map((n,i)=>writer.update(n,42,input.slice([2,5,8][i],n).map(accept)))
  release.resolve()
  await Promise.all([first,...more])
  assert.deepEqual(snapshots.map(x=>x.rows.length),[2,32])
  assert.equal(disk.filter(r=>r.zhPayload).length,32)
  await writer.update(34,42,input.slice(32,34).map(accept))
  await writer.finish()
  assert.equal(disk.filter(r=>r.zhPayload).length,34)
  assert.equal(snapshots.at(-1)?.rows.length,2)
})

test('只有分句用量更新时保留并发提交的行，整批合并前后均可恢复', async () => {
  const input = paper(40)
  let disk = structuredClone(input)
  const counts: number[] = []
  const writer = progressWriter('local', input, async (done, changed) => {
    const view = changed ? recoveredRows('local', disk, changed) : disk
    assert.equal(view.filter(r => r.zhPayload).length, done)
    counts.push(done)
  }, async rows => { disk = structuredClone(rows) })
  await writer.checkpointUsage()
  await Promise.all([writer.update(1, 40, [accept(input[0])]), writer.checkpointUsage()])
  await Promise.all([writer.update(32, 40, input.slice(1, 32).map(accept)), writer.checkpointUsage()])
  await writer.finish()
  assert.deepEqual(counts, [0, 1, 1, 32, 32])
  assert.equal(disk.filter(r => r.zhPayload).length, 32)
})
