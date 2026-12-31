import { collectMacroSpecs, scanLatex, titleText, type RawSegment } from './scan'
import { noteSize } from './inline-prose'
import { preserveIdentifiers, restorePayload, toReadable } from './restore'
import { documentOrder, inputExists, paperNames, sourceResolver } from './document'
import { floatMacroEvents } from './inputs'
import { splitAtBoundaries } from './cache-match'
import { afterTableRule } from './table-arguments'
import { displayPayloads, standaloneLabel, translateTableLabel } from './table-label'
import { codeLabel, modelSettingLabel, verifyPaperNames } from './identifiers'
import { plainTaskAction, shortProse, symbolicHeading } from '../translation-selection'
import { taskLabels } from '../translation-actions'
import { localShortLabel } from '../translation-labels'
import type { PaperMeta, Segment } from '../types'

/** Isolated product names and API signatures are meant to stay verbatim.
 * A paragraph or a table cell containing an explanation still needs a translation. */
export function literalLabel(kind: Segment['kind'], latex: string) {
  const text = latex.trim()
  if (kind === 'heading') return /^[A-Z][A-Za-z0-9.+-]*[a-z][A-Z][A-Za-z0-9.+-]*$/.test(text) ||
    /^(?:BERT|GPT|CLIP|T5|LSTM|BART|RoBERTa|GPT-\d+(?:\.\d+)?)$/.test(text)
  if (kind === 'cell' && /^(?:[A-Z]{1,6}\d{1,8}\\_)[A-Z]{1,5}\d{0,8}$/.test(text)) return true
  if (kind === 'cell' && referenceNames(text)) return true
  if (codeLabel(text) || (kind === 'cell' && modelSettingLabel(text))) return true
  if (kind !== 'cell' || !/[A-Za-z0-9_]\s*\(/.test(text)) return false
  return /^\\texttt\{[^{}\r\n]+\}(?:\s*[,;/]\s*\\texttt\{[^{}\r\n]+\})*$/.test(text)
}

// Bibliographic cells can consist entirely of surnames. Require a citation
// cue and check every component. "Risk \& Uncertainty" and "Smith et al.
// estimate returns" still contain translatable language.
function referenceNames(text: string) {
  if (text.length > 384 || !(/\bet al\./.test(text) || /, [A-Z][a-z-]+ \\& [A-Z]/.test(text))) return false
  return text.split(/\s*\/\s*/).every(group =>
    group.replace(/ et al\.$/, '').split(/\s*(?:,|\\&)\s*/).every(name =>
      /^(?:(?:De|Van|Von|de|van|von) )?[A-Z][a-zA-Z']+(?:-[A-Z][a-zA-Z']+)*$/.test(name)))
}

// A single ordinary-looking word can be a system's proper name. Require
// independent evidence from the title and the authors' introduction or
// an explicit model-name macro. The abstract scanner omits opaque macros.
function namedSystem(text: string, meta: PaperMeta, names: Map<string, string>) {
  const name = text.trim()
  const title = meta.title?.replace(/^\s*(?:\\(?:centering|large|Large|bfseries|sffamily)\b\s*)*/, '')
  if (!/^[A-Z][a-z]{2,48}$/.test(name) || !title?.startsWith(name + ':')) return false
  if (['method', 'model', 'modelname', 'methodname', 'ourmodel', 'ourmethod'].some(k => names.get(k) === name)) return true
  return new RegExp('\\b[Ww]e (?:introduce|present|propose|develop) ' + name + '\\b').test(meta.abstract ?? '')
}

// In older scans the space and letter of a word accent were part of
// the prose. Move them into the marker only if both sides match exactly.
// Never guess at a changed name or absorb a character from a user edit.
function wordAccentCache(raw: RawSegment, old: Segment | null | undefined) {
  if (!old?.zhPayload || raw.tokens.length !== old.tokens.length || raw.payload === old.payload) return old
  let payload = old.payload, zhPayload = old.zhPayload
  for (const [n, token] of raw.tokens.entries()) {
    const prev = old.tokens[n]
    if (token.raw === prev.raw) continue
    if (token.kind !== 'cmd' || prev.kind !== 'cmd' || !/^\\[Huvckrbd][ \t]+[A-Za-z]$/.test(token.raw) ||
        token.raw.slice(0, 2) !== prev.raw) return old
    const marker = '⟦' + n + '⟧'
    const before = marker + token.raw.slice(2)
    if (!payload.includes(before) || !zhPayload.includes(before) ||
        zhPayload.indexOf(marker) !== zhPayload.lastIndexOf(marker)) return old
    payload = payload.replace(before, marker)
    zhPayload = zhPayload.replace(before, marker)
  }
  if (payload !== raw.payload) return old
  return { ...old, tokens: raw.tokens, payload, zhPayload }
}

// A saved edit may predate grouping an unbraced accent with its letter.
// Keep its old placeholders only when the entire original signature matches.
function cachedAccents(raw: RawSegment, old?: Segment | null): RawSegment {
  if (!old?.zhPayload || raw.tokens.length !== old.tokens.length) return raw
  const split = new Map<number, string>()
  for (const [n, token] of raw.tokens.entries()) {
    const prev = old.tokens[n]
    if (prev.raw === token.raw) continue
    if (token.kind !== 'cmd' || prev.kind !== 'cmd' || !/^\\['"\x60^~.][A-Za-z]$/.test(token.raw) ||
        prev.raw !== token.raw.slice(0, -1)) return raw
    split.set(n, token.raw.at(-1)!)
  }
  if (!split.size) return raw
  const payload = raw.payload.replace(/⟦(\d+)⟧/g, (marker, id) => marker + (split.get(Number(id)) || ''))
  if (payload !== old.payload) return raw
  return { ...raw, payload, tokens: raw.tokens.map((token, i) => split.has(i)
    ? { ...token, raw: token.raw.slice(0, -1), display: '' } : token) }
}

// Before prompt fields became one token, their braces and underscores
// each had a token ID. Reconstruct that exact signature from the *current*
// source only. A changed field or marker must still fail the cache match.
function cachedFieldTokens(raw: RawSegment, previous: Segment | null | undefined): RawSegment {
  if (!previous?.zhPayload || previous.tokens.length <= raw.tokens.length ||
      !raw.tokens.some(t => t.kind === 'other' && /^(?:\\\{.+\\\}$|[A-Z]\\lowercase\{)/.test(t.raw))) return raw
  const tokens: RawSegment['tokens'] = []
  const marker = (t: RawSegment['tokens'][number]) => '⟦' + (tokens.push(t) - 1) + '⟧'
  const payload = raw.payload.replace(/⟦(\d+)⟧/g, (placeholder, n) => {
    const t = raw.tokens[Number(n)]
    if (!t) return placeholder
    if (t.kind === 'other' && /^[A-Z]\\lowercase\{[a-z]\}(?:~|[ \t]+)[IVXLCDM]+$/.test(t.raw)) {
      return t.raw.replace(/\\lowercase\{|\}/g, raw => marker({ kind: 'cmd', raw, display: '' }))
    }
    if (t.kind !== 'other' || !/^\\\{[A-Za-z](?:[A-Za-z0-9.:-]|\\_){0,79}\\\}$/.test(t.raw)) return marker(t)
    return t.raw.replace(/\\[{}_]/g, raw => marker({ kind: 'other', raw, display: '' }))
  })
  if (payload !== previous.payload || tokens.length !== previous.tokens.length ||
      tokens.some((t, i) => t.kind !== previous.tokens[i]?.kind || t.raw !== previous.tokens[i].raw)) return raw
  return { ...raw, payload, tokens }
}

// An inserted comment can move every paragraph by the same number of bytes.
// A final paragraph before \end{document} can include the trailing newline.
// A subsequent paragraph turns that newline into a separator. Ignore just
// this trailing whitespace in the lookup, never in the actual output range.
// Repeated originals remain ambiguous unless their exact position matches.
function uniqueOriginals(cached: Segment[]) {
  const byFile = new Map<string, Map<string, Segment | null>>()
  for (const row of cached) {
    if (!row.origLatex) continue
    const index = byFile.get(row.file) ?? new Map<string, Segment | null>()
    const key = row.origLatex.trimEnd()
    index.set(key, index.has(key) ? null : row)
    byFile.set(row.file, index)
  }
  return byFile
}

// Legacy scans included the last hyphen penalty's numeric assignment
// in the title. Preserve an exact saved span for draft and cache matching,
// but never expose its typesetting instruction as text in the reader.
function legacyTitle(raw: RawSegment, file: string, source: string, previous: Map<string, Segment>) {
  if (raw.kind !== 'title') return raw
  const prefix = /\\(?:ex)?hyphenpenalty(=[+-]?\d{1,6}[ \t]+)$/.exec(source.slice(Math.max(0, raw.start - 64), raw.start))?.[1]
  if (!prefix) return raw
  const start = raw.start - prefix.length, old = previous.get(file + ':' + start)
  if (old?.kind !== 'title' || old.end !== raw.end || old.origLatex !== source.slice(start, raw.end) ||
      old.payload !== prefix.trim() + ' ' + raw.payload || !old.zhPayload?.startsWith(prefix.trim() + ' ')) return raw
  return { ...raw, start, payload: old.payload }
}

// Remove balanced title notes from the library card only. The complete
// row, token positions, acknowledgements and editor draft stay intact.
const titleNote = /^\\(?:thanks|footnote(?:text)?)\s*(?:\[[^\]]*\]\s*)?\{$/
export function translatedTitle(row: Segment) {
  if (!row.zhPayload || !row.tokens.some(t => titleNote.test(t.raw))) return row.zhText
  let depth = 0, start = 0, result = ''
  for (const m of row.zhPayload.matchAll(/⟦(\d+)⟧/g)) {
    const raw = row.tokens[Number(m[1])]?.raw ?? ''
    if (!depth && titleNote.test(raw)) result += row.zhPayload.slice(start, m.index)
    else if (!depth) continue
    if (raw.endsWith('{') && raw !== '\\{') depth++
    else if (raw === '}' && --depth === 0) start = m.index + m[0].length
  }
  return !depth && start ? toReadable(result + row.zhPayload.slice(start), row.tokens, 'zh').trim() || row.zhText : row.zhText
}

/** Only follow zero-argument figures called in the selected document. */
function invokedFloats(sources: Map<string, string>, main: string) {
  const found = new Map<string, Set<number>>()
  if (![...sources.values()].some(s => /\\(?:newcommand|[g]?def)\b/.test(s) &&
      /\\begin\s*\{(?:figure|table)\*?\}/.test(s) && /\\caption(?:of)?\b/.test(s))) return found
  const resolve = sourceResolver(sources)
  const events: ReturnType<typeof floatMacroEvents> = []
  for (const [file, source] of sources) {
    const list = floatMacroEvents(file, source, inputExists(sources, main, file, resolve))
    if (list.length + events.length > 32768) return found
    events.push(...list)
  }
  if (!events.some(e => e.kind === 'definition')) return found
  const ordered = documentOrder(main, sources, events)
  const definitions = new Map<string, typeof events[number] | null>()
  for (const e of ordered) {
    if (e.kind === 'definition' || e.kind === 'other') {
      definitions.set(e.name, e.kind === 'definition' && !definitions.has(e.name) ? e : null)
    }
  }
  let body = false
  const active = new Set<string>()
  for (const e of ordered) {
    if (e.kind === 'document') body = true
    if (e.kind === 'definition') active.add(e.name)
    if (!body || e.kind !== 'call' || !active.has(e.name)) continue
    const def = definitions.get(e.name)
    if (!def) continue
    if (!found.has(def.file)) found.set(def.file, new Set())
    found.get(def.file)!.add(def.start)
  }
  return found
}

/** Rescan the live source. Byte ranges from an earlier scanner or paper revision are not reusable. */
export function prepareSegments(sources: Map<string, string>, cached: Segment[], meta: PaperMeta, main: string) {
  const names = paperNames(sources.values())
  const verifyName = names.size ? verifyPaperNames(sources, main) : undefined
  const macros = collectMacroSpecs(sources.values())
  macros.titleNames = names
  // Printed labels in existing translations may occupy one opaque token.
  // Retain that signature for this manuscript when rereading a paid result.
  const hasProse = [...macros.values()].some(spec => spec.mode === 'prose')
  for (const row of cached) {
    const saved = row.zhPayload || row.reviewed
    // Whole-token footnotes can occur in untranslated model-name cells.
    // Keep the same boundaries for completed rows during offline upgrades.
    const literal = hasProse && row.status === 'done' && row.enText === row.zhText
    if (!saved && !literal && !macros.has('hl')) continue
    for (const token of row.tokens) {
      const name = /^\\([A-Za-z@]+)\s*(?:\[[^\]\r\n]{0,512}\]\s*)?\{[\s\S]*\}$/.exec(token.raw)?.[1]
      if (!name) continue
      if (saved && noteSize.test(name)) (macros.opaqueNotes ??= new Set()).add(token.raw)
      const spec = macros.get(name)
      if (spec?.mode === 'highlight' || (spec?.mode === 'prose' && (saved || literal))) {
        (spec.opaque ??= new Set()).add(token.raw)
        continue
      }
      if (!saved) continue
      if (spec?.mode === 'last' || spec?.mode === 'format' && spec.checklist) {
        // A single manuscript can contain both empty answer marks and
        // explanations. Preserve only the old whole-token invocations.
        (spec.opaque ??= new Set()).add(token.raw)
      } else if (spec?.mode === 'format') macros.delete(name)
    }
  }
  const previous = new Map(cached.map(s => [s.file + ':' + s.start, s]))
  const movable = uniqueOriginals(cached)
  for (const s of cached) {
    const source = sources.get(s.file) ?? ''
    const field = afterTableRule(s, source)
    if (field && field.start < field.end) previous.set(field.file + ':' + field.start, field)
    for (const part of splitAtBoundaries(s, source)) {
      previous.set(part.file + ':' + part.start, part)
    }
  }
  const printed = invokedFloats(sources, main)
  const byFile = new Map<string, Segment[]>()
  const includedTitles: { file: string; start: number; text: string }[] = []
  const resolve = sourceResolver(sources)
  let id = 0
  for (const [file, source] of sources) {
    const scan = scanLatex(source, false, undefined, macros, 0, inputExists(sources, main, file, resolve), undefined, printed.get(file))
    const candidates = movable.get(file)
    const counts = new Map<string, number>()
    if (candidates) for (const raw of scan.segments) {
      const original = source.slice(raw.start, raw.end).trimEnd()
      counts.set(original, (counts.get(original) ?? 0) + 1)
    }
    if (file === main) {
      meta.title ??= scan.title || undefined
      meta.abstract ??= scan.abstract
      if (!meta.authors?.length) meta.authors = scan.authors
    } else if (!meta.title && scan.title) {
      const heading = scan.segments.find(s => s.kind === 'title' && !s.runningTitle)
      if (heading) includedTitles.push({ file, start: heading.start, text: scan.title })
    }
    let tasks: ReturnType<typeof taskLabels> | undefined
    const rows = scan.segments.map(raw => {
      raw = legacyTitle(raw, file, source, previous)
      const origLatex = source.slice(raw.start, raw.end)
      const direct = previous.get(file + ':' + raw.start)
      const key = origLatex.trimEnd()
      const saved = direct?.origLatex?.trimEnd() === key ? direct :
        counts.get(key) === 1 ? candidates?.get(key) : undefined
      const old = wordAccentCache(raw, saved)
      raw = cachedAccents(cachedFieldTokens(raw, old), old)
      for (const t of raw.tokens) {
        const name = /^\\([A-Za-z]+)(?:\{\})?$/.exec(t.raw)?.[1]
        if (t.kind === 'cmd' && name && names.has(name)) {
          t.display = names.get(name)!
          verifyName?.(t)
        }
      }
      const row: Segment = { ...raw, file, id: id++, origLatex,
        enText: toReadable(raw.payload, raw.tokens, 'en'), status: 'pending', attempts: 0 }
      if (!old?.zhPayload && literalLabel(row.kind, origLatex)) {
        return { ...row, zhLatex: origLatex, zhText: row.enText, status: 'done' as const }
      }
      const local = !old?.reviewed && !old?.zhPayload &&
        (!old || old.status !== 'done' || old.zhText === old.enText)
      let label = local && localShortLabel(row)
      if (!label && !old?.reviewed) {
        if (raw.kind === 'cell') {
          label = translateTableLabel(raw.payload, source, raw.start)
          if (!label && local && !raw.tokens.length && origLatex.trim() === raw.payload) {
            label = (tasks ??= taskLabels(source)).get(raw.start)
          }
        } else if (raw.kind === 'para') label = standaloneLabel(raw.payload)
      }
      if (label && (!old?.zhPayload || old.zhPayload === label)) {
        const restored = restorePayload(label, raw.tokens, origLatex)
        if (restored.ok) return { ...row, zhPayload: label, zhLatex: restored.latex,
          attempts: old?.attempts ?? 0,
          ...((!old?.zhPayload || old.localLabel) && !old?.attempts ? { localLabel: true as const } : {}),
          zhText: toReadable(label, raw.tokens, 'zh'), status: 'done' as const }
      }
      // Earlier scans classified several captions and cells as prose. This is
      // unambiguous at the original position, but never infer it after a move.
      if (!old || (old.kind !== raw.kind && !(saved === direct && old.origLatex === origLatex && old.kind === 'para' &&
        (raw.kind === 'caption' || raw.kind === 'cell'))) ||
        raw.payload !== old.payload || old.tokens.length !== raw.tokens.length ||
        raw.tokens.some((t, i) => t.raw !== old.tokens[i]?.raw)) return row
      if (old.zhPayload) {
        const zhPayload = old.reviewed ? old.zhPayload : preserveIdentifiers(raw.payload, old.zhPayload, raw.tokens, { cached: true })
        const restored = restorePayload(zhPayload, raw.tokens, origLatex)
        if (restored.ok) Object.assign(row, { status: 'done', attempts: old.attempts, reviewed: old.reviewed || undefined,
          ...(old.localLabel && !old.reviewed && !old.attempts && old.zhPayload === zhPayload ? { localLabel: true } : {}),
          zhPayload, zhLatex: restored.latex, zhText: toReadable(zhPayload, raw.tokens, 'zh') })
      } else if (old.status === 'done' && !old.zhPayload && old.zhText === old.enText) {
        // A formerly skipped sentence must first surface in the free scan.
        // checkResume won't charge for a row the user last saw as complete.
        if (!old.reviewed && symbolicHeading(row)) row.error = '旧版将这条标题或图注保留为原文'
        else if (!old.reviewed && (shortProse(row) || plainTaskAction(row))) row.error = '旧版将这句正文保留为原文'
        else Object.assign(row, { status: 'done', zhLatex: origLatex, zhText: row.enText,
          ...(old.reviewed ? { reviewed: true } : {}) })
      } else if (old.status === 'fallback' && old.error) {
        row.error = old.error
      }
      return row
    })
    for (const row of rows) {
      if (row.kind !== 'title') continue
      if (!row.runningTitle && row.origLatex && /\\(?:thanks|footnote(?:text)?)\b/.test(row.origLatex)) {
        if (file === main && scan.title && meta.title === titleText(row.origLatex, false)) meta.title = scan.title
        if (row.zhText && meta.titleZh === row.zhText) meta.titleZh = translatedTitle(row)
      }
      if (!row.zhText || !row.enText || !row.payload.startsWith('=')) continue
      const visible = displayPayloads(row, source)
      if (visible.payload === row.payload || !visible.zhPayload) continue
      const titleZh = toReadable(visible.zhPayload, row.tokens, 'zh')
      if (!row.runningTitle && meta.titleZh === row.zhText) meta.titleZh = titleZh
      row.enText = toReadable(visible.payload, row.tokens, 'en')
      row.zhText = titleZh
    }
    byFile.set(file, rows)
  }
  // Do not pick the first title file from an archive. It can contain
  // unused drafts and sample articles alongside the included front matter.
  if (!meta.title && includedTitles.length) {
    const used = documentOrder(main, sources, includedTitles)
    if (used.length === 1) meta.title = used[0].text
  }
  // A chapter file can be listed before the main document. Wait until
  // title and abstract extraction is complete to make this decision.
  for (const rows of byFile.values()) for (const row of rows) {
    if (row.kind === 'heading' && row.status === 'pending' && row.origLatex && namedSystem(row.origLatex, meta, names)) {
      row.status = 'done'
      row.zhLatex = row.origLatex
      row.zhText = row.enText
      delete row.error
    }
  }
  return byFile
}
