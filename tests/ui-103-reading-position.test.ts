import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { readerPosition, restoreReaderPosition, type ReaderSegment } from '../src/components/reader-state'
import { readerPrintRequest } from '../src/components/reader-print'

function replace(t: TestContext, key: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { value, configurable: true })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, key, previous)
    else Reflect.deleteProperty(globalThis, key)
  })
}

test('等待字体时只打印一次，视图更换或卸载后不能打印另一篇，旧回调不能撤销新请求', async () => {
  const job = readerPrintRequest()
  const printed: string[] = []
  const first = Promise.withResolvers<void>()
  const stale = job.start(first.promise, () => printed.push('old'))
  await job.start(Promise.resolve(), () => printed.push('duplicate'))
  job.cancel()
  const next = Promise.withResolvers<void>()
  const pending = job.start(next.promise, () => printed.push('current'))
  first.resolve()
  await stale
  await job.start(Promise.resolve(), () => printed.push('duplicate'))
  assert.equal(printed.length, 0)
  next.resolve()
  await pending
  assert.deepEqual(printed, ['current'])
  const leaving = job.start(Promise.resolve(), () => printed.push('unmounted'))
  job.cancel()
  await leaving
  assert.deepEqual(printed, ['current'])
})

test('双语上下排列切到中文时按段内位置定位，拒绝错配的重排编号、失效目标和其他论文', t => {
  const earlier = { id: 7, en: 'Earlier.', zh: '上一节。', kind: 'heading', status: 'done' } as ReaderSegment
  const current: ReaderSegment = { ...earlier, id: 450, en: 'Current.', zh: '当前节。' }
  const rows = [earlier, current]
  const movements: number[] = []
  let barTop = 68, height = 100, attached = true, stacked = true
  const cell = {
    id: 'seg-450',
    getBoundingClientRect: () => stacked ? { top: 230, bottom: 330 } : { top: 1200, bottom: 1280 },
    get previousElementSibling() { return stacked ? { getBoundingClientRect: () => ({ top: 80, bottom: 230 }) } : null },
  }
  const start = { getBoundingClientRect: () => ({ top: -90, bottom: -20 }) }
  const reader = { contains: () => attached, getBoundingClientRect: () => ({ left: 45, width: 750 }) }
  const toolbar = {
    getBoundingClientRect: () => ({ top: barTop, height, bottom: barTop + height }),
    parentElement: { contains: () => attached, querySelector: () => reader },
  } as unknown as HTMLElement
  replace(t, 'getComputedStyle', () => ({ top: '68px' }))
  replace(t, 'window', { innerHeight: 480, scrollBy: ({ top }: { top: number }) => movements.push(top) })
  replace(t, 'document', {
    elementFromPoint: (x: number, y: number) => {
      assert.equal(x, 495)
      assert.equal(y, 180)
      return { closest: () => ({ querySelector: () => cell }) }
    },
    getElementById: (key: string) => key === 'seg-450' ? cell : key === 'seg-7' ? start : undefined,
  })
  const saved = readerPosition(toolbar, rows)
  assert.deepEqual(saved, { id: 450, en: current.en, fraction: 0.4 })
  stacked = false
  height = 65
  restoreReaderPosition(toolbar, rows, saved!)
  assert.deepEqual(movements, [1200 + 0.4 * 80 - 68 - 65 - 12])
  restoreReaderPosition(toolbar, [{ ...current, en: 'A rescan assigned a different heading.' }], saved!)
  restoreReaderPosition(toolbar, [earlier], saved!)
  attached = false
  restoreReaderPosition(toolbar, rows, saved!)
  assert.equal(movements.length, 1)
  attached = true
  restoreReaderPosition(toolbar, rows, 'first')
  assert.equal(movements[1], -90 - 68 - 65 - 12)
  barTop = 200
  assert.equal(readerPosition(toolbar, rows), undefined)
  assert.equal(readerPosition(null, rows), undefined)
})
