import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeGlossary, termMatcher } from '../src/lib/glossary'

test('术语逐行校验，兼容全角等号和换行，冲突、标记、密钥均不回显', () => {
  assert.equal(normalizeGlossary('  point cloud＝点云\r\n\npoint-cloud = 点云 '), 'point cloud = 点云')
  assert.equal(normalizeGlossary(''), '')
  for (const bad of [null, 123, [], 'raw text', 'a=b=c', 'C = ', 'Q=⟦2⟧', 'x=\\input{f}', 'C=图\u202e反向',
    'a='.repeat(2500), 'A = 第一\nA = 第二', Array.from({ length: 61 }, (_, i) => 'key' + i + '=测试').join('\n')]) {
    assert.throws(() => normalizeGlossary(bad), /术语|译名/)
  }
  const secret = 'sk-' + 'sample'.repeat(4)
  assert.throws(() => normalizeGlossary('Cloud = ' + secret), (e: Error) =>
    e.message.includes('密钥') && !e.message.includes(secret))
})

test('只发送原句命中的术语，优先自定义译名和长词，避免误匹配缩写及型号', () => {
  const match = termMatcher('VLA = 视觉语言动作模型\nUS = 美国\nC++ = C++\nfine-tuning = 精调\nUnrelated = 无关')
  assert.equal(match('us, VLA-2, VLA2, AVLA and clouds'), '')
  assert.equal(match('VLA with C++'), 'VLA = 视觉语言动作模型；C++ = C++')
  assert.equal(match('Fine‑tuning in the US'), 'fine-tuning = 精调；US = 美国')
  assert.equal(match('Fine tuning'), 'fine-tuning = 精调')
  assert.equal(match('root mean squared error'), 'root mean squared error = 均方根误差')
  assert.match(match('Ablation studies using gravitational waves.'), /消融实验/)
  assert.match(match('Confidence intervals'), /置信区间/)
  assert.equal(match('C--'), '')
})

test('词表仅影响后续请求的提示，关键词保留分隔符，重复段落不增加请求', async () => {
  const { prepareSegments } = await import('../src/lib/latex/segments')
  const { translateSegments } = await import('../src/lib/translate')
  const text = String.raw`\documentclass{article}
\keywords{Point Cloud\and Deep Learning}
\begin{document}
We use point clouds here.

We use point clouds here.
\end{document}`
  const rows = prepareSegments(new Map([['main.tex', text]]), [], { id: 'test' }, 'main.tex').get('main.tex')!
  assert.equal(rows[0].kind, 'keywords')
  let calls = 0
  await translateSegments(rows, {
    context: { glossary: 'point cloud=点集\nVLA=不相关的译名' },
    complete: async messages => {
      const prompt = messages[1].content
      assert.doesNotMatch(prompt, /不相关的译名/)
      calls++
      assert.match(prompt, /point cloud = 点集/)
      assert.doesNotMatch(prompt, /点云/)
      if (prompt.includes('论文关键词')) {
        return '点集⟦0⟧深度学习'
      }
      return '这里使用了点集。'
    },
  })
  assert.equal(calls, 2)
  assert.equal(rows[0].zhLatex, '点集\\and 深度学习')
  assert.ok(rows.every(s => s.status === 'done'))
  assert.equal(rows[1].zhPayload, rows[2].zhPayload)
})
