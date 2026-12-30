import type { Segment } from '../types'
import { pdftexProse } from './pdftex-prose'

// Break only the translated span, before joining it into a main file or
// an \input. Keep TeX escapes, words and attached punctuation together.
function highlightSpan(value: string) {
  const pieces = value.match(/\s+|(?:\\[&%_#$]|[a-zA-Z0-9]+(?:[.-][a-zA-Z0-9]+)*|.)[，。！？；：、）】」』,.!?;:]*/gu) ?? []
  return pieces.map(piece => /^\s+$/.test(piece) ? piece : '\\ArxivZhHighlight{' + piece + '}').join('\\allowbreak{}')
}

export interface SegmentRange {
  segId: number
  startLine: number
  endLine: number
}

/** 把译文按区间写回源码，同时记录每段在新文件中的行号范围（编译报错反查要用） */
export function assembleWithMap(
  source: string,
  segments: Segment[],
  highlight = false,
): { text: string; ranges: SegmentRange[] } {
  const usable = segments
    .filter((s) => (s.status === 'done' || s.status === 'fallback') && typeof s.zhLatex === 'string')
    .filter((s) => s.zhLatex && s.zhLatex.length > 0)
    .filter((s) => s.start >= 0 && s.end <= source.length && s.start < s.end)
    .sort((a, b) => a.start - b.start)

  const ranges: SegmentRange[] = []
  let out = ''
  let cursor = 0
  let line = 1

  for (const s of usable) {
    if (s.start < cursor) throw new Error('译文区间重叠：' + s.file + ':' + s.line)
    // cursor..s.start 原样保留
    const gap = source.slice(cursor, s.start)
    out += gap
    line += countNewlines(gap)

    const original = source.slice(s.start, s.end)
    const prefix = s.reviewed && s.kind === 'cell' ? source.slice(Math.max(0, s.start - 8192), s.start) : gap
    const translated = s.status === 'fallback' || s.zhLatex === original ? original
      : (original.match(/^\s*/)?.[0] ?? '') + typesetEntry(s, pdftexProse(s, s.zhLatex!.trim()), prefix) + (original.match(/\s*$/)?.[0] ?? '')
    // A literal closing bracket from Chinese prose must not terminate the
    // optional argument or turn the remaining text into a figure body.
    let insert = s.optionalCaption && translated !== original && /[[\]]/.test(translated)
      ? '{' + translated + '}' : normalizeInsert(out, translated)
    if (highlight && translated !== original && s.tokens.some(t => t.raw === '\\hl{')) {
      insert = insert.replace(/\\hl\{((?:[^{}\\%]|\\[&%_#$])+)\}/gu, (raw, text: string) =>
        /\p{Script=Han}/u.test(text) ? highlightSpan(text) : raw)
    }
    const segStartLine = line
    out += insert
    line += countNewlines(insert)
    ranges.push({ segId: s.id, startLine: segStartLine, endLine: line })

    cursor = s.end
  }

  out += source.slice(cursor)
  return { text: out, ranges }
}

/** Display-only substitutions. Reader and model always see unstyled text. */
function typesetEntry(s: Segment, value: string, prefix: string) {
  // User-added Chinese glosses next to long code names can make a whole
  // table shrink. Split only an exact, reviewed identifier + short gloss.
  if (s.reviewed && s.kind === 'cell' && s.origLatex?.includes('\\_')) {
    const code = /^(\\texttt\{(?:[A-Za-z0-9.\/:+-]|\\_)+\})\s*(（[\p{Script=Han}A-Za-z0-9 ]{1,20}）)$/u.exec(value)
    if (code && code[1] === s.origLatex.trim() &&
      prefix.lastIndexOf('\\begin{tabular') > prefix.lastIndexOf('\\end{tabular')) {
      return '\\shortstack[l]{\\strut ' + code[1] + '\\\\[-.25ex]' + code[2] + '}'
    }
  }
  // Only group the end of a literal section or main caption. Optional
  // captions, narrow subfigure boxes and run-in headings need every break.
  const heading = s.kind === 'heading' && /\\(?:(?:sub){0,2}section|chapter)\*?\s*\{\s*$/.test(prefix.slice(-96))
  const caption = s.kind === 'caption' && /^\\(?:caption|tablecaption)\*?\s*\{/.test(value) &&
    s.tokens.at(-1)?.raw === '}'
  if ((!heading && !caption && s.kind !== 'title') || s.runningTitle || s.optionalCaption || value.length < 14 ||
      (value.match(/\p{Script=Han}/gu)?.length ?? 0) < 12 || /\\\\|\\(?:linebreak|newline|url|href|texorpdfstring)\b/.test(value)) return value
  if (heading) return value.replace(/(\p{Script=Han}{2,4}[？！。]?)$/u, '\\mbox{$1}')
  if (caption) {
    // When the entire caption is emphasized, group inside its final
    // formatting command. Leave partial styles and embedded math alone.
    if (/^\\(?:caption|tablecaption)\*?\s*\{\s*\\(?:textbf|textit|textsf|emph)\{[^{}]*\}\s*\}$/u.test(value)) {
      return value.replace(/(\p{Script=Han}{2,4}(?:[。？，！]\p{Script=Han})?[？！。]?)(?=\s*\}\s*\}$)/u, '\\mbox{$1}')
    }
    return value.replace(/(\p{Script=Han}{2,4}[？！。]?)(?=\s*\}$)/u, '\\mbox{$1}')
  }
  if (/\\(?:emph|textit|textbf|textsf)\{\p{Script=Han}{3,8}\}$/u.test(value)) {
    return value.replace(/(\p{Script=Han}{3,8})(?=\}$)/u, '\\mbox{$1}')
  }
  const phrase = /(?<=[的与和及、，：])(\p{Script=Han}{4,9}[？！。]?)$/u
  const tail = /(\p{Script=Han}{3,6}[？！。]?)$/u
  return value.replace(phrase.test(value) ? phrase : tail, '\\mbox{$1}')
}

/** 避免连续命令与中文混在一起，`\noindent中文` 会被咽成一个控制序列名 */
function normalizeInsert(before: string, insert: string): string {
  // 只在插入内容以汉字开头时补空格；否则 `\section*{...}` 会被拆成 `\section *{...}`
  if (/\\[A-Za-z]+$/.test(before) && /^[\u4e00-\u9fff]/.test(insert)) return ` ${insert}`
  return insert
}

export function applyTranslations(source: string, segments: Segment[]): string {
  return assembleWithMap(source, segments).text
}

function countNewlines(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++
  return n
}

/** 编译报错行号 → 段落 id */
export function findSegmentByLine(ranges: SegmentRange[], line: number): number | null {
  for (const r of ranges) {
    if (line >= r.startLine && line <= r.endLine) return r.segId
  }
  return null
}
