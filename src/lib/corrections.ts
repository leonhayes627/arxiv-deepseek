
import { createHash } from 'node:crypto'
import { codeLabel } from './latex/identifiers'
import { preserveIdentifiers, restorePayload, toReadable } from './latex/restore'
import { dataProblem } from './translation-values'
import { bindingProblem } from './translation-bindings'
import { referenceOrder } from './translation-markers'
import { changedCodeCall, translationEnvelopeProblem, unchangedReviewData } from './translation-review'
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
  restoreCode?: true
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
  // Offer only a complete source field that round-trips exactly through
  // the same marker restoration the editor uses. Never trust a client flag.
  const restoreCode = row.kind === 'cell' && row.zhPayload?.startsWith('⟦0⟧') &&
    row.zhPayload.endsWith('⟦' + (row.tokens.length - 1) + '⟧') && codeLabel(row.origLatex, true) && changedCodeCall(row) &&
    !/[\\\u0000-\u001f\ufffd]| {2}/.test(row.payload) && row.payload.trim() === row.payload &&
    restorePayload(row.payload, row.tokens, row.origLatex).latex === row.origLatex.trim()
  return {
    sourceTag: sourceTag(row),
    original: row.payload,
    translation: row.zhPayload || row.payload,
    tokens: row.tokens.map(t => ({ kind: labels[t.kind], value: (t.display || t.raw).slice(0, 200) })),
    ...(restoreCode ? { restoreCode: true } : {}),
  }
}

/** Re-scanning can renumber a paragraph when a new file or caption
 * becomes visible. Remap a draft only by an exact, unique source tag. */
function draftTargets(rows: Segment[], edits: unknown, local: boolean) {
  if (!Array.isArray(edits) || !edits.length || edits.length > rows.length) throw new Error('未找到草稿对应的段落。')
  const index = new Map<string, Segment | null>()
  const add = (tag: string, row: Segment) => index.set(tag, index.has(tag) ? null : row)
  for (const row of rows) {
    add(sourceTag(row), row)
    // A dictionary can fill an untranslated label during a free rebuild.
    // Only the import preview may recognize its exact pre-fill signature.
    if (local && row.localLabel === true && row.status === 'done' && !row.reviewed &&
        row.attempts === 0 && row.zhPayload && !row.runningTitle) {
      add(sourceTag({ ...row, zhPayload: undefined }), row)
    }
  }
  const seen = new Set<number>()
  return edits.map(edit => {
    const row = index.get(edit?.sourceTag)
    if (!row) throw new Error('部分草稿与当前原文、标记或已有译文不一致。请确认版本，旧译本可先免费重新编译。')
    if (seen.has(row.id)) throw new Error('草稿中有重复的段落，请核对后再试。')
    seen.add(row.id)
    return { row, text: edit.text, prior: edit.sourceTag }
  })
}

export function matchDraft(rows: Segment[], edits: unknown) {
  return draftTargets(rows, edits, false).map(({ row, text, prior }) => ({ id: row.id, text, sourceTag: prior }))
}

export function checkedDraft(rows: Segment[], edits: unknown) {
  return draftTargets(rows, edits, true).map(({ row, text, prior }) => {
    const tag = sourceTag(row)
    const currentSourceTag = tag !== prior ? tag : undefined
    if (currentSourceTag && text === row.zhPayload) {
      return { id: row.id, zh: row.zhText, alreadyPresent: true, currentSourceTag }
    }
    const [checked] = correctedRows([row], [{ id: row.id, text, sourceTag: tag }])
    return { id: row.id, zh: checked.zhText, ...(currentSourceTag ? { currentSourceTag } : {}) }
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
  const codeOnly = !/\p{Script=Han}/u.test(text)
  if (/[\\\u0000-\u001f\ufffd]/.test(text) ||
      (codeOnly && (!info.restoreCode || input !== info.original || text !== info.original))) {
    throw new Error('请输入单段中文纯文本，保留原有编号标记。纯代码段可原样复制带标记的原文。')
  }
  const restored = restorePayload(text, row.tokens, row.origLatex)
  if (!restored.ok || !restored.latex) throw new Error(restored.reason || '译文格式有误。')
  if (codeOnly && restored.latex !== row.origLatex!.trim()) throw new Error('请保留完整原代码及所有编号标记。')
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
  const next: Segment = { ...row, zhPayload: text, zhLatex: restored.latex, zhText: toReadable(text, row.tokens, 'zh'),
    status: 'done', reviewed: true, error: undefined }
  delete next.localLabel
  return next
}
