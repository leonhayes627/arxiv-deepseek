import test from 'node:test'
import assert from 'node:assert/strict'
import { FootnoteCheck } from '../src/lib/latex/footnote-check'
import type { PageFrame } from '../src/lib/latex/layout-log'

function fixture(y = 700, note = true, floats: PageFrame['floats'] = [], offset = 0) {
  const width = 612, height = 792, pt = 72.27 / 72
  const check = new FootnoteCheck({
    paperWidth: width * pt, paperHeight: height * pt, column: 468, gap: 10,
    left: 72, top: 72, right: 540, bottom: 720, floats,
  })
  const page = Buffer.alloc(width * height, 255)
  if (y > 0) page.fill(32, y * width + 72 + offset, y * width + 259 + offset)
  const body = '<word xMin="72" yMin="694.8" xMax="241.4" yMax="704.8">正文末行内容</word>'
  const foot = '<word xMin="82.2" yMin="702.6" xMax="85.8" yMax="708.6">3</word>' +
    '<word xMin="86.3" yMin="703.9" xMax="104.2" yMax="711.8">LRA</word>'
  check.text(body + (note ? foot : ''))
  check.raster(page, width, height)
  return check.collision()
}

test('脚注分隔线穿过正文时，即使上下文字框重叠很少也能发现', () => {
  assert.equal(fixture(), true)
  assert.equal(fixture(698), true)
})

test('未画出的线、另一栏的线、图内横线和正常行下的分隔线不提示', () => {
  assert.equal(fixture(0), false)
  assert.equal(fixture(700, true, [], 260), false)
  assert.equal(fixture(700, true, [{ left: 50, top: 560, right: 460, bottom: 715 }]), false)
  assert.equal(fixture(700, false), false)
  assert.equal(fixture(709), false)
})
