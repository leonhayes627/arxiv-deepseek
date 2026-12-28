import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'
import { readDraftFile } from '../src/components/CorrectionDialog'
import { keepDialogOpen } from '../src/components/paper-session'
import { draftSizeLimit, writeDraft } from '../src/lib/correction-draft'

const id = 'pdf-hep-th/9901001v3'
const row = { id: 0, text: '试验结果。', original: 'Result.', position: 1, sourceTag: '3'.repeat(64) }
const draft = writeDraft(id, '2026-02-01T05:00:00Z', [row])
const slowFile = (text: Promise<string>) => Object.assign(new Blob([]), { text: () => text })

test('本地草稿读取保留 UTF-8 和版本校验，超出文件限制时不触发读取', async () => {
  const signal = new AbortController().signal
  assert.deepEqual(await readDraftFile(id, new Blob([draft]), signal),
    [{ id: row.id, text: row.text, sourceTag: row.sourceTag }])
  await assert.rejects(readDraftFile('hep-th/9901001v3', new Blob([draft]), signal), /不匹配/)
  let read = false
  const large = Object.assign(new Blob([new Uint8Array(draftSizeLimit + 1)]), {
    text: async () => { read = true; return draft },
  })
  await assert.rejects(readDraftFile(id, large, signal), /4 MB/)
  assert.equal(read, false)
})

test('本地文件超时或取消后不处理晚到内容，可重新打开合法草稿，读取异常不暴露原生路径', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const network = t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected request'))
  const loaded: string[] = []
  for (const cancel of [false, true]) {
    const controller = new AbortController()
    const later = Promise.withResolvers<string>()
    const pending = readDraftFile(id, slowFile(later.promise), controller.signal)
      .then(rows => loaded.push(rows[0].text))
    if (cancel) controller.abort()
    else t.mock.timers.tick(60_000)
    await assert.rejects(pending, cancel ? { name: 'AbortError' } : /读取草稿超时/)
    later.resolve(draft)
    await flush()
    assert.deepEqual(loaded, [])
  }
  const signal = new AbortController().signal
  const failed = slowFile(Promise.reject(new DOMException('private-marker', 'NotReadableError')))
  await assert.rejects(readDraftFile(id, failed, signal), err => {
    assert.match(String(err), /无法读取草稿/)
    assert.doesNotMatch(String(err), /private-marker/)
    return true
  })
  assert.equal((await readDraftFile(id, new Blob([draft]), signal))[0].text, row.text)
  assert.equal(network.mock.callCount(), 0)
})

test('非可取消 Esc 只恢复原窗口一次，保留焦点和滚动，卸载、切换或已打开时不重新弹出', () => {
  for (const mode of ['kept', 'detached', 'replaced', 'unmounted', 'open']) {
    let calls = 0, focused = 0
    const field = { focus: (options: object) => { assert.deepEqual(options, { preventScroll: true }); focused++ } }
    const dialog = Object.assign(new EventTarget(), {
      ownerDocument: { activeElement: field }, scrollTop: 250, open: mode === 'open',
      contains: (value: unknown) => value === field, isConnected: mode !== 'detached',
      showModal() { calls++ },
    }) as unknown as HTMLDialogElement
    const owner: { current: HTMLDialogElement | null } = { current: dialog }
    keepDialogOpen(dialog, owner)
    if (mode === 'unmounted') owner.current = null
    if (mode === 'replaced') owner.current = new EventTarget() as HTMLDialogElement
    dialog.scrollTop = 0
    dialog.dispatchEvent(new Event('close'))
    assert.equal(calls, mode === 'kept' ? 1 : 0)
    assert.equal(focused, calls)
    assert.equal(dialog.scrollTop, calls ? 250 : 0)
    // This second close is deliberate. No permanent reopen handler remains.
    dialog.dispatchEvent(new Event('close'))
    assert.equal(calls, mode === 'kept' ? 1 : 0)
  }
})
