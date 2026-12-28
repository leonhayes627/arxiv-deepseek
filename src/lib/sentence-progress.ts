import { createHash } from 'node:crypto'
import path from 'node:path'
import { readJson, writeJson } from './fsx'
import type { Segment } from './types'

type SentenceValues = readonly (string | null)[]

export interface SentenceProgress {
  has(seg: Segment): boolean
  get(seg: Segment, scope: string): SentenceValues | undefined
  save(seg: Segment, scope: string, values: SentenceValues): Promise<void>
  clear(seg: Segment): Promise<void>
}

interface Entry {
  id: number
  source: string
  scope: string
  values: SentenceValues
}

const digest = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const sha = (s: unknown) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)

function validValues(values: unknown): values is SentenceValues {
  return Array.isArray(values) && values.length >= 2 && values.length <= 4096 &&
    values.some(v => v === null) && values.some(v => typeof v === 'string') &&
    values.every(v => v === null || (typeof v === 'string' && v.length <= 131072 && v.trim()))
}

// Partial replies are local to one edition of a translation. Snapshots
// retain the edition, while an explicit full retranslation starts a new
// one. Only the caller's validated reply strings go to disk, never prompts,
// credentials or glossary entries. The caller checks every reply again.
export async function openSentenceProgress(dir: string, id: string, edition: string, model: string): Promise<SentenceProgress> {
  const file = path.join(dir, 'sentences-' + digest(id, edition).slice(0, 24) + '.json')
  const entries = new Map<number, Entry>()
  const saved = await readJson<{ rows: Entry[]; checksum: string } | undefined>(file, undefined, true)
  const damaged = () => new Error('本地分句断点损坏，已保留原文件并停止请求。请检查本地存储，避免重复计费。')
  if (saved !== undefined) {
    if (!Array.isArray(saved?.rows) || saved.checksum !== digest(id, edition, saved.rows)) throw damaged()
    for (const row of saved.rows) {
      if (!Number.isSafeInteger(row?.id) || entries.has(row.id) || !sha(row.source) ||
          !sha(row.scope) || !validValues(row.values)) throw damaged()
      entries.set(row.id, row)
    }
  }

  const source = (s: Segment) => digest(id, edition, model, s.id, s.file, s.start, s.end,
    s.kind, s.payload, s.tokens, s.optionalCaption, s.runningTitle)
  function has(seg: Segment) {
    const entry = entries.get(seg.id)
    return !!entry && entry.source === source(seg)
  }
  function publish() {
    // writeJson captures the complete snapshot before yielding and queues
    // replacements of this path in order, even with concurrent workers.
    const rows = [...entries.values()]
    return writeJson(file, { rows, checksum: digest(id, edition, rows) })
  }
  return {
    has,
    get(seg, scope) {
      const entry = entries.get(seg.id)
      if (entry && has(seg) && entry.scope === digest(scope)) return entry.values.slice()
    },
    async save(seg, scope, values) {
      if (!validValues(values)) throw new Error('分句断点无效，已停止后续请求。')
      entries.set(seg.id, { id: seg.id, source: source(seg), scope: digest(scope), values: values.slice() })
      await publish()
    },
    async clear(seg) {
      if (has(seg) && entries.delete(seg.id)) await publish()
    },
  }
}
