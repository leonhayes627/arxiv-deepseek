import assert from 'node:assert/strict'
import test from 'node:test'
import { referenceOrder } from '../src/lib/translation-markers'
import { translateOne } from '../src/lib/translate'
import { correctedRows } from '../src/lib/corrections'
import { restorePayload } from '../src/lib/latex/restore'
import type { ProtectedToken, Segment } from '../src/lib/types'

const t = (raw: string, kind: ProtectedToken['kind'] = 'cmd'): ProtectedToken => ({raw,kind,display:''})
const thin = t('\\,'), percent = t('\\%')
const speed = [t('$\\sim$', 'math'),thin,thin]
const src = 'Processing one frame takes ⟦0⟧2.5⟦1⟧ms on a single 16⟦2⟧GB card.'
const zh = '在单张 16⟦2⟧GB 显卡上，处理一帧耗时 ⟦0⟧2.5⟦1⟧ms。'

function example(payload: string, tokens: ProtectedToken[]): Segment {
  const origLatex = restorePayload(payload,tokens).latex!
  return {id:0,file:'test.tex',start:0,end:origLatex.length,kind:'para',tokens,
    line:1,payload,origLatex,status:'fallback',attempts:0}
}
const testReply = (s: Segment, text: string) => translateOne(s,{},async () => text,new AbortController().signal)

test('a complete time and hardware measurement may move together but may not trade values, qualifiers or units',async () => {
  const row = example(src,speed)
  const answer = await testReply(row,zh)
  assert.ok(answer.ok,answer.reason)
  assert.equal(row.attempts,1)
  assert.equal(answer.text,'在单张 16\\,GB 显卡上，处理一帧耗时 $\\sim$2.5\\,ms。')
  assert.equal(correctedRows([row],[{id:0,text:zh}])[0].zhLatex,answer.text)
  for (const bad of [zh.replace('2.5','2.50'),zh.replace('GB','Gb'),zh.replace('16','-16'),
    zh.replace('ms','ms/frame'),zh.replace('⟦0⟧',''),zh.replace('⟦0⟧','').replace('16','⟦0⟧16'),
    zh.replace('2.5','16').replace('16','2.5'),zh.replace('显卡上，','显卡上。'),zh.replace('⟦2⟧','⟦1⟧')]) {
    assert.equal(referenceOrder(src,bad,speed),false,bad)
    assert.throws(()=>correctedRows([row],[{id:0,text:bad}]),bad)
  }
  for (const symbol of ['$-$','$<$','$x$','$\\geq$']) {
    assert.equal(referenceOrder(src,zh,[t(symbol,'math'),thin,thin]),false,symbol)
  }
  assert.equal(referenceOrder(src.replace('GB','ms'),zh.replace('GB','ms'),speed),false)
  assert.equal(referenceOrder(src.replace('⟦0⟧','⟦3⟧⟦0⟧'),zh.replace('16','⟦3⟧16'),[...speed,t('$<$','math')]),false)
  assert.equal(referenceOrder(src.replace(' on ','; on '),zh,speed),false)
  assert.equal(referenceOrder(src.replace(' on ',' if on '),zh,speed),false)
  assert.equal(referenceOrder('First 2⟦0⟧s on a 4⟦1⟧GB card.', '使用 4⟦1⟧GB 显卡耗时 2⟦0⟧s。',[thin,thin]),true)
})

test('complete uppercase system names retain their own citation and cannot jump over a formula', () => {
  const tokens = [t('\\cite{alpha}','cite'),t('\\cite{beta}','cite'),t('\\cite{gamma}','cite')]
  const original = 'We evaluate Core-5~⟦0⟧ on ALPHA~⟦1⟧ and SampleLab~⟦2⟧.'
  const good = '我们在 ALPHA~⟦1⟧ 和 SampleLab~⟦2⟧ 上评估 Core-5~⟦0⟧。'
  assert.ok(referenceOrder(original,good,tokens))
  for (const bad of [good.replace('ALPHA','DELTA'),good.replace('ALPHA','XALPHA'),good.replace('ALPHA','ALPHA ALPHA'),
    good.replace('⟦1⟧','⟦2⟧'),good.replace('ALPHA~⟦1⟧','⟦1⟧ALPHA')]) {
    assert.equal(referenceOrder(original,bad,tokens),false,bad)
  }
  assert.equal(referenceOrder(original,good,[tokens[0],t('$x$','math'),tokens[2]]),false)
})

test('the percent sign in a caption may follow intact ablation names only', () => {
  const minus = t('$-$','math')
  const tokens=[t('\\caption{'),percent,minus,minus,minus,t('}')]
  const original = '⟦0⟧Accuracy (⟦1⟧) after removing the mask (⟦2⟧Mask), color (⟦3⟧RGB), and depth (⟦4⟧Depth).⟦5⟧'
  const good = '⟦0⟧依次移除掩码（⟦2⟧Mask）、颜色（⟦3⟧RGB）和深度（⟦4⟧Depth）后的准确率（⟦1⟧）。⟦5⟧'
  assert.ok(referenceOrder(original,good,tokens))
  for(const bad of [good.replace('RGB','10'),good.replace('Mask','Masks'),good.replace('（⟦1⟧）','10⟦1⟧'),
    good.replace('（⟦4⟧Depth）','Depth⟦4⟧'),good.replace('⟦3⟧RGB','⟦4⟧RGB')]) {
    assert.equal(referenceOrder(original,bad,tokens),false,bad)
  }
  assert.equal(referenceOrder(original,good,[t('\\textbf{'), ...tokens.slice(1)]),false)
  assert.equal(referenceOrder(original,good,[...tokens.slice(0,2),t('$x$','math'),...tokens.slice(3)]),false)
})

test('a literal function call can precede its exact rate, not code with altered arguments or a different rate', () => {
  const tokens = [percent,t('\\texttt{'),t('}'),percent]
  const original = '73.2⟦0⟧ of its ⟦1⟧send("ok")⟦2⟧ calls are accepted, compared to 65⟦3⟧ previously.'
  const good = '其 ⟦1⟧send("ok")⟦2⟧ 调用中有 73.2⟦0⟧ 被接受，此前为 65⟦3⟧。'
  assert.ok(referenceOrder(original,good,tokens))
  for (const bad of [good.replace('73.2','75'),good.replace('ok','error'),good.replace('send','read'),
    good.replace('调用中有','调用中没有'),good.replace('调用中有','调用。该值为'),good.replace('⟦3⟧','⟦0⟧')]) {
    assert.equal(referenceOrder(original,bad,tokens),false,bad)
  }
  assert.equal(referenceOrder(original.replace('of its','during'),good,tokens),false)
})

test('retry lists only the missing sentence and its original marker IDs and still rejects duplicates', async () => {
  const start='We study the effects of temperature on sensor alignment during a series of measurements in a laboratory under tightly controlled conditions ⟦0⟧ and ⟦1⟧.'
  const rest='The validation team carries out another set of measurements with the same procedure in a remote test facility and records every observation for independent review.'
  const paragraph = start + ' We compare ⟦2⟧ and ⟦3⟧ against ⟦4⟧ using the recorded data. ' + rest
  const tokens=[t('$u$','math'),t('$v$','math'),t('$p$','math'),t('$q$','math'),t('$r$','math')]
  for (const pass of [true,false]) {
    const row=example(paragraph,tokens)
    const result=await translateOne(row,{},async ([,message])=>{
      const input=JSON.parse(message.content.split('按顺序翻译以下数组：')[1])
      const bad='利用记录的数据，我们将⟦2⟧和⟦3⟧与⟦3⟧进行比较。'
      if(row.attempts===1){
        assert.equal(input.length,3)
        return JSON.stringify(['我们在严格控制条件⟦0⟧与⟦1⟧的实验室中开展一系列测量，研究温度对传感器对齐的影响。',bad,
          '验证团队在远程测试设施按相同流程开展了另一组测量，并记录每次观测以供独立复核。'])
      }
      assert.equal(input.length,1)
      assert.ok(message.content.includes('第1项 ⟦2⟧ ⟦3⟧ ⟦4⟧'))
      assert.ok(!message.content.includes(start))
      return JSON.stringify([pass?'我们利用记录的数据将⟦2⟧和⟦3⟧与⟦4⟧进行比较。':bad])
    },new AbortController().signal)
    assert.equal(row.attempts,2)
    assert.equal(result.ok,pass,result.reason)
  }
})
