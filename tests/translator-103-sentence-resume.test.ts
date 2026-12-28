import assert from 'node:assert/strict'
import test from 'node:test'
import { TranslationError } from '../src/lib/deepseek'
import type { SentenceProgress } from '../src/lib/sentence-progress'
import { translateSegments, type TranslateOptions } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

const sentences = [
  'The study includes 2M training images and 8M testing images for evaluating the robot under different lighting conditions.',
  'The model has 5M parameters and can classify unseen textures in outdoor environments without any additional training.',
  'We collect 3M samples across 18 locations during 4 consecutive months and manually verify a randomly selected portion.',
]
const good = [
  '本研究用⟦1⟧张测试图像和⟦0⟧张训练图像评估机器人在不同光照条件下的表现。',
  '模型有⟦2⟧个参数，无需额外训练即可对室外环境中未见过的纹理分类。',
  '我们连续⟦5⟧个月在⟦4⟧个地点采集⟦3⟧个样本，并随机抽取一部分进行人工核验。',
]
const tooBrief = ['⟦0⟧训练图像、⟦1⟧测试图像。', '模型有⟦2⟧参数，可用于分类。', '⟦3⟧个样本⟦4⟧地⟦5⟧个月。']
function paragraph(id = 1, payload = sentences.join(' ')): Segment {
  return { id, file: 'local.tex', line: 1, start: 0, end: payload.length, payload, kind: 'para',
    tokens: [], status: 'pending', attempts: 0, enText: payload, origLatex: payload }
}

type Values = (string | null)[]
class Memory implements SentenceProgress {
  record?: { id: number; scope: string; values: Values }
  events: string[] = []
  has(seg: Segment) { return this.record?.id === seg.id }
  get(seg: Segment, scope: string) {
    assert.equal(this.record?.id, seg.id)
    this.events.push('read')
    return this.record?.scope === scope ? this.record.values.slice() : undefined
  }
  async save(seg: Segment, scope: string, values: readonly (string | null)[]) {
    assert.ok(values.includes(null) && values.some(x => x))
    await new Promise<void>(resolve => setImmediate(resolve))
    this.record = { id: seg.id, scope, values: values.slice() }
    this.events.push('saved')
  }
  async clear(seg: Segment) {
    assert.equal(this.record?.id, seg.id)
    this.record = undefined
    this.events.push('cleared')
  }
}

const request = (text: string): string[] => JSON.parse(text.split('按顺序翻译以下数组：')[1])
const interrupted = new TranslationError('TIMEOUT', '模拟超时')
const work = (store: Memory, rows: Segment[], complete: NonNullable<TranslateOptions['complete']>,
  options: Partial<TranslateOptions> = {}) => translateSegments(rows, { sentenceProgress: store, context: {},
  complete, concurrency: 1, ...options })

async function interrupt(store: Memory, values: Values, rows = [paragraph()]) {
  await assert.rejects(work(store, rows, async ([system, user]) => {
    if (rows[0].attempts === 1) {
      assert.equal(request(user.content).length, values.length)
      return JSON.stringify(values)
    }
    assert.deepEqual(store.record?.values, values)
    const [, originalSystem, originalUser] = JSON.parse(store.record!.scope)
    assert.ok(originalSystem.includes('含 ' + values.length + ' 项'))
    assert.equal(request(originalUser).length, values.length)
    assert.notEqual(originalSystem, system.content)
    assert.equal(request(user.content).length, values.filter(v => v === null).length)
    throw interrupted
  }), e => e === interrupted)
  for (const row of rows) {
    assert.equal(row.status, 'pending')
    assert.equal(row.zhPayload, undefined)
  }
}

test('补译前先等待原始回复项保存，恢复只请求空缺，去重组完成落盘后再清理', async () => {
  const store = new Memory()
  const rows = () => [paragraph(), paragraph(2)]
  const before = rows()
  await interrupt(store, [good[0], null, good[2]], before)
  assert.deepEqual(before.map(r => r.attempts), [2, 0])
  const after = rows()
  await work(store, after, async ([, user]) => {
    assert.equal(request(user.content).length, 1)
    assert.match(request(user.content)[0], /^The model has ⟦2⟧ parameters/)
    return JSON.stringify([good[1]])
  }, { onProgress: async (_done, _total, group) => {
    if (!group) return
    assert.deepEqual(group.map(s => s.id), [1, 2])
    assert.ok(store.has(group[0]))
    store.events.push('committed')
  } })
  assert.deepEqual(store.events, ['saved', 'read', 'committed', 'cleared'])
  assert.deepEqual(after.map(r => r.attempts), [1, 0])
  assert.equal(after[1].zhLatex, after[0].zhLatex)
  assert.match(after[0].zhLatex!, /8M张测试图像和2M张训练图像.*5M个参数.*3M个样本/)
})

test('第二轮仍有错误只保留合格项，后续主动续译可继续用原下标', async () => {
  const store = new Memory(), first = paragraph()
  await work(store, [first], async () => JSON.stringify(first.attempts === 1 ? [good[0], '', '']
    : [good[1], good[2].replace('个样本', '小时')]))
  assert.equal(first.status, 'fallback')
  assert.equal(first.zhPayload, undefined)
  assert.equal(first.attempts, 2)
  assert.deepEqual(store.record?.values, [good[0], good[1], null])
  const next = paragraph()
  await work(store, [next], async ([, u]) => {
    assert.match(request(u.content)[0], /^We collect ⟦3⟧/)
    return JSON.stringify([good[2]])
  })
  assert.equal(next.status, 'done')
  assert.equal(next.attempts, 1)
  assert.deepEqual(store.events, ['saved', 'saved', 'read', 'cleared'])
})

test('恢复逐项重验，拒绝错误数值与标记，完整或错长的存档不能冒充已翻译整段', async () => {
  for (const invalid of [good[0].replace('测试', '训练'), good[0].replace('⟦1⟧', '⟦0⟧'), '原文已翻译完毕']) {
    const store = new Memory()
    await interrupt(store, [good[0], null, good[2]])
    store.record!.values[0] = invalid
    await work(store, [paragraph()], async ([, user]) => {
      assert.deepEqual(store.record?.values, [null, null, good[2]])
      assert.equal(request(user.content).length, 2)
      return JSON.stringify(good.slice(0, 2))
    })
    assert.deepEqual(store.events, ['saved', 'read', 'saved', 'cleared'])
  }
  for (const stale of [good, [good[0], null], [null, null, null]]) {
    const store = new Memory()
    await interrupt(store, [good[0], null, good[2]])
    store.record!.values = stale
    await work(store, [paragraph()], async ([, user]) => {
      assert.equal(store.record, undefined)
      assert.equal(request(user.content).length, 3)
      return JSON.stringify(good)
    })
  }
})

test('标题、术语或数值改变不能混用分句，整段交叉校验失败时先清理再重试', async () => {
  for (const change of ['title', 'glossary', 'source']) {
    const store = new Memory()
    await interrupt(store, [good[0], null, good[2]])
    const context = change === 'title' ? { title: 'New paper' } : change === 'glossary' ? { glossary: 'robot = 机器人' } : {}
    const row = paragraph()
    if (change === 'source') row.payload = row.payload.replace('2M', '9M')
    await work(store, [row], async ([, user]) => {
      assert.equal(store.record, undefined)
      assert.equal(request(user.content).length, 3)
      return JSON.stringify(good)
    }, { context })
    assert.equal(row.status, 'done')
    if (change === 'source') assert.match(row.zhLatex!, /9M张训练图像/)
  }
  const store = new Memory()
  await interrupt(store, [tooBrief[0], tooBrief[1], null])
  const lengths: number[] = []
  await work(store, [paragraph()], async ([, user]) => {
    lengths.push(request(user.content).length)
    if (lengths.length === 1) return JSON.stringify([tooBrief[2]])
    assert.equal(store.record, undefined)
    return JSON.stringify(good)
  })
  assert.deepEqual(lengths, [1, 3])
})

test('相同段号和正文中的宏解释改变了句界，旧断点不能按相同下标串入新句', async () => {
  const makeRow = (display: string) => {
    const seg = paragraph(1, sentences.join(' ') + ' ⟦0⟧ consistently outperforms the strongest baseline.')
    seg.tokens = [{ kind: 'cmd', raw: '\\method{}', display }]
    seg.origLatex = seg.payload.replace('⟦0⟧', '\\method{}')
    return seg
  }
  const store = new Memory()
  const tail = '⟦6⟧始终优于最强的基线方法。'
  await interrupt(store, [good[0], null, good[2] + tail], [makeRow('')])
  const current = makeRow('SampleNet')
  await work(store, [current], async ([, user]) => {
    assert.equal(store.record, undefined)
    assert.equal(request(user.content).length, 4)
    return JSON.stringify([...good, tail])
  })
  assert.equal(current.attempts, 1)
  assert.equal(current.status, 'done')
  assert.match(current.zhLatex!, /\\method\{\}始终优于最强的基线方法。$/)
})

test('保存失败、暂停和最终进度写失败不引发额外请求或提前清除有效断点', async () => {
  for (const failure of ['save', 'pause']) {
    const store = new Memory(), stop = new AbortController(), row = paragraph()
    const persist = store.save.bind(store)
    store.save = async (...args) => {
      if (failure === 'save') throw new Error('模拟写失败')
      await persist(...args)
      stop.abort(new TranslationError('PAUSED', '模拟暂停'))
    }
    await assert.rejects(work(store, [row], async () => JSON.stringify([good[0], null, good[2]]),
      { signal: stop.signal }), /模拟写失败|模拟暂停/)
    assert.equal(row.attempts, 1)
    assert.equal(row.zhPayload, undefined)
    if (failure === 'pause') assert.ok(store.has(row))
  }
  const store = new Memory(), row = paragraph()
  await interrupt(store, [good[0], null, good[2]])
  await assert.rejects(work(store, [row], async () => JSON.stringify([good[1]]), {
    onProgress: async (_done, _total, group) => { if (group) throw new Error('模拟进度写失败') },
  }), /模拟进度写失败/)
  assert.equal(row.attempts, 1)
  assert.ok(store.has(row))
})

test('普通长段仍先整段翻译，补译产生的断点恢复时再次检查重复句', async () => {
  const source = [
    'The model estimates optical signals from isolated markers captured during separate nighttime laboratory procedures.',
    'The model generates navigation trajectories before mobile robots approach complicated manufacturing environments.',
    'Independent researchers examined the reports and published the complete procedure together with anonymized observations for later verification.',
  ]
  const target = ['该模型根据独立夜间实验流程中采集的孤立标记来估算光学信号。',
    '该模型在移动机器人接近复杂制造环境之前生成导航轨迹。', '独立研究人员检查了报告并发表完整流程和匿名观测结果，以便日后核查。']
  for (const duplicate of [false, true]) {
    const store = new Memory(), row = paragraph(1, source.join(' '))
    await work(store, [row], async ([, user]) => {
      if (row.attempts === 1) {
        assert.ok(user.content.endsWith(row.payload))
        return '未完成'
      }
      assert.deepEqual(request(user.content), source)
      return JSON.stringify([target[0], target[1], null])
    })
    assert.equal(row.status, 'fallback')
    if (duplicate) store.record!.values[1] = target[0]
    const next = paragraph(1, row.payload)
    await work(store, [next], async ([, user]) => {
      if (duplicate) {
        assert.ok(user.content.endsWith(row.payload))
        assert.equal(store.record, undefined)
        return target.join('')
      }
      assert.deepEqual(request(user.content), [source[2]])
      return JSON.stringify([target[2]])
    })
    assert.equal(next.attempts, 1)
    assert.equal(next.zhPayload, target.join(''))
  }
})

test('并发服务故障发生在分句保存期间，不再启动下一轮收费请求', { timeout: 3000 }, async () => {
  const store = new Memory(), saved = Promise.withResolvers<void>()
  const persist = store.save.bind(store)
  store.save = async (...args) => {
    await persist(...args)
    saved.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  const rows = [paragraph(), paragraph(2, 'We evaluate the efficiency of this new method.')]
  await assert.rejects(work(store, rows, async ([, user]) => {
    if (user.content.includes('按顺序翻译以下数组：')) return JSON.stringify([good[0], null, good[2]])
    await saved.promise
    throw interrupted
  }, { concurrency: 2 }), e => e === interrupted)
  assert.deepEqual(rows.map(r => r.attempts), [1, 1])
  assert.deepEqual(store.record?.values, [good[0], null, good[2]])
})
