import assert from 'node:assert/strict'
import { test } from 'node:test'
import { localFonts } from '../src/lib/latex/local-fonts'
import { guardEngineCommands, localizeStyle, sanitizePreamble } from '../src/lib/latex/preamble'
import { canOmitNiceMatrix, canOmitSecondaryLatin, omitNiceMatrixDeclaration, omitSecondaryLatin } from '../src/lib/latex/optional-package'
import { displayPayloads } from '../src/lib/latex/table-label'
import { literalLabel, prepareSegments } from '../src/lib/latex/segments'
import { sameSource } from '../src/lib/latex/cache-match'
import { modelSettingLabel, strayCodeText } from '../src/lib/latex/identifiers'
import { scanLatex } from '../src/lib/latex/scan'
import { needsTranslation } from '../src/lib/translation-selection'
import { toReadable } from '../src/lib/latex/restore'
import type { PaperMeta, Segment } from '../src/lib/types'

const driver = [
  '\\pdfoutput=1 % keep', '\\pdfminorversion 7', ' \\pdfmapfile{+font.map}',
  '\\pdfmapline{+sans < resources/Sample-Bold.ttf <T1.enc}', '\\DisableLigatures[f]{family=sf*}',
].join('\r\n')

test('local class driver hooks preserve branches, comments and source line numbers', () => {
  const out = localizeStyle(driver)
  assert.ok(out.includes('\\ifdefined\\pdfoutput\\pdfoutput=1\\relax\\fi % keep'))
  assert.ok(out.includes('\\ifdefined\\pdfminorversion\\pdfminorversion 7\\relax\\fi'))
  assert.ok(out.includes('\\ifdefined\\pdfmapline\\pdfmapline{'))
  assert.ok(out.includes('\\ifdefined\\pdfmapfile\\pdfmapfile{'))
  assert.ok(out.includes('\\ifdefined\\XeTeXversion\\else\\DisableLigatures[f]{family=sf*}\\fi'))
  assert.equal(out.split('\n').length, driver.split('\n').length)
  assert.equal(guardEngineCommands(out), out)
  const example = ['% \\pdfoutput=1', '\\begin{verbatim}', driver, '\\end{verbatim}',
    '\\def\\pdfoutput#1{}', '\\pdfoutput=\\count10', '\\pdfmapline{+name < #1}', '\\verb|\\pdfoutput=2|',
    '\\pdfoutput=1\\ifx\\foo\\bar', '\\DisableLigatures{family=\\myfont}'].join('\n')
  assert.equal(guardEngineCommands(example), example)
  const joined = '\\pdfoutput=1\\documentclass{article}'
  assert.equal(sanitizePreamble(joined).tex,'\\ifdefined\\pdfoutput\\pdfoutput=1\\relax\\fi\\documentclass{article}')
})

test('two optional dependencies can be removed in succession only when unused', () => {
  const babel = '\\RequirePackage[latin, english]{babel}'
  const source = babel + '\n\\usepackage{array,nicematrix}\n% ' + babel
  assert.equal(canOmitSecondaryLatin([source, '\\verb|\\selectlanguage{latin}|']), true)
  const one = omitSecondaryLatin(source)
  assert.equal(one, '\\RequirePackage[english]{babel}\n\\usepackage{array,nicematrix}\n% ' + babel)
  assert.equal(omitSecondaryLatin(one), one)
  assert.equal(canOmitNiceMatrix([one]), true)
  assert.equal(omitNiceMatrixDeclaration(one), one.replace('array,nicematrix', 'array'))
  assert.equal(canOmitNiceMatrix([one, '\\begin{NiceTabular}{l}']), false)
  for (const other of ['\\selectlanguage{latin}', '\\foreignlanguage{latin}{text}', '\\begin{otherlanguage*}{latin}',
    '\\captionslatin', '\\PassOptionsToPackage{latin}{babel}', '\\begin{filecontents}{x.tex}\n\\begin{latin}\n\\end{filecontents}']) {
    assert.equal(canOmitSecondaryLatin([source, other]), false, other)
  }
  for (const options of ['latin', 'english,latin', 'latin, french', 'latin, english, german', 'main=latin,english']) {
    const line = '\\usepackage[' + options + ']{babel}'
    assert.equal(omitSecondaryLatin(line), line)
    assert.equal(canOmitSecondaryLatin([line]), false)
  }
})

test('a matching bundled T1 font map is reused with TU only for the exact family and path', () => {
  const files = ['article/resources/Sample-Bold.ttf', 'article/resources/sans.tfm']
  const shape = '\\DeclareFontShape{T1}{sans}{m}{n}{<-> s * [1] resources/sans}{}'
  const family = '\\DeclareFontFamily{T1}{sans}{}'
  const map = '\\pdfmapline{+sans < resources/Sample-Bold.ttf <T1.enc}'
  const text = localizeStyle([family, shape, map, '\\renewcommand{\\sfdefault}{sans}'].join('\n'))
  const bind = localFonts(files,'article/main.tex')
  const out = bind(text)
  assert.ok(out.includes('\\setsansfont[Path=resources/,NFSSFamily=sans,BoldFont=Sample-Bold.ttf]{Sample-Bold.ttf}'))
  assert.ok(out.includes('\\IfFontExistsTF{[resources/Sample-Bold.ttf]}'))
  assert.equal(bind(out),out)
  assert.equal(localFonts(files.slice(0,1),'article/main.tex')(text),text)
  assert.equal(localFonts(files,'main.tex')(text),text)
  for (const bad of [text + '\n' + map, text.replace('resources/sans','resources/other'),
    text.replace('resources/Sample-', '../resources/Sample-'), text.replace(map, '%%' + map),
    text + '\n\\setsansfont{Local}', text + '\n' + shape]) assert.equal(bind(bad),bad)
  const mono = '\\usepackage[scaled=0.92]{zi4}'
  assert.match(bind(mono),/\\setmonofont\[Scale=0\.92,BoldFont=/)
  for (const sample of ['% ' + mono, mono + '\n\\setmonofont{Other}', '\\usepackage[scaled=0.12]{zi4}']) {
    assert.equal(bind(sample),sample)
  }
})

test('title penalties stay out of new input while old paid drafts retain exact source offsets', () => {
  const title = 'An Efficient Learning Algorithm'
  const opening = '\\title{\\hyphenpenalty=10000\\exhyphenpenalty'
  const source = opening + '=8000 ' + title + '\\par}'
  const scan = scanLatex(source)
  assert.equal(scan.title,title)
  assert.equal(scan.segments[0].payload,title)
  assert.equal(source.slice(scan.segments[0].start,scan.segments[0].end),title)
  const file = 'main.tex', payload='=8000 ' + title, zhPayload='=8000 一种高效学习算法'
  const old: Segment = { id:0, kind:'title', file, start:opening.length, end:opening.length+payload.length,
    line:1,payload,tokens:[],enText:payload,origLatex:payload,zhPayload,zhText:zhPayload,zhLatex:zhPayload,attempts:1,status:'done' }
  const meta: PaperMeta = { id:'test',titleZh:zhPayload }
  const scanWith = (text: string) => prepareSegments(new Map([[file,text]]),[old],meta,file).get(file)![0]
  const row = scanWith(source)
  assert.equal(sameSource(old,row),true)
  assert.equal(row.zhPayload,zhPayload)
  assert.equal(row.zhText,'一种高效学习算法')
  assert.equal(meta.titleZh,row.zhText)
  assert.deepEqual(displayPayloads(row,source),{payload:title,zhPayload:row.zhText})
  assert.equal(scanWith(source.replace('8000','7000')).zhPayload,undefined)
  assert.equal(scanLatex('\\title{1000 Steps Ahead}').title,'1000 Steps Ahead')
  assert.equal(scanLatex('\\title{\\hyphenpenalty 99\\relax 2028 Forecast}').title,'2028 Forecast')
})

test('reader preserves dash commands and filters only actual rule arguments before a table header', () => {
  for (const [raw, dash] of [['\\textendash','–'],['\\textemdash{}','—']]) {
    assert.equal(toReadable('12⟦0⟧30',[{kind:'cmd',raw,display:''}],'zh'),'12' + dash + '30')
  }
  const rule='\\cmidrule', origLatex='(lr){1-2} \\cmidrule(l){3-4}\n   \\tbf{Model} '
  const cell: Segment={id:0,kind:'cell',file:'m.tex',start:rule.length,end:rule.length+origLatex.length,line:1,
    origLatex,payload:'(lr)1-2 (l)3-4',tokens:[],status:'done',attempts:0}
  assert.deepEqual(displayPayloads(cell,rule+origLatex),{payload:'Model',zhPayload:'模型'})
  assert.equal(displayPayloads(cell,' '.repeat(rule.length)+origLatex).payload,cell.payload)
  const table = '\\begin{tabular}{ll}\n\\toprule\n\\tbf{Model} & \\textbf{Tasks} \\\\\n\\midrule\n\\tbf{Model} & X \\\\\n\\bottomrule\n\\end{tabular}'
  assert.equal(sanitizePreamble(table).tex,table.replace('{Model}','{模型}').replace('{Tasks}','{任务}'))
})

test('only isolated checkpoint and reasoning labels skip translation and legacy manual edits survive', () => {
  const origLatex = 'Unit-4.2 Nova (\\texttt{high}) '
  const row: Segment = {id:0,file:'m.tex',start:0,end:origLatex.length,line:1,kind:'cell',origLatex,
    payload:'Unit-4.2 Nova (⟦0⟧high⟦1⟧)',tokens:[{raw:'\\texttt{',kind:'cmd',display:''},{raw:'}',kind:'cmd',display:''}],
    attempts:2,status:'done',zhPayload:'Unit-4.2 新星（⟦0⟧high⟦1⟧）'}
  assert.equal(literalLabel(row.kind,origLatex),true)
  assert.equal(needsTranslation(row),false)
  assert.equal(strayCodeText(row),true)
  assert.equal(strayCodeText({...row,reviewed:true}),false)
  assert.equal(strayCodeText({...row,kind:'para'}),false)
  for (const label of ['Model with regular settings',origLatex+'wins',origLatex.replace('high','full text'),
    'Quality (\\texttt{low})', 'Phase 2 (\\texttt{high})']) assert.equal(modelSettingLabel(label),false)
  assert.equal(needsTranslation({...row,payload:row.payload+' uses less memory.',origLatex:origLatex+' uses less memory.'}),true)
})
