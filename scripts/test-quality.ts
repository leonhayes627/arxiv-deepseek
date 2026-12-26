import assert from 'node:assert/strict'
import { documentOrder, paperNames } from '../src/lib/latex/document'
import { readReferences } from '../src/lib/latex/references'
import { prepareSegments } from '../src/lib/latex/segments'
import { repairTranslations } from '../src/lib/latex/repair'
import { restorePayload, toReadable } from '../src/lib/latex/restore'
import { assembleWithMap } from '../src/lib/latex/assemble'

async function main() {
  const sources = new Map(Object.entries({
    'main.tex': [
      '\\documentclass{article}', '\\def\\modelname{ExampleNet\\xspace}',
      '\\begin{document}', '\\twocolumn[\\icmltitle{\\modelname: A model \\\\ for images}]',
      '\\input{intro}', '% \\input{draft}', '\\section*{Results}',
      '\\input{results}', '\\end{document}',
    ].join('\r\n'),
    'results.tex': 'The result is \\(x+1\\); see Fig.~\\ref{fig:result} and \\cite{method}.',
    'intro.tex': '\\section{Introduction}\r\nOur method is fast.',
    'draft.tex': 'An obsolete draft.',
  }))
  const main = 'main.tex'
  const rows = documentOrder(main, sources, [...prepareSegments(sources, [], { id: 'sample' }, main).values()].flat())
  assert.equal(rows[0].kind, 'title')
  assert.match(rows[0].enText!, /ExampleNet: A model\s+for images/)
  assert.equal(rows.some(s => s.file === 'draft.tex'), false)
  assert.deepEqual(rows.filter(s => s.kind === 'heading').map(s => s.enText), ['Introduction', 'Results'])
  const tail = rows.at(-1)!
  assert.equal(tail.tokens[0].raw, '\\(x+1\\)')
  const ref = readReferences('\\bibcite{method}{{17}{2020}{{Wang}}{{}}}\n\\newlabel{fig:result}{{2}{4}{Details}{figure.2}{}}')
  assert.match(toReadable(tail.payload, tail.tokens, 'en', ref), /Fig\. 2 and \[17\]/)
  assert.equal(paperNames(sources.values()).get('modelname'), 'ExampleNet')
  const heading = rows.find(s => s.enText === 'Results')!
  const build = assembleWithMap(sources.get(main)!, [{ ...heading, status: 'done', zhLatex: '结果' }])
  assert.match(build.text, /\\section\*\{结果\}/)
  assert.equal(restorePayload('数据 [12]', []).latex, '数据 [12]')
  assert.equal(restorePayload('见⟦0⟧', []).ok, false)

  const many = Array.from({ length: 25 }, (_, id) => ({ ...tail, id, status: 'done' as const,
    origLatex: 'original', zhLatex: 'translated', zhPayload: '译文' }))
  const illegal = [3, 11]
  const result = await repairTranslations(many, async () => ({
    ok: illegal.every(i => many[i].zhLatex === 'original'), errors: [], log: '', rounds: 1,
  }))
  assert.equal(result.ok, true)
  assert.deepEqual(many.filter(s => s.zhLatex === 'original').map(s => s.id), illegal)
  console.log('标题、切段偏移、阅读顺序、公式、引用与编译回退检查通过')
}
void main().catch(e => { console.error(e); process.exitCode = 1 })
