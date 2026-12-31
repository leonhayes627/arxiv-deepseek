import { decodeTex, missingChapter } from './latex/source'
import { collectMacroSpecs, scanLatex } from './latex/scan'
import fs from 'node:fs/promises'
import path from 'node:path'
import { findMainTex, shouldTranslateFile } from './arxiv'
import { listFiles } from './fsx'
import { alternateJobName, documentOrder, inputExists, mathNotation, paperNames, sourceResolver, texExtension } from './latex/document'
import { readReferences } from './latex/references'
import { objectLabels } from './latex/reader-objects'
import { algorithmRows, algorithmToken } from './latex/reader-algorithm'
import { answerMark, printedArgument } from './latex/inline-prose'
import { readableMath, toReadable } from './latex/restore'
import { codeLabel, modelSettingLabel } from './latex/identifiers'
import { displayPayloads } from './latex/table-label'
import { activeSourceDir, buildDir } from './paths'
import { conservativeReview } from './translation-review'
import type { ProtectedToken, Segment } from './types'

interface ReaderRow extends Segment {
  equationLabels?: string[]
  equationTags?: string[]
}

// A PDF puts footnote prose at the bottom of the page. In plain text
// it otherwise fuses with the surrounding sentence. Pair actual wrapper
// tokens only, keeping nested emphasis and any explicit number intact.
function inlineNotes(tokens: ProtectedToken[]) {
  if (!tokens.some(t => /^\\(?:footnote(?:text|mark)?|thanks)\b/.test(t.raw))) return
  const labels = new Map<number, { en: string; zh: string }>()
  const stack: number[] = []
  const opening = /^\\(?:footnote(?:text)?|thanks)\s*(?:\[(\d{1,4})\]\s*)?\{$/
  for (const [i, token] of tokens.entries()) {
    if (token.kind !== 'cmd') continue
    const { raw } = token
    const mark = /^\\footnotemark\s*\[(\d{1,4})\](?:\{\})?$/.exec(raw)
    if (mark) labels.set(i, { en: ' [Note ' + mark[1] + ']', zh: '〔注 ' + mark[1] + '〕' })
    if (raw.startsWith('}')) {
      const start = stack.pop()
      if (start !== undefined && raw === '}' && !token.display) {
        const note = opening.exec(tokens[start].raw)
        if (note && !tokens[start].display) {
          const n = note[1] ? ' ' + note[1] : ''
          labels.set(start, { en: ' [Note' + n + '\u2002', zh: '〔注' + n + '\u2002' })
          labels.set(i, { en: ']', zh: '〕' })
        }
      }
    }
    if (raw.endsWith('{') && !raw.endsWith('\\{')) stack.push(i)
  }
  // A link, display or paragraph break may put the end in another row.
  // Mark the start without inventing a closing boundary inside this row.
  for (const start of stack) {
    const note = opening.exec(tokens[start].raw)
    if (!note || tokens[start].display) continue
    const n = note[1] ? ' ' + note[1] : ''
    labels.set(start, { en: ' [Note' + n + ']\u2002', zh: '〔注' + n + '〕\u2002' })
  }
  return labels
}

// References and model or dataset names before the first word can be
// outside the translated range. Recover them only in the reader/export,
// never in a saved payload or from a different revision or a comment.
function leadingToken(source: string, row: Segment): (ProtectedToken & { section?: boolean }) | undefined {
  const from = Math.max(0, row.start - 512)
  const before = source.slice(from, row.start)
  const line = before.lastIndexOf('\n') + 1
  if (!line && from && source[from - 1] !== '\n') return
  const prefix = before.slice(line).trimStart()
  if (!prefix.startsWith('\\')) return
  const match = /^(\\S[ \t~]*)?(\\(cref|Cref|autoref|eqref|ref|pageref|nameref|cite(?:p|t|author|year|alp|num|alt)?)\*?[ \t]*(?:\[[^\]\r\n%{}]*\][ \t]*){0,2}\{[^{}\\%\r\n]+\})[ \t~]*$/.exec(prefix)
  // Author-defined objects may contain a nested formula or a colour-only
  // panel suffix. The resolver checks the complete invocation separately.
  const object = !match && prefix.length <= 384 && !prefix.includes('%') && prefix.replace(/(?:\\ )?[ \t~]*$/, '')
  if (!match && !object) return
  const original = source.slice(row.start, row.end)
  if (row.origLatex !== undefined) {
    if (row.origLatex !== original) return
  } else if (row.id >= 0) {
    // Early snapshots did not retain origLatex. Compare their prose and
    // protected tokens in place rather than trusting the old offset alone.
    const text = original.trim()
    let pos = 0
    for (const piece of row.payload.trim().split(/(⟦\d+⟧)/)) {
      const marker = /^⟦(\d+)⟧$/.exec(piece)
      const raw = marker ? row.tokens[Number(marker[1])]?.raw : piece
      if (raw === undefined || !text.startsWith(raw, pos)) return
      pos += raw.length
    }
    if (pos !== text.length) return
  }
  if (object) return { raw: object, kind: 'cmd', display: '' }
  if (match) return { raw: match[2], kind: match[3].startsWith('cite') ? 'cite' : 'ref', display: '', section: !!match[1] }
}

function withReference(prefix: string | undefined, text: string) {
  if (!prefix) return text
  return prefix + (!text || /^[,.;:!?，。；：！？、）)/-]/.test(text) ? '' : ' ') + text
}

// A paid result from an older scanner can contain a whole explanation in
// one protected marker. Show its author-supplied text, including references,
// without claiming that the explanation itself has already been translated.
function retainedNote(text: string, ref: ReturnType<typeof readReferences>, labels: ReturnType<typeof objectLabels>) {
  const plain = text.replace(/\\ /g, ' ').replace(/~/g, ' ').replace(/\s+/g, ' ').trim()
  if (/[%$#]|\\(?:begin|end|input|include|if\w*|else|fi)\b/.test(plain)) return
  const printed = plain.replace(/\\([A-Za-z]+)(?:\{[A-Za-z0-9.:+,_/-]{1,120}\})?/g, (raw, name: string) => {
    if (/^(?:eqref|ref|pageref|Cref|cref|cite|citep|citet)$/.test(name)) {
      return ref({ raw, kind: name.startsWith('cite') ? 'cite' : 'ref', display: '' }) ?? raw
    }
    return labels(raw, ref.numberOf)?.en ?? raw
  })
  if (!/[{}\\]/.test(printed)) return printed
}

export function equationNumbers(row: Pick<ReaderRow, 'equationLabels' | 'equationTags'>, numberOf: (key: string) => string | undefined) {
  const labels = row.equationLabels ?? []
  const tags = row.equationTags ?? []
  const numbers = labels.map(numberOf)
  if (tags.length && tags.length >= labels.length) return tags.join('  ')
  if (!numbers.length || !numbers.every(Boolean)) return undefined
  return Array.from(new Set(numbers)).map(n => '(' + n + ')').join('  ')
}

export function mathReferences(tex: string, numberOf: (key: string) => string | undefined) {
  return tex.replace(/(?<!\\)\\(eqref|ref)\*?\s*\{([^{}\n]+)\}/g, (raw, command, key) => {
    const number = numberOf(key.trim())
    if (!number) return raw
    return '\\text{' + (command === 'eqref' ? '(' + number + ')' : number) + '}'
  })
}

/** Preserve standalone displays in the reader. A display already inside a
 * paragraph token belongs to that paragraph and must not appear twice. */
export function readerDisplays(sources: Map<string, string>, segments: Segment[], main?: string,
  macros = collectMacroSpecs(sources.values())): ReaderRow[] {
  const resolve = sourceResolver(sources)
  const hasEdges = [...macros.values()].some(spec => spec.mode === 'math-edge')
  const displays: ReaderRow[] = []
  const ranges = new Map<string, Segment[]>()
  for (const s of segments) {
    if (!s.tokens.some(t => t.kind === 'math')) continue
    if (!ranges.has(s.file)) ranges.set(s.file, [])
    ranges.get(s.file)!.push(s)
  }
  for (const [file, source] of sources) {
    if (!hasEdges && !/\\begin\s*\{|\\[\[(]|\$/.test(source)) continue
    const entries = (ranges.get(file) ?? []).sort((a, b) => a.start - b.start)
    let index = 0
    function add(start: number, end: number, env: string, body: string, depth = 0) {
      while (index < entries.length && entries[index].end <= start) index++
      const span = entries[index]
      if (span && span.start <= start && span.end >= end) return
      const name = env.replace(/\*$/, '')
      if (name === 'subequations' || name === 'dgroup') {
        if (depth < 3) scanLatex(body, false, (_, __, type, expression) => add(start, end, type, expression, depth + 1), macros)
        return
      }
      if (name === 'math') {
        // A formula-only paragraph or algorithm step has no translatable
        // prose. Recover the equation without listing every isolated symbol.
        if (!/[=<>]|\\(?:leftarrow|gets|mapsto|geq|leq|neq|equiv|frac|sum|int|begin)\b/.test(body)) return
      } else if (!/^(?:equation|displaymath|dmath|align|alignat|flalign|gather|multline|eqnarray)$/.test(name)) return
      // A final comment must not consume the generated closing delimiter.
      const equationTags: string[] = [], equationLabels: string[] = []
      let math = body.replace(/\\[\s\S]|%[^\r\n]*/g, raw => raw[0] === '%' ? '' : raw)
        .replace(/\\(label|tag)(\*?)\s*\{([^{}]*)\}|\\(?:nonumber|notag)\b/g, (_, cmd, star, value) => {
          if (cmd === 'label') equationLabels.push(value.trim())
          else if (cmd === 'tag' && /^[-A-Za-z0-9.:+*() ]{1,30}$/.test(value)) {
            equationTags.push(star ? value.trim() : '(' + value.trim() + ')')
          }
          return ''
        }).trim()
      if (!math) return
      if (/^(?:align|alignat|flalign|eqnarray|gather|multline)$/.test(name)) {
        const inner = name === 'alignat' ? 'alignedat' : /^(?:gather|multline)$/.test(name) ? 'gathered' : 'aligned'
        math = '\\begin{' + inner + '}' + math + '\\end{' + inner + '}'
      }
      // trim() can remove the space from a terminal control space, leaving
      // the final backslash to escape the closing delimiter instead.
      const raw = '\\[' + math + (/(?:^|[^\\])(?:\\\\)*\\$/.test(math) ? ' ' : '') + '\\]'
      displays.push({ id: -1 - displays.length, file, start, end, line: 0, kind: 'para', equationLabels, equationTags,
        payload: '⟦0⟧', tokens: [{ raw, kind: 'math', display: raw }], attempts: 0, status: 'done' })
    }
    scanLatex(source, false, add, macros, 0, inputExists(sources, main ?? file, file, resolve))
  }
  return displays
}

// An older library may have lost or truncated just one included file.
// Ordering text by the surviving sources would silently drop that chapter.
// Only check files used by saved rows, once per file, without extra reads.
async function readerSource(root: string, segments: Segment[]) {
  const project = await listFiles(root)
  const files = new Set(project.filter(shouldTranslateFile))
  const required = new Set(segments.map(row => row.file))
  for (const file of required) if (!files.has(file)) return null
  const sources = new Map(await Promise.all([...files].map(async p =>
    [p, decodeTex(await fs.readFile(path.join(root, p)))] as const)))
  for (const file of required) if (missingChapter(sources.get(file))) return null
  return { project, sources }
}

export async function readerSegments(id: string, segments: Segment[]) {
  let rows: ReaderRow[] = segments
  let expandMath = (tex: string) => tex
  let names = new Map<string, string>()
  let labels: ReturnType<typeof objectLabels> | undefined
  const fontCommands = new Set<string>()
  const inlineMath = new Set<string>()
  let algorithms = new Map<number, string>()
  const printed = new Map<string, 'answer' | 'revision'>()
  let aux = ''
  let parentheticalCite = false
  const leading = new Map<number, NonNullable<ReturnType<typeof leadingToken>>>()
  const root = await activeSourceDir(id).catch(() => '')
  const source = rows.length && root
    ? await readerSource(root, segments).catch((e: NodeJS.ErrnoException) => e.code === 'ENOENT' ? null : undefined)
    : undefined
  if (source) {
    try {
      const { project, sources } = source
      const main = await findMainTex(root)
      // 老版扫描器曾把 tabular 与列格式之间有空白的列定义当成正文。
      // 以原始偏移验证，不按表格文字猜测，避免误删真实的单元格。
      // 独立公式仅加入阅读器，不参与翻译和回填。
      const macros = collectMacroSpecs(sources.values())
      const displays = readerDisplays(sources, segments, main.rel, macros)
      algorithms = algorithmRows(sources, segments)
      for (const [name, spec] of macros) {
        if (spec.mode === 'format' && spec.checklist) printed.set(name, 'answer')
        else if (spec.mode === 'format') fontCommands.add(name)
        if (spec.mode === 'highlight' || (spec.mode === 'last' && spec.required === 1)) printed.set(name, 'revision')
        if (spec.mode === 'inline-math') inlineMath.add(name)
      }
      const styleNames = new Set([...(sources.get(main.rel) ?? '').replace(/%[^\n]*/g, '')
        .matchAll(/\\(?:usepackage|documentclass)(?:\[[^\]]*\])?\s*\{([^}]+)\}/g)]
        .flatMap(m => m[1].split(',').map(v => v.trim().replace(/^\.\//, ''))))
      const styles = project.filter(f => /\.(sty|cls)$/i.test(f) &&
        (styleNames.has(f.replace(/\.(sty|cls)$/i, '')) || styleNames.has(path.posix.parse(f).name)))
      const declarations = await Promise.all(styles.map(f => fs.readFile(path.join(root, f)).then(decodeTex).catch(() => '')))
      expandMath = mathNotation([...declarations, ...sources.values()])
      rows = documentOrder(main.rel, sources, [...segments, ...displays]).filter(s => {
        if (s.kind !== 'cell' || s.zhPayload) return true
        const before = sources.get(s.file)?.slice(Math.max(0, s.start - 120), s.start)
        return !before || !/\\begin\s*\{(?:tabular|longtable)\}\s*(?:\[[^\]]*\]\s*)?\{\s*$/.test(before)
      })
      names = paperNames(sources.values())
      labels = objectLabels([...declarations, ...sources.values()], names)
      for (const row of rows) {
        const token = leadingToken(sources.get(row.file) ?? '', row)
        if (token) leading.set(row.id, token)
      }
      const build = buildDir(id)
      const artifacts = await listFiles(build)
      const auxFiles = artifacts.filter((f) => f.endsWith('.aux'))
      parentheticalCite = [...declarations, sources.get(main.rel) ?? ''].some(text =>
        /\\let\s*\\cite\s*=?\s*\\citep\b|\\renewcommand\s*\{\\cite\}\s*\[1\]\s*\{\s*\\citep\{#1\}\s*\}/.test(text.replace(/%[^\n]*/g, '')))
      // The main aux takes precedence over any supplemental aux with duplicate keys.
      const job = alternateJobName(main.rel, project)
      const alternate = job && path.posix.join(path.posix.dirname(main.rel), job + '.aux')
      const mainAux = alternate && auxFiles.includes(alternate) ? alternate : main.rel.replace(texExtension, '.aux')
      aux = (await Promise.all([...auxFiles.filter((p) => p !== mainAux), mainAux].map((p) =>
        fs.readFile(path.join(build, p), 'utf8').catch(() => '')))).join('\n')
    } catch {
      // Partial and older caches may have only segments.json.
    }
  }
  const reference = readReferences(aux, parentheticalCite)
  const referenceZh = readReferences(aux, parentheticalCite, 'zh')
  // Short expressions recur thousands of times in some papers. Names and
  // counters are local to this source revision, so is this bounded cache.
  const formulas = new Map<string, string>()
  function formula(raw: string) {
    const previous = formulas.get(raw)
    if (previous !== undefined) return previous
    const readable = mathReferences(expandMath(raw), reference.numberOf)
    if (raw.length <= 256 && readable.length <= 512 && formulas.size < 1024) formulas.set(raw, readable)
    return readable
  }
  return rows.filter(s => !s.runningTitle).map((s, index) => {
    const first = leading.get(s.id)
    const code = algorithms.get(s.id)
    const subject = first?.kind === 'cmd' ? labels?.(first.raw, reference.numberOf) : undefined
    const section = first?.section && labels?.('\\S')?.en === '§' ? '§' : ''
    const prefix = (lang: 'en' | 'zh') => {
      if (code) return code.trim()
      if (!first) return
      if (first.kind === 'cmd') return subject?.[lang] ?? subject?.en
      const ref = (lang === 'zh' ? referenceZh : reference)(first)
      return ref && section + ref
    }
    let localized: Map<number, string> | undefined
    const notes = inlineNotes(s.tokens)
    const tokens = s.tokens.map((t, i) => {
      const note = notes?.get(i)
      if (note) {
        (localized ??= new Map()).set(i, note.zh)
        return { ...t, display: note.en }
      }
      if (t.kind === 'math') return { ...t, raw: formula(readableMath(t)) }
      if (t.kind === 'cmd' && !t.display && code !== undefined) {
        const text = algorithmToken(t.raw, formula)
        // The code already includes its delimiters. Bypass prose unescaping
        // for escaped braces, underscores and percent signs inside operands.
        if (text) return { ...t, kind: 'math' as const, raw: text }
      }
      if (t.kind === 'cmd' && !t.display && /^\\(?:onlinecite|shortcite|newcite)\{[-A-Za-z0-9.:+*_,/ ]{1,180}\}$/.test(t.raw)) {
        return { ...t, kind: 'cite' as const, raw: t.raw.replace(/^\\newcite\b/, '\\citet') }
      }
      if (t.kind === 'cmd' && !t.display && /^\\(?:timeform|TF|ensuremath)\{/.test(t.raw)) {
        const name = t.raw.slice(1, t.raw.indexOf('{'))
        const arg = printedArgument(t.raw, name)
        if (arg && !/[$%]|\\[()[\]]/.test(arg)) {
          const literal = '\\(' + (name === 'ensuremath' ? arg : t.raw) + '\\)'
          const raw = formula(literal)
          if (name === 'ensuremath' || raw !== literal) return { ...t, kind: 'math' as const, raw }
        }
      }
      // Previous scans protected inline math wrappers as opaque commands.
      if (t.kind === 'cmd' && inlineMath.size) {
        const item = /^\\([a-zA-Z@]+)\s*\{([\s\S]*)\}$/.exec(t.raw)
        if (item && inlineMath.has(item[1])) return { ...t, kind: 'math' as const,
          raw: formula('\\(' + item[2] + '\\)') }
      }
      if (t.kind === 'cmd' && printed.size && labels) {
        const name = /^\\([A-Za-z@]+)(?=\{|$)/.exec(t.raw)?.[1]
        const mode = name && printed.get(name)
        if (name && mode) {
          const mark = mode === 'answer' ? answerMark(name) : undefined
          const argument = printedArgument(t.raw, name)
          const note = argument && retainedNote(argument, reference, labels)
          if (mark || note) {
            const space = mark && (note || t.raw.endsWith('{')) ? ' ' : ''
            const display = (mark?.en ?? '') + space + (note ?? '')
            const zh = (mark?.zh ?? '') + space + (note ? '〔原文〕' + note : '')
            localized ??= new Map()
            localized.set(i, zh)
            return { ...t, display }
          }
        }
      }
      if (t.kind === 'cmd' && !t.display && fontCommands.size) {
        const label = /^\\([A-Za-z@]+)\{([^{}\\$%]{1,500})\}$/.exec(t.raw)
        if (label && fontCommands.has(label[1]) && !/\n\s*\n/.test(label[2])) {
          return { ...t, display: label[2].replace(/\s+/g, ' ') }
        }
      }
      if (t.kind === 'cmd' && !t.display && labels) {
        const label = labels(t.raw, reference.numberOf)
        if (label) {
          if (label.zh) (localized ??= new Map()).set(i, label.zh)
          return { ...t, display: label.en }
        }
      }
      return t
    })
    const visible = displayPayloads(s, source?.sources.get(s.file))
    const en = withReference(prefix('en'), toReadable(visible.payload, tokens, 'en', reference, names))
    const translated = !!visible.zhPayload && (s.status === 'done' || s.status === 'fallback')
    let zh: string | null = en
    if (translated) {
      const zhTokens = localized ? tokens.map((t, i) => {
        const display = localized?.get(i)
        return display ? { ...t, display } : t
      }) : tokens
      const text = toReadable(visible.zhPayload!, zhTokens, 'zh', referenceZh, names)
      const lead = prefix('zh')
      // Some translations already repeat a leading system name in prose.
      zh = subject && lead && text.startsWith(lead) && !/[A-Za-z0-9]/.test(text.charAt(lead.length))
        ? text : withReference(lead, text)
    } else if (s.status === 'pending') zh = null
    else if (s.status === 'done' && s.zhText && s.zhText !== s.enText) zh = s.zhText
    const equation = s.id < 0 ? equationNumbers(s, reference.numberOf) : undefined
    const review = translated ? conservativeReview(s) : undefined
    const verbatim = s.status === 'done' && !s.zhPayload && (codeLabel(s.origLatex ?? '') ||
      s.kind === 'cell' && modelSettingLabel(s.origLatex ?? '')) || undefined
    return { id: s.id, kind: s.kind, en, zh, equation, review, status: s.status, reviewed: s.reviewed, verbatim,
      missingSource: source === null && index === 0 ? true : undefined,
      reason: s.error, pdfFallback: translated && s.status === 'fallback' }
  })
}
