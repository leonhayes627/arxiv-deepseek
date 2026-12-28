import type { TextCorrection } from './corrections'

export interface DraftChange extends TextCorrection { sourceTag: string }
/** Match a complete preview before changing any editor state. A server
 * can replace the tag only after recognizing an earlier unfilled label. */
export function importedDraft(changes: DraftChange[], checked: unknown, available: ReadonlySet<number>) {
  const mismatch = () => new Error('草稿包含未能匹配的段落，请核对译本。')
  if (!Array.isArray(checked) || !changes.length || checked.length !== changes.length) throw mismatch()
  const seen = new Set<number>()
  const items: DraftChange[] = []
  let same = 0, rebased = 0
  for (const [i, change] of changes.entries()) {
    const result = checked[i]
    if (!result || !available.has(result.id) || seen.has(result.id)) throw mismatch()
    seen.add(result.id)
    const tag = result.currentSourceTag
    if (tag !== undefined && (typeof tag !== 'string' || !/^[a-f0-9]{64}$/.test(tag) || tag === change.sourceTag)) {
      throw mismatch()
    }
    if (result.alreadyPresent !== undefined) {
      if (!tag || result.alreadyPresent !== true) throw mismatch()
      same++
      continue
    }
    if (tag) rebased++
    items.push({ ...change, id: result.id, sourceTag: tag ?? change.sourceTag })
  }
  return { items, same, rebased }
}

export const draftSizeLimit = 4 * 1024 * 1024
// Valid paragraph text can double in size when quotes are escaped in
// transit. The TXT also carries the original text, which never goes on the wire.
export const reviewRequestLimit = 2 * draftSizeLimit
type DraftRow = DraftChange & { position: number; original: string }

/** Human-readable UTF-8. Prefix every line, including blank draft lines,
 * so arbitrary text cannot be mistaken for another paragraph header. */
export function writeDraft(paper: string, updatedAt: string, rows: DraftRow[]) {
  const lines = ['arXiv ' + paper + ' · 校对草稿', '译本版本 ' + updatedAt, '草稿格式 2']
  for (const row of rows) {
    lines.push('', `第 ${row.position} 段 · 编号 ${row.id}`, '校验 ' + row.sourceTag,
      '原文　' + row.original.replace(/\s+/g, ' ').trim())
    for (const line of row.text.split(/\r\n?|\n/)) lines.push('译文　' + line)
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n'
}

export function readDraft(paper: string, text: string): DraftChange[] {
  if (text.length > draftSizeLimit || new TextEncoder().encode(text).byteLength > draftSizeLimit) {
    throw new Error('草稿文件过大，请按完整段落分批导入。')
  }
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n')
  const invalid = () => new Error('草稿格式不完整。请选择新版校对窗口导出的 TXT，旧版草稿可手动复制。')
  if (lines[0] !== 'arXiv ' + paper + ' · 校对草稿') throw new Error('草稿与论文编号、版本或排版方式不匹配。')
  if (!lines[1]?.startsWith('译本版本 ') || lines[2] !== '草稿格式 2') throw invalid()
  const seen = new Set<number>()
  const edits: DraftChange[] = []
  let i = 3
  while (i < lines.length) {
    if (lines[i++] !== '') throw invalid()
    const heading = /^第 [1-9]\d{0,8} 段 · 编号 (\d{1,9})$/.exec(lines[i++] ?? '')
    const tag = /^校验 ([a-f0-9]{64})$/.exec(lines[i++] ?? '')
    if (!heading || !tag || !lines[i++]?.startsWith('原文　')) throw invalid()
    const id = Number(heading[1])
    if (seen.has(id)) throw new Error('草稿里含有重复的段落编号，未导入任何修改。')
    seen.add(id)
    const draft = []
    while (lines[i]?.startsWith('译文　')) draft.push(lines[i++].slice(3))
    if (!draft.length) throw invalid()
    edits.push({ id, text: draft.join('\n'), sourceTag: tag[1] })
  }
  if (!edits.length) throw invalid()
  return edits
}
