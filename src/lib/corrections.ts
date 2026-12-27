
import { createHash } from 'node:crypto'
import { preserveIdentifiers, restorePayload, toReadable } from './latex/restore'
import { dataProblem } from './translation-values'
import { bindingProblem } from './translation-bindings'
import { referenceOrder } from './translation-markers'
import { translationEnvelopeProblem, unchangedReviewData } from './translation-review'
import type { Segment } from './types'

export interface TextCorrection { id: number; text: string; sourceTag?: string }
export class CorrectionError extends Error {
  constructor(readonly invalidId: number, message: string) { super(message) }
}
export interface EditInfo {
  sourceTag: string
  original: string
  translation: string
  tokens: { kind: string; value: string }[]
}

// A draft may be reopened after the PDF has been rebuilt. Bind it to
// the source and the prior translation, not the time the PDF was written.
function sourceTag(row: Segment) {
  return createHash('sha256').update(JSON.stringify([
    row.file, row.start, row.end, row.origLatex, row.payload,
    row.tokens.map(t => [t.kind, t.raw]), row.zhPayload ?? '',
  ])).digest('hex')
}

export function editInfo(row: Segment): EditInfo {
  if (row.id < 0 || row.runningTitle || !row.origLatex || !row.payload || row.status === 'pending') {
    throw new Error('该段暂不能校对。')
  }
  const labels = { math: '公式', cite: '文献', ref: '引用', verb: '代码', align: '对齐', comment: '注释', cmd: '格式', other: '标记' }
  return {
    sourceTag: sourceTag(row),
    original: row.payload,
    translation: row.zhPayload || row.payload,
    tokens: row.tokens.map(t => ({ kind: labels[t.kind], value: (t.display || t.raw).slice(0, 200) })),
  }
}

/** Re-scanning can renumber a paragraph when a new file or caption
 * becomes visible. Remap a draft only by an exact, unique source tag. */
export function matchDraft(rows: Segment[], edits: unknown) {
  if (!Array.isArray(edits) || !edits.length || edits.length > rows.length) throw new Error('未找到草稿对应的段落。')
  const index = new Map<string, number | null>()
  for (const row of rows) {
    const tag = sourceTag(row)
    index.set(tag, index.has(tag) ? null : row.id)
  }
  return edits.map(edit => {
    const id = index.get(edit?.sourceTag)
    if (id == null) throw new Error('部分草稿与当前原文、标记或已有译文不一致。请确认版本，旧译本可先免费重新编译。')
    return { id, text: edit.text, sourceTag: edit.sourceTag }
  })
}

/** Construct new in-memory rows. No file is touched if any edit is invalid.
 * Plain text only. The source, version, offsets and TeX tokens come from disk. */
export function correctedRows(rows: Segment[], edits: unknown) {
  if (!Array.isArray(edits) || !edits.length || edits.length > rows.length) throw new Error('请先选择需要校对的段落。')
  const index = new Map(rows.map(row => [row.id, row]))
  const seen = new Set<number>()
  return edits.map((edit): Segment => {
    const row = index.get(edit?.id)
    if (!row || seen.has(row.id)) throw new Error('段落编号无效或重复，请刷新后重试。')
    if (typeof edit.text !== 'string') throw new CorrectionError(row.id, '译文应为纯文本。')
    if (edit.sourceTag !== undefined && edit.sourceTag !== sourceTag(row)) {
      throw new CorrectionError(row.id, '草稿与当前原文、标记或已有译文不一致。请确认论文版本，旧译本可先免费重新编译。')
    }
    seen.add(row.id)
    try { return correctedRow(row, edit.text) }
    catch (error) { throw new CorrectionError(row.id, error instanceof Error ? error.message : '译文格式有误。') }
  })
}

function correctedRow(row: Segment, input: string): Segment {
  const info = editInfo(row)
  const text = input.trim().replace(/⟦\s*(\d+)\s*⟧/g, '⟦$1⟧').replace(/[ \t]+/g, ' ')
  if (!text || text === info.translation) throw new Error('译文尚未修改。')
  if (!/\p{Script=Han}/u.test(text) || /[\\\u0000-\u001f\ufffd]/.test(text)) {
    throw new Error('请输入单段中文纯文本，公式和命令请保留原有编号标记。')
  }
  const restored = restorePayload(text, row.tokens, row.origLatex)
  if (!restored.ok || !restored.latex) throw new Error(restored.reason || '译文格式有误。')
  const marks = (s: string) => (s.match(/⟦\d+⟧/g) ?? []).join('')
  if (restored.reordered && marks(text) !== marks(info.translation) && !referenceOrder(row.payload, text, row.tokens)) {
    throw new Error('请保持公式、引用及格式标记的顺序。')
  }
  if (preserveIdentifiers(row.payload, text, row.tokens) !== text) throw new Error('请勿修改受保护的标识符或路径。')
  const envelope = translationEnvelopeProblem(row, text)
  if (envelope) throw new Error(envelope)
  const binding = bindingProblem(row.payload, text, row.tokens)
  if (binding) throw new Error(binding)
  const problem = dataProblem(row.payload, text, row.tokens)
  if (problem && !unchangedReviewData(row, text)) throw new Error(problem)
  return { ...row, zhPayload: text, zhLatex: restored.latex, zhText: toReadable(text, row.tokens, 'zh'),
    status: 'done', reviewed: true, error: undefined }
}
