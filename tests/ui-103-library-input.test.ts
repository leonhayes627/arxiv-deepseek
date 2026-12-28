import test from 'node:test'
import assert from 'node:assert/strict'
import { parseArxivId, parseRecordId, recordId } from '../src/lib/paper-id'

test('不把含内部模式前缀的旧论文编号解释为另一种计费或试排方式', () => {
  for (const value of [
    'pdf-hep-th/9901001v3', 'PREVIEW-hep-th/9901001', 'preview-pdf-hep-th/9901001',
    'arXiv:pdf-cond-mat/0001001 [cond-mat]', 'https://arxiv.org/abs/PDF-hep-th%2F9901001',
  ]) assert.equal(parseArxivId(value), null, value)
  for (const category of ['hep-th', 'cond-mat', 'astro-ph', 'math', 'cs', 'physics']) {
    const id = category + '/9901001'
    for (const preview of [false, true]) for (const preservePages of [false, true]) {
      assert.deepEqual(parseRecordId(recordId(id + 'v3', preview, preservePages)),
        { id, version: '3', preview, preservePages })
    }
  }
})

test('拒绝在页码或查询参数后紧贴另一篇论文的完整链接', () => {
  for (const first of [
    'https://arxiv.org/pdf/2501.00007?download=1', 'https://arxiv.org/html/2501.00007v2#S3',
    'https://doi.org/10.48550/arXiv.2501.00007?source=reader',
  ]) for (const second of [
    'https://arxiv.org/abs/2504.12345', 'http://export.arxiv.org/pdf/hep-th/9901001.pdf',
    'https://doi.org/10.48550/arXiv.2504.12345v3',
  ]) assert.equal(parseArxivId(first + second), null, first + second)
  for (const single of [
    'https://arxiv.org/pdf/2501.00007v2.pdf?download=1#page=8',
    'https://arxiv.org/html/2501.00007v2#S3.SS1',
    'https://doi.org/10.48550/arXiv.2501.00007v2?source=reader',
    'https://arxiv.org/abs/2501.00007v2?ref=https://arxiv.org/abs/2504.12345',
  ]) assert.deepEqual(parseArxivId(single), { id: '2501.00007', version: '2' })
})
