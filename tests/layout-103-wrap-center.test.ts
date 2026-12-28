import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { compilePaper, resolveBin, runLatex } from '../src/lib/latex/compile'
import { floatLayout } from '../src/lib/latex/float-layout'
import { inspectLog } from '../src/lib/latex/layout-log'
import { responsiveLayout } from '../src/lib/latex/responsive'

const sp = (values: number[]) => values.map(n => n * 65536).join(':')
const frame = 'AZP:0:' + sp([612, 792, 72, 72]) + '\nAZM:' + sp([468, 648, 225, 18])
const box = (kind: string, left: number, top: number, width: number, height: number) =>
  'AZB:' + kind + ':45:' + sp([width, height, 0, left, 792 - top - height])
const wrap = box('W', 190, 150, 102, 110)
const center = box('I', 114, 175, 100, 25)

test('同页环绕框和独立居中图片按实际位置检查，记录顺序不影响结果，图片不重复计入浮动体', () => {
  for (const entry of [[wrap, center], [center, wrap]]) {
    const parsed = inspectLog([frame, ...entry].join('\n'))
    assert.equal(parsed.malformed, false)
    assert.equal(parsed.wrapRisk, true)
    assert.equal(parsed.boxes, 1)
    assert.equal(parsed.frames[0].floats.length, 1)
    assert.deepEqual(parsed.issues.map(i => [i.page, i.kind]), [[1, 'collision']])
  }
})

test('居中图不与普通图、自己的子图、相邻页或只接触边框的图重复比较', () => {
  for (const entry of [[wrap, box('I', 92, 175, 100, 25)], [wrap, frame, center],
    [center, frame, wrap], [center, center], [center, box('F', 72, 130, 225, 100)]]) {
    const parsed = inspectLog([frame, ...entry].join('\n'))
    assert.equal(parsed.malformed, false)
    assert.equal(parsed.wrapRisk, false)
    assert.deepEqual(parsed.issues, [])
  }
  const independent = inspectLog([frame, wrap, box('F', 72, 350, 225, 90), box('F', 72, 400, 225, 90)].join('\n'))
  assert.equal(independent.issues[0]?.kind, 'collision')
  assert.equal(independent.wrapRisk, false)
})

test('XeLaTeX 对真正相撞的独立图启动环绕回退，保留图注标签和引用，小图继续环绕', {
  skip: !resolveBin('xelatex') && '需要 XeLaTeX',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'az-wrap-center-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const tex = String.raw
  const sample = [tex`\documentclass[twocolumn]{article}
\usepackage[demo]{graphicx}
\usepackage{wrapfig,hyperref}`, floatLayout, responsiveLayout,
    tex`\begin{document}
\noindent A first paragraph.\par
\begin{wrapfigure}{r}{.42\linewidth}
\centering
\includegraphics[width=\linewidth,height=92pt]{panel.pdf}
\caption{Control image.}\label{fig:panel}
\end{wrapfigure}
The next measurement.\par
\begin{center}
\includegraphics[width=RATIO\linewidth,height=36pt]{second.pdf}
\end{center}
See Figure~\ref{fig:panel}.`,
    ' The comparison uses the same chart and caption for each group.'.repeat(12),
    tex`\end{document}`].join('\n')
  for (const [name, ratio, conflict] of [['large', '1.2', true], ['small', '.18', false]] as const) {
    const mainFile = name + '.tex'
    await fs.writeFile(path.join(dir, mainFile), sample.replace('RATIO', ratio))
    const run = await runLatex('xelatex', dir, mainFile, { enableInstaller: false, draft: true })
    if (run.code && /(?:wrapfig|hyperref)\.sty['’] not found/.test(run.stdout)) {
      t.skip('需要 wrapfig 和 hyperref')
      return
    }
    assert.equal(run.code, 0, run.stdout.slice(-1200))
    const initial = await fs.readFile(path.join(dir, name + '.log'), 'utf8')
    assert.equal([...initial.matchAll(/^AZB:I:/gm)].length, 1)
    assert.equal(inspectLog(initial).wrapRisk, conflict)
    const result = await compilePaper({ cwd: dir, mainFile, engine: 'xelatex', enableInstaller: false, withBibtex: false })
    assert.equal(result.ok, true, result.log.slice(-1200))
    assert.equal(result.log.includes('arxiv-zh-fit: block line'), conflict)
    const parsed = inspectLog(result.log)
    assert.equal(parsed.wrapRisk, false)
    assert.equal(parsed.boxes, 1)
    assert.deepEqual(parsed.issues, [])
    const aux = await fs.readFile(path.join(dir, name + '.aux'), 'utf8')
    assert.match(aux, /\\newlabel\{fig:panel\}\{\{1\}\{\d+\}.*\{figure\.1\}/)
  }
})
