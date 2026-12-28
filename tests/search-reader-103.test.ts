import assert from 'node:assert/strict'
import test from 'node:test'
import { matchOffset, nextMatch, originalPosition, searchable } from '../src/components/reader-search'

const tex = String.raw

test('一千多段内连续前后查找，按当前阅读顺序跳转并在两端循环', () => {
  const rows = Array.from({ length: 1660 }, (_, i) => ({
    id: 2000 + i * 3, en: [0, 511, 1207, 1659].includes(i) ? 'EndingNeedle' : 'Other text',
  }))
  const needle = searchable('ｅｎｄｉｎｇｎｅｅｄｌｅ')
  const hits = rows.flatMap((row, i) => searchable(row.en).includes(needle) ? [i] : [])
  let cursor = 0
  const move = (back: boolean) => {
    cursor = nextMatch(hits, cursor, back)!
    return cursor
  }
  assert.deepEqual([move(false), move(false), move(false)], [511, 1207, 1659])
  assert.equal(rows[cursor].id, 6977)
  assert.deepEqual([move(false), move(true), move(true)], [0, 1659, 1207])
  assert.equal(nextMatch(hits, 881, true), 511)
  assert.equal(nextMatch(hits, 881, false), 1207)
  assert.equal(nextMatch([511], 511, true), 511)
  assert.equal(nextMatch([], 511, false), undefined)
})

test('长摘要中的全角字符、连字、换行或表情不引起定位偏移', () => {
  const prefix = '  \t中英文  ﬁ  ＡＢＣ 😀 \r\n'.repeat(320)
  const body = prefix + 'Ｅｎｄｉｎｇ    Needle 之后'
  assert.equal(matchOffset(body, searchable('ending Needle')), prefix.length)
  assert.equal(matchOffset(body, 'needle'), body.indexOf('Needle'))
  assert.equal(matchOffset(body, '😀'), body.indexOf('😀'))
  assert.equal(matchOffset('After ﬃ ligature', 'fi'), 6)
  assert.equal(matchOffset(body, 'missing'), -1)
  assert.equal(matchOffset(body, ''), -1)
})

test('搜索跨越数学边界时定位到首字符，转义美元和多种定界符不影响后续公式', () => {
  const value = tex`An escaped \$5 and $x$ precede \(\alpha\), $$b=1$$ and \[z=2\]. End.`
  assert.deepEqual(originalPosition(value, '$5'), { index: 0, offset: 'An escaped '.length })
  assert.deepEqual(originalPosition(value, 'and $x$'), { index: 0, offset: 'An escaped $5 '.length })
  assert.deepEqual(originalPosition(value, '$x$'), { index: 1 })
  assert.deepEqual(originalPosition(value, tex`\alpha`), { index: 3 })
  assert.deepEqual(originalPosition(value, tex`$$b=1$$`), { index: 5 })
  assert.deepEqual(originalPosition(value, tex`\[z=2\]`), { index: 7 })
  assert.deepEqual(originalPosition(value, 'end.'), { index: 8, offset: 2 })
  assert.equal(originalPosition(value, 'absent'), undefined)
})
