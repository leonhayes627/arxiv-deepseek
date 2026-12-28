import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareSegments } from '../src/lib/latex/segments'
import { compactContacts } from '../src/lib/translation-contacts'
import { needsTranslation } from '../src/lib/translation-selection'
import { translateOne, translateSegments } from '../src/lib/translate'
import type { Segment } from '../src/lib/types'

const signal = new AbortController().signal
const noCall = async () => assert.fail('本地保留项和旧译文不应调用模型')
function scan(content: string, cached: Segment[] = []) {
  const text = '\\documentclass{article}\n' + content + '\n\\begin{document}\n\\end{document}'
  return prepareSegments(new Map([['paper.tex', text]]), cached, { id: 'local' }, 'paper.tex').get('paper.tex')!
}
function footnote(body: string) {
  return scan('\\author{A Person\\thanks{' + body + '}}')[0]
}

test('纯邮箱脚注和标题原样回填，保留标签、普通正文和疑似地址的翻译资格', async () => {
  for (const address of ['reader@example.org', '\\texttt{reader\\_a+tag@dept.example.org}',
    '\\texttt{\\{reader, editor\\}@example.org}', '\\href{mailto:test@example.org}{test@example.org}',
    'a@example.org, b@example.org']) {
    const rows = [footnote(address), ...scan('\\title{' + address + '}')]
    assert.equal(rows.length, 2)
    await translateSegments(rows, { context: {}, complete: noCall })
    for (const row of rows) {
      assert.equal(row.zhLatex, address)
      assert.equal(row.attempts, 0)
      assert.equal(row.status, 'done')
    }
  }
  for (const text of ['Contact: a@example.org', 'a@example.org accepts requests.', 'mAP@0.50',
    'a@intranet', 'a..b@example.org', 'a@example.org/path', 'a@example.org and b@example.org',
    '\\{first, \\ref{team}\\}@example.org']) assert.ok(needsTranslation(footnote(text)), text)
})

test('地址可含转义字符、加号和共享后缀，提示与重试不发送原地址，前后句均保留', async () => {
  const a = '\\texttt{alias\\_a+copy@lab.example.org}'
  const b = '\\{team, chair\\}@example.org'
  const row = footnote('We welcome comments. Write to ' + a + ' or ' + b + '. Include your affiliation.')
  const extra = 'Context context@dept.example.org'
  const result = await translateOne(row, { previous: extra, section: extra, title: extra, abstract: extra }, async ([, user]) => {
    assert.doesNotMatch(user.content, /example\.org|alias|chair|team/)
    assert.match(user.content, /We welcome comments\. Write to ⟦0⟧⟦1⟧⟦2⟧ or ⟦3⟧\. Include your affiliation\./)
    return row.attempts === 1 ? '欢迎提出意见。请联系⟦0⟧⟦3⟧⟦2⟧或⟦1⟧。请注明所在单位。'
      : '欢迎提出意见。请联系⟦0⟧⟦1⟧⟦2⟧或⟦3⟧。请注明所在单位。'
  }, signal)
  assert.equal(row.attempts, 2)
  assert.equal(result.text, '欢迎提出意见。请联系' + a + '或' + b + '。请注明所在单位。', result.reason)
  for (const bad of ['联系⟦1⟧和⟦0⟧。', '联系⟦0⟧和⟦0⟧。', '联系⟦0⟧和⟦1⟧.com。', '联系xx⟦0⟧和⟦1⟧。',
    '联系⟦0⟧和⟦1⟧，抄送 extra@example.org。']) {
    const addresses = footnote('Contact a@example.org and b@example.org.')
    assert.equal((await translateOne(addresses, {}, async () => bad, signal)).ok, false, bad)
    assert.equal(addresses.attempts, 2)
  }
})

test('撇号、转义与共享域名均保留整个地址，不从残缺地址中提取后半段', async () => {
  for (const mail of ["o'brien@campus.example.org", 'lab!copy@example.org', 'a\\#b@example.org',
    'foo\\&bar@example.org', 'x\\$y@example.org', 'a\\%dept@example.org',
    "\\{o'brien, a\\#lab, foo\\&bar\\}@lab.example.org"]) {
    const row = footnote('Contact ' + mail + ' for details.')
    const result = await translateOne(row, {}, async ([, user]) => {
      assert.equal(user.content.split('待译片段：\n')[1], 'Contact ⟦0⟧ for details.')
      return '详情请联系⟦0⟧。'
    }, signal)
    assert.equal(result.text, '详情请联系' + mail + '。', result.reason)
    assert.equal(row.attempts, 1)
  }
  const base = footnote('Contact us for details.')
  const reduce = (payload: string) => compactContacts({ ...base, payload }, () => '[mail]')
  assert.equal(reduce("Contact 'person@example.org'."), "Contact '[mail]'.")
  for (const broken of ['name..part@lab.example.org', 'person@lab.example..org', 'name@lab.',
    'a'.repeat(60) + "'suffix@lab.example.org", '{a, b,@lab.example.org', 'x'.repeat(100_000) + '@dept.example.org',
    'a@' + 'lab.'.repeat(20_000), '{'.repeat(20_000) + 'a'.repeat(20_000) + '}@example.org']) {
    assert.ok(reduce(broken) === broken)
  }
})

const names = ['Ana Fox', 'Bea T Pine', 'Cara Moon', 'Dana Lee', 'Eva Lin', 'Faye Wu', 'Gina Reid',
  'Hana Gray', 'Ivy West', 'June Hill', 'Kara King', 'Lucy Brook']
const byline = names.map((name, i) => '\\mbox{' + name + (i % 2 ? '$^\\dag$' : '$^*$') + '}').join(', ')
const contact = '\\texttt{\\{ana,bea\\}@example.org}'
const note = '\\footnote{Authors listed in alphabetical order. Contributions in Appendix~\\ref{app}. ' +
  '\\newline Corresponding emails: ' + contact + '.} \\bf \\small '

test('有署名结构的长段保留姓名和上标，贡献及通信说明各自翻译，丢标记只补该句', async () => {
  for (const damaged of [false, true]) {
    const source = '\\begin{document}\n' + note + byline + '\n\nWe list additional experiments.\n\\end{document}'
    const rows = prepareSegments(new Map([['paper.tex', source]]), [], { id: 'local' }, 'paper.tex').get('paper.tex')!
    assert.equal(rows.length, 2)
    const third = '⟦2⟧ Corresponding emails: ⟦3⟧⟦4⟧⟦5⟧.⟦6⟧ ⟦7⟧ ⟦8⟧ ⟦9⟧'
    const reply = '⟦2⟧通信邮箱：⟦3⟧⟦4⟧⟦5⟧。⟦6⟧ ⟦7⟧ ⟦8⟧ ⟦9⟧'
    await translateSegments(rows, { context: {}, concurrency: 1, complete: async ([, user]) => {
      assert.doesNotMatch(user.content, /example\.org|Ana Fox|Bea T Pine|Lucy Brook/)
      if (user.content.includes('We list additional experiments.')) return '我们列出了补充实验。'
      const request = JSON.parse(user.content.split('按顺序翻译以下数组：')[1])
      if (rows[0].attempts === 2) {
        assert.deepEqual(request, [third])
        return JSON.stringify([reply])
      }
      assert.deepEqual(request, ['⟦0⟧Authors listed in alphabetical order.', 'Contributions in Appendix~⟦1⟧.', third])
      return JSON.stringify(['⟦0⟧作者按字母顺序排列。', '贡献说明见附录⟦1⟧。', damaged ? reply.replace('⟦9⟧', '') : reply])
    } })
    assert.equal(rows[0].attempts, damaged ? 2 : 1)
    assert.equal(rows[0].zhLatex, '\\footnote{作者按字母顺序排列。贡献说明见附录\\ref{app}。\\newline 通信邮箱：' +
      contact + '。} \\bf \\small ' + byline, rows[0].error)
    assert.equal(rows[1].zhLatex, '我们列出了补充实验。')
  }
})

test('不凭首字母大写认定署名，尊称、普通词、贡献描述和非上标公式均保留', () => {
  const reduce = (r: Segment) => compactContacts(r, () => '[signed]')
  const body = 'Authors: ' + byline
  for (const row of [footnote(body), ...scan('\\title{' + body + '}')]) assert.equal(reduce(row), 'Authors: [signed]')
  for (const sample of [body.replace('Authors:', 'Methods:'), body.replace('Bea T Pine', 'Open'),
    body.replace('Bea T Pine', 'Equal Contribution'), body.replace('Ana Fox', 'Prof Fox'),
    body.replace('$^*$', '$x+y$'), body.replace('Dana Lee', 'Dana Lee ran tests'), body + '. All contributed equally.']) {
    const row = footnote(sample)
    assert.equal(reduce(row), row.payload)
  }
  const plain: Segment = { ...footnote(body), kind: 'para' }
  assert.equal(reduce(plain), plain.payload)
})

test('再次扫描不会覆盖已有的机器稿和人工校对稿', async () => {
  const tex = '\\author{A Person\\thanks{Contact: ' + contact + '}}'
  for (const reviewed of [false, true]) {
    const [row] = scan(tex)
    row.status = 'done'
    row.zhPayload = row.payload.replace('Contact:', reviewed ? '通信地址：' : '邮箱：')
    row.reviewed = reviewed
    row.attempts = 1
    const [cached] = scan(tex, [row])
    await translateSegments([cached], { context: {}, complete: noCall })
    assert.equal(cached.zhPayload, row.zhPayload)
    assert.equal(Boolean(cached.reviewed), reviewed)
    assert.equal(cached.attempts, row.attempts)
    assert.equal(cached.zhLatex, (reviewed ? '通信地址：' : '邮箱：') + ' ' + contact)
  }
})
