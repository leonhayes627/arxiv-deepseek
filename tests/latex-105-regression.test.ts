import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareSegments, translatedTitle } from '../src/lib/latex/segments'
import { scanLatex, titleText } from '../src/lib/latex/scan'
import { tableDirectiveEnd } from '../src/lib/latex/table-arguments'
import { needsTranslation, symbolicHeading } from '../src/lib/translation-selection'
import { translateOne } from '../src/lib/translate'
import { matchLocalScan, sameSource } from '../src/lib/latex/cache-match'
import { correctedRows } from '../src/lib/corrections'
import { conservativeReview, repeatedChoice } from '../src/lib/translation-review'
import { applyLayoutPlan, measureHeights, responsiveLayout } from '../src/lib/latex/responsive'
import type { PaperMeta, Segment } from '../src/lib/types'

const tex = String.raw
function scan(body: string, saved: Segment[] = [], meta: PaperMeta = { id: 'test' }) {
  return prepareSegments(new Map([['main.tex', body]]), saved, meta, 'main.tex').get('main.tex')!
}

test('外部表格片段按行切分，行号和文献作者不与相邻单元格拼接', () => {
  const rows = scan(tex`M11\_A1 & Which source is used? & Bell / Moore et al. \tabularnewline[2pt]
M11\_IS & What changed in this period? & Chen, Song \& Wang \tabularnewline
M12\_IS & What did the new rule change? & Jones et al. report growth \tabularnewline`)
  assert.ok(rows.every(r => r.kind === 'cell' && !r.origLatex?.includes('tabularnewline')))
  const done = rows.filter(r => r.status === 'done')
  assert.equal(done.filter(r => r.origLatex?.includes('et al.')).length, 1)
  assert.ok(done.some(r => r.origLatex?.startsWith('Chen,')))
  assert.ok(done.some(r => r.origLatex?.startsWith('M11')))
  assert.ok(rows.some(r => r.status === 'pending' && r.payload.includes('report growth') && needsTranslation(r)))
  const mixed = scan(tex`A normal paragraph about the data.

Label & Long text \tabularnewline`)
  assert.equal(mixed[0].kind, 'para')
  assert.equal(mixed[0].payload, 'A normal paragraph about the data.')
})

test('单元格内部与标题内部的换行仍属于格式，带宽度的 booktabs 指令止于列范围', () => {
  const source = tex`\begin{tabular}{lll}
\cmidrule[1pt](l{2ex}r{1pt}){1-2} \cmidrule(r){3-3}
{Model} & \textbf{First\tabularnewline[1ex]Second} & Method \tabularnewline
\end{tabular}`
  const rows = scan(source)
  assert.equal(rows[0].payload, 'Model')
  assert.equal(rows[0].zhPayload, '模型')
  assert.ok(rows.every(r => !/\b(?:cmidrule|1pt|2ex|3-3)\b/.test(r.origLatex!)))
  assert.ok(rows.some(r => r.tokens.some(t => t.kind === 'align' && t.raw.includes('tabularnewline'))))
  for (const value of ['(lr){4-}', '(l{1cm}){2-5', '(wrong){1-2}', '(lf){2-4}', '[1pt]{abc}']) {
    assert.equal(tableDirectiveEnd(value, 'cmidrule', 0), undefined)
  }
})

test('旧表格中与横线参数连在一起的人工校对可迁移，正文或命令不匹配时放弃迁移', () => {
  const prefix = tex`\begin{tabular}{ll}\cmidrule`
  const origLatex = tex`(r{10pt}){1-2}\cmidrule{3-4}
move boxes `
  const src = prefix + origLatex + tex`& Performance \\ \end{tabular}`
  const old: Segment = { file: 'main.tex', id: 1, kind: 'cell', line: 1, start: prefix.length,
    end: prefix.length + origLatex.length, origLatex, attempts: 1, reviewed: true, status: 'done',
    tokens: ['{','}','{','}',tex`\cmidrule{3-4}`].map(raw => ({ kind: 'cmd', raw, display: '' })),
    payload: '(r⟦0⟧10pt⟦1⟧)⟦2⟧1-2⟦3⟧⟦4⟧ move boxes',
    zhPayload: '(r⟦0⟧10pt⟦1⟧)⟦2⟧1-2⟦3⟧⟦4⟧ 移动箱子' }
  const row = scan(src, [old])[0]
  assert.equal(row.zhPayload, '移动箱子')
  assert.equal(row.reviewed, true)
  assert.equal(row.origLatex, 'move boxes ')
  const sources = new Map([['main.tex', src]])
  assert.deepEqual(matchLocalScan([old], [row], sources), { added: 0, removed: 0 })
  assert.equal(sameSource(old, row), false)
  assert.equal(matchLocalScan([old], [row], new Map([['main.tex', src.replace('10pt', '11pt')]])), undefined)
  assert.equal(matchLocalScan([old], [{ ...row, zhPayload: '拖动箱子' }], sources), undefined)
  assert.equal(matchLocalScan([old], [], sources), undefined)
  assert.equal(matchLocalScan([{ ...old, zhPayload: old.zhPayload!.replace('10pt', '11pt') }], [row], sources), undefined)
  assert.ok(!scan(src.replace('boxes', 'plates'), [old])[0].zhPayload)
  assert.ok(!scan(src, [{ ...old, zhPayload: old.zhPayload!.replace('10pt', '11pt') }])[0].zhPayload)
})

test('只在本地重新扫描时移除空横线或已保护的旧表头，保留已译、修改过的行', () => {
  const prefix = tex`\begin{tabular}{ll}\cmidrule`
  for (const suffix of ['', '  ', '\\tbf{Model}', '\\tbf{SFT Variant}', '\\unknown{Model}']) {
    const origLatex = '(lr){1-2}\\cmidrule(l){3-4}\n ' + suffix
    const source = prefix + origLatex + tex`& Output \\ \end{tabular}`
    const sources = new Map([['main.tex', source]])
    const macro = suffix.trim()
    const old: Segment = { file: 'main.tex', id: 3, kind: 'cell', line: 1, start: prefix.length,
      end: prefix.length + origLatex.length, origLatex, attempts: 0, status: 'done',
      enText: '(lr)1-2(l)3-4', zhText: '(lr)1-2(l)3-4', zhLatex: origLatex,
      tokens: ['{', '}', '\\cmidrule', '{', '}', macro].filter(Boolean).map(raw => ({ kind: 'cmd', raw, display: '' })),
      payload: '(lr)⟦0⟧1-2⟦1⟧⟦2⟧(l)⟦3⟧3-4⟦4⟧' + (macro ? ' ⟦5⟧' : '') }
    assert.deepEqual(matchLocalScan([old], [], sources), suffix.includes('unknown') ? undefined : { added: 0, removed: 1 })
    for (const edit of [{ reviewed: true }, { zhText: '模型' }, { zhPayload: '模型' },
      { zhLatex: '模型' }, { payload: old.payload.replace('lr', 'r') }]) {
      assert.equal(matchLocalScan([{ ...old, ...edit }], [], sources), undefined)
    }
  }
})

test('旧的跨行译文只按原始行分隔标记切分并重编号', () => {
  const origLatex = tex`River $x$ \tabularnewline
Lake $y$ `
  const old: Segment = { id: 0, file: 'main.tex', line: 1, kind: 'para', start: 0, end: origLatex.length,
    status: 'done', attempts: 1, reviewed: true, origLatex, payload: 'River ⟦0⟧ ⟦1⟧ Lake ⟦2⟧',
    zhPayload: '河流⟦0⟧ ⟦1⟧ 湖泊⟦2⟧', tokens: ['$x$', tex`\tabularnewline`, '$y$']
      .map((raw, i) => ({ raw, display: '', kind: i === 1 ? 'cmd' : 'math' })) }
  const src = origLatex + '& Last field'
  const rows = scan(src, [old])
  assert.deepEqual(rows.slice(0, 2).map(r => r.zhPayload), ['河流⟦0⟧', '湖泊⟦0⟧'])
  assert.equal(rows[1].tokens[0].raw, '$y$')
  assert.ok(rows[0].reviewed && rows[1].reviewed)
  assert.ok(scan(src.replace('$x$', '$z$'), [old]).every(r => !r.reviewed))
  assert.ok(scan(src, [{ ...old, zhPayload: '河流⟦0⟧ 湖泊⟦2⟧' }]).every(r => !r.reviewed))
})

test('旧跨行中的纯编号须与源码相同，人工修改或可见文字不被吞掉', () => {
  const prefix = 'Field & '
  const origLatex = 'Paper cells \\tabularnewline\nM01\\_B01 '
  const table = prefix + origLatex + '& Other cells \\tabularnewline'
  const sources = new Map([['main.tex', table]])
  const old: Segment = { id: 9, line: 1, file: 'main.tex', kind: 'para', start: prefix.length,
    end: prefix.length + origLatex.length, origLatex, attempts: 1, status: 'done',
    payload: 'Paper cells ⟦0⟧ M01⟦1⟧B01', zhPayload: '论文单元格 ⟦0⟧ M01 ⟦1⟧ B01',
    tokens: [{ raw: '\\tabularnewline', kind: 'cmd', display: '' }, { raw: '\\_', kind: 'other', display: '_' }] }
  const cell = scan(table, [old]).find(r => r.start === old.start)!
  assert.equal(cell.zhPayload, '论文单元格')
  assert.deepEqual(matchLocalScan([old], [cell], sources), { added: 0, removed: 0 })
  for (const edit of [{ reviewed: true }, { zhPayload: '论文单元格 ⟦0⟧ M01⟦1⟧B02' },
    { zhPayload: '论文单元格 ⟦0⟧ M01⟦1⟧B01 更多' }, { payload: 'Paper cells ⟦0⟧ M02⟦1⟧B01' }]) {
    assert.equal(matchLocalScan([{ ...old, ...edit }], [cell], sources), undefined)
  }
  assert.equal(matchLocalScan([old], [cell], new Map([['main.tex', table.replace('B01', 'B02')]])), undefined)
})

test('单元格内部的受保护换行不拆开两个相同单元格的不同译文', () => {
  const cell = '\\textbf{First\\tabularnewline[1ex]Second} \\\\ '
  const table = '\\begin{tabular}{l}' + cell + cell + '\\end{tabular}'
  const original = scan(table)
  const saved = original.map((row, i): Segment => ({ ...row, status: 'done', reviewed: true,
    zhPayload: i ? '⟦0⟧甲⟦1⟧乙⟦2⟧' : '⟦0⟧第一⟦1⟧第二⟦2⟧' }))
  const next = scan(table, saved)
  assert.deepEqual(next.map(r => r.zhPayload), saved.map(r => r.zhPayload))
  assert.deepEqual(matchLocalScan(saved, next, new Map([['main.tex', table]])), { added: 0, removed: 0 })
})

test('完整标题单独用于书库，嵌套致谢继续出现在可编辑译文中', () => {
  const body = tex`New Evidence\thanks{With \textbf{special} help} from Markets\thanks{With support}`
  const source = tex`\title{` + body + tex`}\begin{document}\maketitle\end{document}`
  assert.equal(scanLatex(source).title, 'New Evidence from Markets')
  const row = scan(source)[0]
  const draft = row.payload.replace('New Evidence', '新证据').replace('With ', '感谢').replace('special', '特别')
    .replace(' help', '帮助').replace(' from Markets', '来自市场').replace('With support', '感谢支持')
  const [saved] = correctedRows([{ ...row, status: 'fallback' }], [{ id: row.id, text: draft }])
  assert.equal(translatedTitle(saved), '新证据来自市场')
  assert.ok(saved.zhLatex!.includes(tex`\thanks{`))
  assert.ok(saved.zhText!.includes('特别'))
  const meta = { id: 'test', title: titleText(body, false), titleZh: saved.zhText }
  scan(source, [saved], meta)
  assert.equal(meta.title, 'New Evidence from Markets')
  assert.equal(meta.titleZh, '新证据来自市场')
  const custom = { id: 'test', title: 'Official Title', titleZh: '官方题名' }
  scan(source, [saved], custom)
  assert.equal(custom.title, 'Official Title')
  assert.equal(custom.titleZh, '官方题名')
})

test('章节标签不屏蔽短标题，保留独立模型名与引用列表', () => {
  const src = tex`\section{Economic Analysis\label{sec:ea}}\section{Conclusion\label{sec:end}}\section{BERT}
\section{ModelName\label{sec:name}}\section{OpenRUA~\cite{test}}`
  const rows = scan(src)
  assert.ok(rows.slice(0, 2).every(r => symbolicHeading(r) && needsTranslation(r)))
  assert.equal(rows[2].status, 'done')
  assert.ok(rows.slice(3).every(r => !needsTranslation(r)))
  const old: Segment[] = rows.map(r => ({ ...r, zhText: r.enText, zhLatex: r.origLatex, status: 'done' }))
  const fresh = scan(src, old)
  assert.ok(fresh.slice(0, 2).every(r => r.status === 'pending' && r.error))
  assert.equal(scan(src, [{ ...old[0], reviewed: true }])[0].status, 'done')
})

test('标题的纯末尾标签可原位补回，不补猜公式、引用、正文中途的标签及部分标记', async () => {
  const response = async (s: string, reply = '经济分析') => {
    const [row] = scan('\\section{' + s + '}')
    const result = await translateOne(row, {}, async () => reply, new AbortController().signal)
    return { ...result, calls: row.attempts }
  }
  const ok = await response('Economic Analysis\\label{sec:a}\\label{sec:b}')
  assert.ok(ok.ok, ok.reason)
  assert.equal(ok.text, '经济分析\\label{sec:a}\\label{sec:b}')
  assert.equal(ok.calls, 1)
  for (const s of ['Economic $x$ Analysis\\label{a}', 'Economic\\label{a} Analysis', 'Economic Analysis\\cite{a}']) {
    assert.equal((await response(s)).ok, false, s)
  }
  for (const reply of ['经济分析⟦0⟧', '经济分析[0]', '经济分析 9', '我会按要求进行翻译。']) {
    assert.equal((await response('Economic Analysis\\label{a}\\label{b}', reply)).ok, false, reply)
  }
})

test('短表头和成对术语按上下文本地处理，保留栏分隔符、数值和同名作者', () => {
  const rows = scan('\\begin{tabular}{lll}\\toprule Module & Name & \\textbf{Questions} \\\\ \\midrule\n' +
    'Risk \\& Uncertainty & Smith \\& Fisher & Risk \\& Fisher \\\\\n' +
    'Mean & 0.25 & -0.35 \\\\\nMean & Alice & Other \\\\\n' +
    'Adj.\\ $R^2$ & 0.1 & 0.2 \\\\\n5 trials & 30 min & 3 seeds \\\\ \\end{tabular}')
  const find = (text: string) => rows.find(r => r.payload === text)
  assert.equal(find('Module')?.zhPayload, '模块')
  assert.equal(find('Name')?.zhPayload, '名称')
  assert.ok(rows.some(r => r.zhLatex?.includes('问题数')))
  assert.equal(find('Risk ⟦0⟧ Uncertainty')?.zhLatex, '风险\\&不确定性')
  assert.equal(find('Smith ⟦0⟧ Fisher')?.zhPayload, undefined)
  assert.equal(find('Risk ⟦0⟧ Fisher')?.zhPayload, undefined)
  assert.deepEqual(rows.filter(r => r.payload === 'Mean').map(r => r.zhPayload), ['均值', undefined])
  assert.equal(find('Adj.⟦0⟧⟦1⟧')?.zhLatex, '调整后\\ $R^2$')
  assert.equal(find('5 trials')?.zhPayload, '5 次试验')
  assert.equal(find('30 min')?.zhPayload, '30 分钟')
  assert.equal(find('3 seeds')?.zhPayload, '3 个种子')
})

test('实验协议中的种子、布局和分项次数只翻译文字，不改变编号和范围', () => {
  const body = '\\begin{tabular}{lll}\nDevelopment & Seed 5; layouts 1--7 & 7 / 9 (15 instances) \\\\\n' +
    'Test & Seeds 2--4, 6--9, 130--155 & Score; macro SR \\\\\n' +
    'Official test & Hidden layouts; 10/task/seed & 30/task/setting \\\\\n' +
    'Test & Seed Project & Transformer (8 layers) \\\\ \\end{tabular}'
  const cells = scan(body)
  const get = (text: string) => cells.find(r => r.payload === text)?.zhPayload
  assert.equal(get('Development'), '开发集')
  assert.equal(get('Seed 5; layouts 1--7'), '种子 5；布局 1--7')
  assert.equal(get('7 / 9 (15 instances)'), '7 / 9（15 个实例）')
  assert.equal(get('Seeds 2--4, 6--9, 130--155'), '种子 2--4, 6--9, 130--155')
  assert.equal(get('Score; macro SR'), '得分；宏平均 SR')
  assert.equal(get('Official test'), '正式测试')
  assert.equal(get('Hidden layouts; 10/task/seed'), '隐藏布局；10/任务/种子')
  assert.equal(get('30/task/setting'), '30/任务/设置')
  assert.equal(get('Seed Project'), undefined)
  assert.equal(get('Transformer (8 layers)'), 'Transformer（8 层）')
  assert.deepEqual(cells.filter(r => r.payload === 'Test').map(r => r.zhPayload), ['测试集', undefined])
})

test('标题式表格短语可送译，排除人名、代码和模型标识符', () => {
  const check = (payload: string) => needsTranslation({ kind: 'cell', payload, tokens: [], origLatex: payload })
  for (const label of ['Gross Margin Analysis', 'Surface Temperature', 'Relative Prediction Error',
    'Cash-Flow Growth and Demand Trajectory', 'Toy Sorting']) assert.ok(check(label), label)
  for (const name of ['Alice Smith', 'BERT Large', 'OpenRUA', 'Alpha-4', 'ImageNet Classification',
    'Model V2', 'Model FastNet Performance']) assert.equal(check(name), false, name)
})

test('同一长表多页溢出每轮只调一次，后续处理不影响相邻表或已恢复的页面', () => {
  const message = tex`Overfull \vbox (4.2pt too high) has occurred while \output is active []`
  const log = ['AZLONG:1', 'AZLONGEND', 'AZLONG:2', message, message, 'AZLONGEND'].join('\n')
  const first = measureHeights(log)
  const second = measureHeights(log, first)
  const third = measureHeights(log, second)
  const apply = (h: typeof first) => applyLayoutPlan(responsiveLayout, new Map(), new Set(), false, false, h)
  assert.ok(apply(first).includes(tex`azl:2\endcsname{1.01}`))
  assert.ok(apply(second).includes(tex`azl:2\endcsname{1.03}`))
  assert.ok(!apply(second).includes('azl:1'))
  assert.equal(apply(measureHeights('', second)), apply(second))
  assert.equal(apply(measureHeights(log, third)), apply(third))
  assert.equal(applyLayoutPlan(apply(first), new Map()), responsiveLayout)
})

test('可选值列表保留不同程度，重复译文先重试，旧译文提示校对', async () => {
  const source = tex`\begin{tabular}{l}\{very low, low, high\} \\ \end{tabular}`
  const row = scan(source)[0]
  const bad = '低、低、高⟦0⟧', good = '极低、低、高⟦0⟧'
  assert.ok(repeatedChoice(row, bad))
  assert.equal(repeatedChoice(row, good), undefined)
  assert.equal(repeatedChoice({ ...row, kind: 'para' }, bad), undefined)
  assert.equal(repeatedChoice({ ...row, payload: 'low, low, high⟦0⟧' }, bad), undefined)
  assert.match(conservativeReview({ ...row, status: 'done', zhPayload: bad })!, /选项/)
  const reply = await translateOne(row, {}, async () => row.attempts === 1 ? bad : good, new AbortController().signal)
  assert.ok(reply.ok, reply.reason)
  assert.equal(reply.raw, good)
})
