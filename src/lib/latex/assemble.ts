import type { Segment } from '../types'

export interface SegmentRange {
  segId: number
  startLine: number
  endLine: number
}

/** 把译文按区间写回源码，同时记录每段在新文件中的行号范围（编译报错反查要用） */
export function assembleWithMap(
  source: string,
  segments: Segment[],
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
    const translated = s.status === 'fallback' || s.zhLatex === original ? original
      : (original.match(/^\s*/)?.[0] ?? '') + typesetTitleEnd(s, s.zhLatex!.trim(), gap) + (original.match(/\s*$/)?.[0] ?? '')
    // A literal closing bracket from Chinese prose must not terminate the
    // optional argument or turn the remaining text into a figure body.
    const insert = s.optionalCaption && translated !== original && /[[\]]/.test(translated)
      ? '{' + translated + '}' : normalizeInsert(out, translated)
    const segStartLine = line
    out += insert
    line += countNewlines(insert)
    ranges.push({ segId: s.id, startLine: segStartLine, endLine: line })

    cursor = s.end
  }

  out += source.slice(cursor)
  return { text: out, ranges }
}

/** Avoid stranding one or two Chinese characters on a new title line.
 * Group only the final run of plain prose, never a label, URL, equation
 * or explicit line break. The reader and model still see unstyled text. */
function typesetTitleEnd(s: Segment, value: string, prefix: string) {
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

/** XeTeX 里汉字是 catcode 11，`\noindent中文` 会被咽成一个控制序列名 */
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
