import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import undici from 'undici'

const header = '% document setup\n\\documentclass{article}\n\\usepackage{amsmath}\n\\title{A split manuscript}\n'
const body = '\\begin{document}\n\\maketitle\nOur experiment shows an important improvement.\n\\end{document}\n'

test('模板声明和正文分在两个文件时仍能定位、切段和本地试排', async t => {
  const parent = await fs.realpath(os.tmpdir())
  const dir = await fs.mkdtemp(path.join(parent, 'arxiv-split-'))
  process.env.ARXIV_CACHE_ROOT = dir
  process.env.ARXIV_PDFTEX_ROOT = path.join(dir, 'no-tex')
  delete process.env.DEEPSEEK_API_KEY
  const external = t.mock.method(undici, 'fetch', async () => { throw Error('禁止下载') })
  const model = t.mock.method(globalThis, 'fetch', async () => { throw Error('禁止翻译') })
  const p = await import('../src/lib/paths')
  assert.equal(p.CACHE_ROOT, dir)
  const { findMainTex } = await import('../src/lib/arxiv')
  const { enqueue, getState, activeJobCount } = await import('../src/lib/pipeline')
  t.after(async () => {
    if (path.dirname(dir) === parent && path.basename(dir).startsWith('arxiv-split-')) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const check = async (id: string, root: string, part: string) => {
    const key = 'preview-' + id
    const src = p.srcDir(key)
    await fs.mkdir(path.join(src, 'submission', 'parts'), { recursive: true })
    const entry = path.join(src, 'submission', 'article.tex')
    const input = path.join(src, 'submission', 'parts', 'piece.tex')
    await fs.writeFile(entry, root)
    await fs.writeFile(input, part)
    assert.deepEqual(await findMainTex(src), { rel: 'submission/article.tex', docClass: 'article' })
    await enqueue(id, true)
    for (let i = 0; i < 600 && activeJobCount(); i++) await wait(5)
    assert.equal(activeJobCount(), 0)
    const result = await getState(key)
    assert.equal(result?.stage, 'degraded', result?.error?.message)
    assert.equal(result?.segmentTotal, 2)
    assert.equal(result?.segmentDone, 2)
    const built = await fs.readFile(path.join(p.buildDir(key), 'submission', 'article.tex'), 'utf8')
    assert.match(built, /\\documentclass\{article\}/)
    assert.match(built, /\\begin\{document\}/)
    assert.match(built, /LAYOUT SAMPLE/)
    assert.match(built, /\\title\{[\u4e00-\u9fff]/)
    assert.doesNotMatch(built, /Our experiment|do not include|\\endinput/)
    assert.equal(await fs.readFile(entry, 'utf8'), root)
    assert.equal(await fs.readFile(input, 'utf8'), part)
  }
  await t.test('主文件先读入含文档类的导言，再开始正文', () =>
    check('2501.08741', '% \\documentclass{former}\n\\input{./parts/piece}\n' + body, header + '\\endinput\n% do not include\n'))
  await t.test('主文件自带文档类，在末尾读入带有正文起止标记的文件', () =>
    check('2501.08742', header + '\\input{parts/piece.tex} % body\n', body))
  await t.test('不把注释、条件分支、动态文件名或包含完整论文的引用当作导言', async () => {
    const folder = path.join(dir, 'other')
    await fs.mkdir(folder)
    for (const head of ['% \\input{header}', '\\iffalse\\input{header}\\fi',
      '\\input{\\arg}', '\\input{../header}', '\\input{header}']) {
      await fs.writeFile(path.join(folder, 'header.tex'), head === '\\input{header}' ? header + body : header)
      await fs.writeFile(path.join(folder, 'main.tex'), head + '\n' + body)
      assert.equal((await findMainTex(folder)).rel, 'header.tex')
    }
  })
  assert.equal(external.mock.callCount(), 0)
  assert.equal(model.mock.callCount(), 0)
})
