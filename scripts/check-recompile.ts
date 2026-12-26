// 只在新建的临时目录中验证缓存重编译，不改动原始论文与设置。
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'

async function main() {
  const original = path.resolve(process.env.ARXIV_CACHE_ROOT || '.cache')
  const tmp = path.resolve(os.tmpdir())
  const temp = await fs.mkdtemp(path.join(tmp, 'arxiv-compile-'))
  process.env.ARXIV_CACHE_ROOT = temp
  try {
    const { paperKey, paperDir } = await import('../src/lib/paths')
    const { recompileCachedPaper } = await import('../src/lib/pipeline')
    const id = process.argv[2] || '1706.03762'
    const dir = paperDir(id)
    const source = path.join(original, paperKey(id))
    console.log('验证目录', temp)
    await fs.mkdir(dir)
    for (const item of ['state.json', 'segments.json', 'src']) {
      await fs.cp(path.join(source, item), path.join(dir, item), { recursive: true })
    }
    let requests = 0
    global.fetch = async () => { requests++; throw new Error('禁止调用模型') }
    const state = await recompileCachedPaper(id)
    console.log(state?.stage, state?.error, state?.warnings, state?.segmentDone, '模型请求', requests)
    assert.equal(requests, 0)
    assert.equal(state?.stage, 'done')
    assert.ok((await fs.stat(path.join(dir, 'paper.pdf'))).size > 1000)
  } finally {
    if (path.dirname(temp) === tmp && path.basename(temp).startsWith('arxiv-compile-')) {
      await fs.rm(temp, { recursive: true, force: true, maxRetries: 4 })
    }
  }
}
void main().catch(err => { console.error(err); process.exitCode = 1 })
