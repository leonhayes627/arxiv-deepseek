import assert from 'node:assert/strict'
import test from 'node:test'
import { printRow, readerTitles, reflowDisplay } from '../src/components/reader-print'
import type { ReaderSegment } from '../src/components/reader-state'
import { renderFormula } from '../src/lib/latex/render-math'
import { authorNames } from '../src/lib/labels'

const raw = String.raw
const title: ReaderSegment = { id: 1, status: 'done', kind: 'title',
  en: 'A corrected manuscript heading', zh: '已校对的中文题名', reviewed: true }

test('题名以同一篇的人工校订为准，保留另一个实质题名和未译提示', () => {
  const old = { title: title.en, titleZh: '旧中文题名' }
  const corrected = readerTitles(old, [title])
  assert.equal(corrected.zh, title.zh)
  assert.equal(printRow(title, false, corrected), 'repeat-title')
  const separate = readerTitles({ ...old, title: 'Conference proceedings' }, [title])
  assert.equal(separate.en, 'Conference proceedings')
  assert.equal(separate.zh, old.titleZh)
  assert.equal(printRow(title, false, separate), undefined)
  const fromContent = readerTitles({}, [title])
  assert.equal(fromContent.en, title.en)
  assert.equal(fromContent.zh, title.zh)
  assert.equal(printRow({ ...title, status: 'pending', zh: null }, true, fromContent), undefined)
  assert.equal(printRow(title, false), undefined)
  const authors = ['Anna', 'Bo', '胡华', 'Jan', 'Paul', 'Lee', 'Marie']
  assert.equal(authorNames(authors, Infinity), authors.join('、'))
  assert.equal(authorNames(authors), 'Anna、Bo、胡华、Jan、Paul 等')
})

const terms = Array.from({ length: 36 }, (_, i) => raw`(x_{` + i + raw`}^{+}-b_{j+1})`).join(' + ')
const unwrap = (text: string) => text.replaceAll(raw`\begin{gathered}`, '')
  .replaceAll(raw`\end{gathered}`, '').replaceAll(raw`{}\\`, '')

test('打印分式和根式只在顶层二元加号后折行，保留负号、正负号、指数与各级上下标', () => {
  for (const expression of [
    raw`\frac{-x_0+` + terms + raw`\pm\varepsilon}{1+\sum_{k=1}^m x_k}`,
    raw`\sqrt{+a+1e+3+x^++` + terms + raw`\mp\delta}`,
    raw`F=\dfrac{1}{` + terms + '}.',
  ]) {
    assert.equal(reflowDisplay(expression, .8, 1), undefined)
    const parts = reflowDisplay(expression, .18, 1)!
    assert.equal(parts.length, 1)
    const result = parts[0].tex
    assert.ok(result.includes(raw`+{}\\`))
    assert.ok(!result.includes(raw`e+{}\\`))
    assert.ok(!result.includes(raw`^+{}\\`))
    assert.equal(unwrap(result), expression)
    assert.doesNotThrow(() => renderFormula(result, true))
  }
})

function environment(name: string, body: string) {
  return '\\begin{' + name + '}' + body + '\\end{' + name + '}'
}

test('矩阵按原行列顺序排出每个单元，末行和末列不足一组也标注完整范围', () => {
  const a = Array.from({ length: 17 }, (_, i) =>
    Array.from({ length: 29 }, (_, j) => (j % 2 ? '-' : '') + 'X_{' + (i + 1) + ',' + (j + 1) + '}'))
  const tex = environment('bmatrix', a.map(line => line.join('&')).join('\\\\'))
  const parts = reflowDisplay(tex, .4, .4)!
  assert.ok(parts.length > 2)
  const result = a.map(line => line.map(() => ''))
  for (const part of parts) {
    assert.match(part.caption!, /同一 17 × 29 矩阵/)
    const [, , firstRow, lastRow, firstCol, lastCol] = part.caption!.match(/\d+/g)!.map(Number)
    const lines = part.tex.slice(raw`\begin{bmatrix}`.length, -raw`\end{bmatrix}`.length).split('\\\\')
    assert.equal(lines.length, lastRow - firstRow + 1)
    for (const [i, line] of lines.entries()) {
      const cells = line.split('&')
      assert.equal(cells.length, lastCol - firstCol + 1)
      for (const [j, value] of cells.entries()) {
        assert.equal(result[firstRow - 1 + i][firstCol - 1 + j], '')
        result[firstRow - 1 + i][firstCol - 1 + j] = value
      }
    }
    assert.doesNotThrow(() => renderFormula(part.tex, true))
  }
  assert.deepEqual(result, a)
})

test('单组 aligned 保留每一条原公式，在作者已有换行处续排并标注同一公式', () => {
  const rows = Array.from({ length: 126 }, (_, i) => 'g_{' + i + '}&=-x_{' + i + '}^2+1')
  const parts = reflowDisplay(environment('aligned', rows.join('\\\\')), 1, .31)!
  assert.ok(parts.length >= 2)
  assert.deepEqual(parts.flatMap(part => {
    assert.match(part.caption!, /同一公式.*共 126 行/)
    return part.tex.slice(raw`\begin{aligned}`.length, -raw`\end{aligned}`.length).split('\\\\')
  }), rows)
})

test('复杂环境、编号、间距命令和不完整语法不重排，避免改写原式或矩阵结构', () => {
  for (const tex of [
    raw`\frac{a+b+c+d+e}{g}\tag{A.5}`,
    raw`\frac{a+b+c+d+e}{g}\label{eq:total}`,
    raw`\sqrt{\begin{matrix}a&b\\c&d\end{matrix}+x+y+z+t}`,
    raw`\frac{a+b+c+d\\e}{g}`,
    raw`\frac{a+b+c+d+e}{g`,
    raw`\begin{aligned}x&=1&y&=-1\\u&=2&v&=-2\end{aligned}`,
    raw`\begin{aligned}x&=1\\[3pt]y&=-1\end{aligned}`,
    raw`\begin{aligned}x&=1\\y&=-1\tag{2}\end{aligned}`,
    raw`\begin{aligned}x&=1\\y&=-1\end{aligned}+a`,
    raw`\begin{bmatrix}a&b\\c\end{bmatrix}`,
    raw`\begin{bmatrix}a&b\\c&\begin{matrix}x&y\\u&v\end{matrix}\end{bmatrix}`,
    raw`\begin{vmatrix}a&b\\c&d\end{vmatrix}`,
    raw`\begin{array}{rr}a&b\\c&d\end{array}`,
    raw`\begin{matrix}a&b\&x\\c&d\end{matrix}`,
  ]) assert.equal(reflowDisplay(tex, .3, .35), undefined, tex)
})
