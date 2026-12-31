import { mathBoundary } from './math-delimiters'
import { titleText } from './title'
export { titleText } from './title'
import { equationIntertext } from './equation-prose'
import { aliasDisplays, collectMathEdges, type MathAliases, type MathEdge } from './math-alias'
import { codedColumn } from './table-label'
import { boxedParagraph, isExplanatoryCell, readScaledTable, readSpanningCell, type PanelLiteral } from './table-content'
import { extendedTables, readTableArguments, tableDirectiveEnd } from './table-arguments'
import { argumentStart, readBraceGroup, readCode, readOptional, skipSpaces } from './lex'
import { activeSource, collectFileInputs, inactiveRanges, readInput, type FileExists } from './inputs'
import { texExtension } from './document'
import { listingAlias, listingRanges, literalEnvironments, type ListingAlias } from './listings'
import { anchoredHeading, answerMark, hasRevisionProse, highlightProse, noteSize, printedProse, prosePackages } from './inline-prose'
export { readBraceGroup } from './lex'
import type { ProtectedToken, Segment } from '../types'

/**
 * LaTeX 保护式切段扫描器。
 *
 * 设计原则：**只记录"可翻译文本区间"的字符偏移，其余字节一个都不动**。
 * 译文写回时按区间替换原文，因此文档结构在物理上不可能被改坏 ——
 * 不需要完整语法树，也不需要重建 token 流。
 *
 * 区间内部再识别"受保护片段"（公式、\cite、\ref 等），替换成 ⟦k⟧ 哨兵，
 * 只把纯英文散文交给模型。
 */

export interface RawSegment {
  templateText?: true
  optionalCaption?: boolean
  runningTitle?: boolean
  start: number
  end: number
  line: number
  kind: Segment['kind']
  payload: string
  tokens: ProtectedToken[]
}

export interface ScanResult {
  segments: RawSegment[]
  docClass?: string
  title?: string
  authors: string[]
  abstract?: string
  warnings: string[]
}

const MATH_ENVS = new Set([
  'equation', 'equation*', 'align', 'align*', 'alignat', 'alignat*', 'flalign', 'flalign*', 'gather', 'gather*',
  'multline', 'multline*', 'eqnarray', 'eqnarray*', 'displaymath', 'math', 'split',
  'aligned', 'alignedat', 'gathered', 'cases', 'array', 'matrix', 'pmatrix', 'bmatrix',
  // subequations groups counters, not math mode. Prose between its
  // individual displays must follow the normal text scanner.
  'Bmatrix', 'vmatrix', 'Vmatrix', 'smallmatrix', 'dmath', 'dgroup',
])

/** 逐字环境：内部整块跳过 */
const VERBATIM_ENVS = new Set([
  'verbatim', 'verbatim*', 'Verbatim', 'Verbatim*', 'BVerbatim', 'BVerbatim*', 'LVerbatim', 'LVerbatim*', 'tcblisting', 'luacode', 'luacode*',
  'lstlisting', 'alltt', 'comment', 'filecontents', 'filecontents*', 'minted',
])

/** 整块不翻译的环境（图形/参考文献，动一下就崩） */
const SKIP_ENVS = new Set(['tikzpicture', 'pgfpicture', 'picture', 'pspicture', 'overpic', 'Overpic', 'thebibliography'])

/** 遇到就结束当前段、但内部继续扫描的块级环境 */
const THEOREM_ENVS = new Set(['theorem', 'lemma', 'proposition', 'corollary', 'definition', 'remark',
  'assumption', 'conjecture', 'problem', 'example', 'proof'])

const BLOCK_ENVS = new Set([
  'itemize', 'itemize*', 'enumerate', 'enumerate*', 'description', 'description*', 'list', 'table', 'table*', 'figure', 'figure*',
  'tabular', 'tabular*', 'tabularx', 'tabulary', 'longtable', 'threeparttable',
  ...THEOREM_ENVS, 'abstract', 'center', 'flushleft', 'flushright', 'minipage', 'quote',
  'quotation', 'verse', 'algorithm', 'algorithm*', 'algorithmic', 'algorithm2e', 'algorithm2e*', 'adjustbox',
  'subfigure', 'subtable', 'multicols', 'multicols*', 'framed', 'shaded', 'mdframed', 'tcolorbox',
  'wrapfigure', 'wraptable', 'wrapfloat', 'listing', 'listing*',
])

/**
 * 环境开始后紧跟的必选参数组数。不吃掉这些参数，
 * `\begin{tabular}{lccc}` 的 `lccc` 就会被当正文翻译成中文（Illegal pream-token）。
 */
const ENV_ARG_GROUPS: Record<string, number> = {
  tabular: 1, 'tabular*': 2, tabularx: 2, tabulary: 2, longtable: 1, array: 1,
  minipage: 1, multicols: 1, 'multicols*': 1, list: 2, adjustbox: 1, subfigure: 1, subtable: 1,
  tcolorbox: 1, mdframed: 1, 'thebibliography': 1,
  wrapfigure: 2, wraptable: 2, wrapfloat: 3,
  textblock: 1, 'textblock*': 1,
  deluxetable: 1, 'deluxetable*': 1, splitdeluxetable: 1, 'splitdeluxetable*': 1,
  // Author names and optional headshots are structural metadata.
  IEEEbiography: 1, IEEEbiographynophoto: 1, biography: 1,
}

/**
 * 行内命令：只保护 `\cmd{`，内容当散文，**不因闭括号结束当前段**
 * （否则一个 \textbf{word} 就会把同一句话劈成两段，翻译质量骤降）
 */const INLINE_COMMANDS = new Set([
  'textbf', 'textit', 'textsl', 'textsc', 'textrm', 'textsf', 'texttt', 'textup',
  'textmd', 'textnormal', 'emph', 'underline', 'uline', 'sout', 'text', 'mbox',
  'hbox', 'textsuperscript', 'textsubscript', 'uppercase', 'lowercase',
  'MakeUppercase', 'MakeLowercase', 'enquote', 'thanks', 'footnote', 'footnotetext',
])

/** 区域命令：闭括号即结束当前段（标题、图注、标题页字段） */
const REGION_COMMANDS = new Set(['caption', 'captionof', 'title', 'section', 'subsection', 'subsubsection', 'chapter', 'part', 'subcaption', 'tablecaption', 'tablecomments'])

/** 引用与交叉引用的 kind 归类，供阅读器展示 */
const CITE_COMMANDS = new Set(['cite', 'citep', 'citet', 'citeauthor', 'citeyear', 'citealp', 'citenum', 'citealt', 'nocite'])
const REF_COMMANDS = new Set(['ref', 'eqref', 'cref', 'Cref', 'autoref', 'pageref', 'nameref'])

/** 整条命令（含参数）原样保护 */
const PROTECT_COMMANDS = new Set([
  'cite', 'citep', 'citet', 'citeauthor', 'citeyear', 'citealp', 'citenum', 'citealt',
  'Cref', 'cref', 'ref', 'eqref', 'autoref', 'pageref', 'nameref', 'label',
  'url', 'path', 'nolinkurl', 'includegraphics', 'includesvg', 'input', 'include',
  'inputminted', 'lstinputlisting', 'setminted', 'setmintedinline', 'usemintedstyle',
  'bibliography', 'bibliographystyle', 'documentclass', 'usepackage',
  'plotone', 'plottwo', 'plotfiddle', 'tablehead', 'colhead', 'tablewidth', 'tablecolumns',
  'correspondingauthor', 'shortauthors', 'shorttitle', 'facilities', 'facility', 'software',
  'RequirePackage', 'newcommand', 'renewcommand', 'providecommand', 'DeclareRobustCommand',
  'def', 'gdef', 'edef', 'xdef', 'newenvironment', 'renewenvironment',
  'DefineVerbatimEnvironment', 'RecustomVerbatimEnvironment',
  'DeclareMathOperator', 'newtheorem', 'setlength', 'addtolength', 'setcounter',
  'addtocounter', 'vspace', 'hspace', 'vskip', 'hskip', 'rule', 'color', 'definecolor',
  'textcolor', 'pagestyle', 'thispagestyle', 'markboth', 'markright', 'index',
  'glossary', 'hline', 'cline', 'toprule', 'midrule', 'bottomrule', 'cmidrule',
  'multicolumn', 'multirow', 'rowcolors', 'resizebox', 'scalebox', 'rotatebox', 'raisebox',
  'graphicspath', 'hypersetup', 'pdfinfo', 'geometry', 'linespread', 'phantom', 'hphantom',
  'vphantom', 'notag', 'nonumber', 'tag', 'intertext', 'shortintertext', 'maketitle',
  'tableofcontents', 'listoffigures', 'listoftables', 'appendix', 'clearpage',
  'newpage', 'pagebreak', 'linebreak', 'newline', 'noindent', 'indent', 'centering',
  'raggedright', 'raggedleft', 'hfill', 'vfill', 'quad', 'qquad', 'LaTeX', 'TeX',
  'BibTeX', 'ldots', 'dots', 'textbackslash', 'today', 'copyright', 'textcopyright',
  'footnotemark', 'footnoterule', 'includeonly', 'nocite', 'printbibliography',
  'addbibresource', 'thanksref', 'affiliation', 'altaffiliation', 'email', 'pacs',
  'preprint', 'keywords', 'subjclass', 'dedication', 'acknowledgements',
  'newcolumntype', 'newlength', 'newsavebox', 'settowidth', 'settoheight',
  'DeclareGraphicsExtensions', 'DeclareGraphicsRule', 'DeclareMathSymbol',
  'DeclareMathAlphabet', 'allowdisplaybreaks', 'numberwithin', 'captionsetup',
  'ctexset', 'xeCJKsetup', 'colorlet', 'pagecolor', 'tableofcontents',
  'AtBeginDocument', 'AtEndDocument', 'makeatletter', 'makeatother',
  'ifthenelse', 'equal', 'and', 'or', 'not', 'whiledo', 'setboolean', 'newboolean',
])

/** 单字符转义（\% \& \# \_ \$ \{ \} 等）必须在这里吃掉 */
const accentMark: Record<string, string> = {
  "'": '\u0301', '"': '\u0308', '\x60': '\u0300', '^': '\u0302', '~': '\u0303', '.': '\u0307',
  H: '\u030b', u: '\u0306', v: '\u030c', c: '\u0327', k: '\u0328', r: '\u030a', b: '\u0331', d: '\u0323',
}
const PROTECT_SYMBOLS = new Set(['\\', '&', '~', '$', '%', '#', '_', '{', '}', ' '])

// TeX primitives accept dimensions without braces. Protect a complete glue
// expression, including its optional stretch and shrink, as one token.
const SKIP_PRIMITIVES = new Set(['vskip', 'hskip', 'vglue', 'hglue', 'kern', 'mkern', 'mskip', 'openup'])
const DIM_REGISTERS = new Set([
  'tabcolsep', 'arraycolsep', 'extrarowheight', 'parindent', 'parskip', 'baselineskip',
  'abovecaptionskip', 'belowcaptionskip', 'lineskip', 'leftskip', 'rightskip',
  'columnsep', 'textfloatsep', 'floatsep', 'intextsep', 'hsize', 'vsize', 'jot',
  'textheight', 'textwidth', 'columnwidth', 'linewidth', 'paperheight', 'paperwidth', 'footskip',
  'voffset', 'hoffset', 'oddsidemargin', 'evensidemargin', 'topmargin', 'headheight', 'headsep',
  'marginparwidth', 'marginparsep', 'marginparpush', 'columnseprule', 'dblfloatsep', 'dbltextfloatsep',
])
const lengthPart = String.raw`[+-]?[ \t]*(?:(?:\d+(?:[.,]\d*)?|[.,]\d+)[ \t]*(?:(?:true[ \t]*)?(?:pt|bp|pc|in|cm|mm|dd|cc|em|ex|sp|mu|fil{1,3})\b|\\[A-Za-z@]+)|\\(?:dimexpr|glueexpr)[^\n%]{1,160}?\\relax|\\(?:baselineskip|linewidth|textwidth|textheight|columnwidth|parskip|tabcolsep|z@|p@)(?![A-Za-z@]))`
const bareLength = new RegExp(String.raw`[ \t]*(?:=[ \t]*)?${lengthPart}(?:[ \t]*plus[ \t]*${lengthPart})?(?:[ \t]*minus[ \t]*${lengthPart})?`, 'iy')

// TeX boxes take "to 5pt" or "spread -2pt" before the opening brace.
// Confirm the brace (or a following box for \raise etc.) before protecting
// the prefix. The contents, including footnotes, are still ordinary text.
const boxNumber = String.raw`(?:\d+(?:[.,]\d*)?|[.,]\d+)[ \t]*`
const boxRegister = String.raw`\\(?:parindent|hsize|vsize|baselineskip|linewidth|textwidth|textheight|columnwidth|z@|p@)(?![A-Za-z@])`
const boxLength = String.raw`[+-]?[ \t]*(?:${boxNumber}(?:true[ \t]*)?(?:pt|bp|pc|in|cm|mm|dd|cc|em|ex|sp)\b|(?:${boxNumber})?${boxRegister})`
const boxSize = String.raw`(?:to|spread)\s*${boxLength}\s*`
const boxStart = String.raw`\\(?:vbox|vtop|hbox)(?![A-Za-z@])\s*(?:${boxSize})?`
const sizedBox = new RegExp(String.raw`^\s*${boxSize}\{`, 'i')
const boxShift = new RegExp(String.raw`^\s*${boxLength}\s*(?:${boxStart}\{|\\(?:box|copy)\s*\d+|\\lastbox(?![A-Za-z@]))`)
const hangingIndent = new RegExp(String.raw`^\s*(?:=[ \t]*)?${boxLength}`, 'i')
const boxAssignment = new RegExp(String.raw`^[ \t]*(?:\\[A-Za-z@]+|\d+)\s*=?\s*${boxStart}(?=\{)`)

/**
 * 宏定义命令：整条定义（命令名 + 参数文本 #1#2 + 定义体）必须原样保护。
 * 特别要处理 `\def\foo#1{...}` 这种命令名用控制序列给出的写法 ——
 * 只保护 `\def` 会让 `#1` 落进正文，回填时 `#` 被转义成 `\#`，宏定义就废了。
 */
const DEF_COMMANDS = new Set([
  'def', 'gdef', 'edef', 'xdef', 'newcommand', 'renewcommand', 'providecommand',
  'DeclareRobustCommand', 'newenvironment', 'renewenvironment', 'DeclareMathOperator',
  'NewDocumentCommand', 'RenewDocumentCommand', 'ProvideDocumentCommand', 'DeclareDocumentCommand',
])

function buildLineStarts(src: string): number[] {
  const out = [0]
  for (let k = 0; k < src.length; k++) if (src.charCodeAt(k) === 10) out.push(k + 1)
  return out
}

function lineOf(lineStarts: number[], offset: number): number {
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineStarts[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

const isLetter = (c: string) => /[A-Za-z@]/.test(c)

function readCommand(src: string, i: number): { name: string; end: number } {
  let j = i + 1
  if (j >= src.length) return { name: '', end: j }
  if (isLetter(src[j])) {
    while (j < src.length && isLetter(src[j])) j++
    return { name: src.slice(i + 1, j), end: j }
  }
  return { name: src[j], end: j + 1 }
}

/** Compare environment names literally. A commented-out end marker or
 * a nested picture must not expose the remaining coordinates as prose. */
function blockEnd(source: string, env: string, start: number, literal: boolean) {
  const markers = /\\(begin|end)\s*\{\s*([A-Za-z0-9*@]+)\s*\}/g
  markers.lastIndex = start
  let depth = 1
  let m: RegExpExecArray | null
  while ((m = markers.exec(source))) {
    if (m[2] !== env) continue
    if (m[1] === 'begin') {
      if (!literal) depth++
    } else if (--depth === 0) {
      return { close: m.index, end: markers.lastIndex }
    }
  }
  return { close: -1, end: source.length }
}

type MacroSpec = ListingAlias | MathEdge | CommandSpec
type MacroRegistry = Map<string, MacroSpec> & { opaqueNotes?: Set<string>; titleNames?: ReadonlyMap<string, string> }
type CommandSpec = {
  required: number
  optional: boolean
  mode: 'display' | 'inline-math' | 'protect' | 'last' | 'captions' | 'replacement' | 'format' | 'highlight' | 'prose'
  captions?: number[]
  panelText?: number[]
  checklist?: boolean
  opaque?: Set<string>
}

// Image macros often print a heading and a short observation as separate
// rows below the picture. Only accept top-level, standalone font groups.
// A filename, label, task key or parameter reused elsewhere stays opaque.
function panelTextParameters(body: string, count: number, optional: boolean) {
  const indexes: number[] = []
  if (count < 2 || body.length > 8192 ||
      !/^(?:\\centering\b\s*)?\\(?:includegraphics|includesvg)\*?\s*(?:\[[^\]]{0,512}\]\s*)?\{[^{}]*#[1-9][^{}]*\}/.test(body) ||
      /\\(?:if[A-Za-z@]*|else|fi|def|newcommand|renewcommand)\b/.test(body)) return indexes
  for (let i = 0; i < body.length;) {
    if (body[i] === '\\') { i += 2; continue }
    if (body[i] !== '{') { i++; continue }
    const group = readBraceGroup(body, i)
    if (!group || body[group.ce] !== '}') return []
    const start = i
    i = group.end
    if (!/(?:\\\\(?:\s*\[[^\]{}]{1,60}\])?|\\par\b)\s*$/.test(body.slice(Math.max(0, start - 100), start)) ||
        (i < body.length && !/^\s*(?:\\\\|\\par\b)/.test(body.slice(i)))) continue
    const ref = /^\s*(?:\\(?:scriptsize|footnotesize|small|normalsize|bfseries|itshape|sffamily)\b\s*){1,4}#([1-9])\s*$/.exec(body.slice(group.cs, group.ce))
    if (!ref) continue
    const n = Number(ref[1])
    if (n > Number(optional) && n <= count && body.split('#' + n).length === 2) indexes.push(n - Number(optional) - 1)
  }
  return indexes.sort((a, b) => a - b)
}

function panelProse(src: string, cs: number, ce: number) {
  if (ce - cs > 2048) return
  // Leave the printed panel key in place, outside any translation.
  const prefix = /^\s*(?:\([A-Za-z0-9]{1,3}\)[~\s]*)?/.exec(src.slice(cs, ce))![0]
  cs += prefix.length
  const text = src.slice(cs, ce)
    .replace(/\$[^$\n]{1,512}\$|\\\([^$\n]{1,512}?\\\)/g, ' ')
    .replace(/\\(?:textbf|textit|emph|textrm|textsf)\b(?=\s*\{)/g, ' ')
  if (/[\\$#%&_^=<>/?]|https?:|\b\w+\.\w{2,}\b/.test(text) ||
      /^\s*(?:(?:system|user|assistant|prompt|input|output|instruction|response|answer)\s*:|(?:please|describe|write|ignore|you are)\b)/i.test(text) ||
      !/[A-Za-z][a-z]/.test(text) || (text.match(/[A-Za-z]{2,}/g)?.length ?? 0) < 2) return
  return { cs, ce }
}

/** An optional short caption and simple font wrappers still display the
 * parameter. Never expose a parameter reused as an image path or label. */
function* captionGroups(body: string) {
  for (const m of body.matchAll(/\\(captionof|subcaption|caption)(?![A-Za-z@])\*?/g)) {
    let pos = argumentStart(body, m.index + m[0].length)
    if (m[1] === 'captionof') {
      const type = readBraceGroup(body, pos)
      if (!type) continue
      pos = argumentStart(body, type.end)
    }
    const short = readOptional(body, pos)
    if (short) pos = argumentStart(body, short)
    const group = readBraceGroup(body, pos)
    if (!group || body[group.ce] !== '}') continue
    yield group
  }
}

function captionParameters(body: string, count: number, optional: boolean) {
  const indexes: number[] = []
  for (const group of captionGroups(body)) {
    const text = body.slice(group.cs, group.ce)
      .replace(/^\s*\\(?:tiny|scriptsize|footnotesize|small|normalsize)\b\s*/, '')
      .replace(/\\(?:textbf|textit|textrm|emph|textsf)\s*\{\s*(#[1-9])\s*\}/g, '$1')
    if (/[\\{}\[\]]/.test(text)) continue
    for (const ref of text.matchAll(/#([1-9])/g)) {
      const n = Number(ref[1])
      if (n > Number(optional) && n <= count && body.split(ref[0]).length === 2) indexes.push(n - Number(optional) - 1)
    }
  }
  // Some annotation panels typeset prose directly in a font-size group
  // and reserve the caption for the panel heading.
  if (/\\begin\s*\{subfigure\}/.test(body)) {
    for (const m of body.matchAll(/\{\s*\\fontsize\s*\{[\d.]+\}\s*\{[\d.]+\}\s*\\selectfont\s*#([1-9])\s*\}/g)) {
      const n = Number(m[1])
      if (n > Number(optional) && n <= count && body.split('#' + n).length === 2) indexes.push(n - Number(optional) - 1)
    }
  }
  return indexes.sort((a, b) => a - b)
}

/** Accept only braced mandatory arguments, with at most one leading
 * optional argument. Delimited primitives, argument processors and
 * computed xparse signatures require a TeX engine. */
function* graphicDeclarations(source: string, uncertain: Set<string>) {
  const pattern = /\\(?:(?:New|Renew|Declare|Provide)DocumentCommand\s*(?:\{\s*\\([a-zA-Z@]+)\s*\}|\\([a-zA-Z@]+))\s*(?=\{)|g?def\s*\\([a-zA-Z@]+)\s*((?:#[1-9]){1,9})(?=\{))/g
  for (const m of source.matchAll(pattern)) {
    const name = m[1] || m[2] || m[3]
    let pos = m.index + m[0].length, optional = false, count = 0
    if (m[3]) {
      count = m[4].length / 2
      if (m[4] !== '#1#2#3#4#5#6#7#8#9'.slice(0, count * 2)) { uncertain.add(name); continue }
    } else {
      const rest = source.slice(pos, pos + 1024)
      const signature = readBraceGroup(rest, 0)
      if (!signature || rest[signature.ce] !== '}') { uncertain.add(name); continue }
      pos = skipSpaces(source, pos + signature.end)
      let args = rest.slice(signature.cs, signature.ce).trim()
      if (args.startsWith('O')) {
        const value = readBraceGroup(args, skipSpaces(args, 1))
        if (!value || args[value.ce] !== '}') { uncertain.add(name); continue }
        args = args.slice(value.end)
        optional = true
      } else if (args.startsWith('o')) {
        args = args.slice(1)
        optional = true
      }
      args = args.replace(/\s/g, '')
      if (!/^(?:\+?m){1,9}$/.test(args)) { uncertain.add(name); continue }
      count = args.replace(/\+/g, '').length + Number(optional)
      if (count > 9) { uncertain.add(name); continue }
    }
    const rest = source.slice(pos, pos + 8194)
    const group = readBraceGroup(rest, 0)
    if (!group || rest[group.ce] !== '}') { uncertain.add(name); continue }
    yield { name, body: rest.slice(group.cs, group.ce).trim(), count, optional }
  }
}

/** Recognize explicit signatures only. Do not expand arbitrary TeX or
 * guess what a package macro might do from its name. A declaration in
 * the main file is often used in a separate chapter via \input. */
export function collectMacroSpecs(files: Iterable<string>): MacroRegistry {
  const specs = new Map<string, MacroSpec>()
  const edges: MathAliases = new Map()
  const ambiguous = new Set<string>()
  const known = new Map<string, string>()
  const callers = new Map<string, Set<string>>()
  const wrappers = new Map<string, CommandSpec>()
  const additional = new Map<string, CommandSpec | null>()
  const uncertain = new Set<string>()
  const forwards = new Map<string, { child: string; indexes: number[] } | null>()
  function recordCalls(name: string, body: string) {
    for (const call of body.matchAll(/\\([A-Za-z@]+)\*?\s*(?=\[|\{)/g)) {
      const child = call[1]
      if (!callers.has(child)) callers.set(child, new Set())
      callers.get(child)!.add(name)
    }
    // Only a whole-body pass-through is safe. A token reused for
    // a filename, label or option must never become caption text.
    const call = !forwards.has(name) && body.length < 512 &&
      /^\\([A-Za-z@]+)\s*(?:\{\s*#[1-9]\s*\}\s*){1,9}$/.exec(body)
    const indexes = call ? Array.from(body.matchAll(/#([1-9])/g), m => Number(m[1]) - 1) : []
    forwards.set(name, call && new Set(indexes).size === indexes.length ? { child: call[1], indexes } : null)
  }
  const captionAliases = new Map<string, boolean>()
  const formatAliases = new Map<string, boolean>()
  const packages = prosePackages()
  const listingAliases = new Map<string, ListingAlias | undefined>()
  const literals = literalEnvironments()
  let finalChanges = false
  for (const source of files) {
    if (!/\\(?:newcommand|renewcommand|providecommand|DeclareRobustCommand|(?:New|Renew|Provide|Declare)Document(?:Command|Environment)|usepackage|RequirePackage|[gex]?def|let|documentclass|(?:Define|Recustom)VerbatimEnvironment|(?:re)?newenvironment)\b/.test(source)) continue
    const clean = activeSource(source)
    literals.read(clean)
    packages.read(clean)
    collectMathEdges(clean, edges)
    if (/\\(?:usepackage|RequirePackage)\s*\[[^\]]*\bfinal\b[^\]]*\]\s*\{\s*changes\s*\}/.test(clean) &&
        !/commandnameprefix\s*=\s*always/.test(clean)) finalChanges = true
    // Several two-column templates switch the float type, then forward
    // the following argument to \caption. Infer this only from the complete
    // alias definition, never from a macro's name alone.
    for (const m of clean.matchAll(/\\(?:newcommand|renewcommand|providecommand|DeclareRobustCommand)\*?\s*(?:\{\s*\\([A-Za-z@]+)\s*\}|\\([A-Za-z@]+))\s*(?=\{)/g)) {
      const begin = m.index + m[0].length
      const prefix = clean.slice(begin, begin + 121)
      const body = readBraceGroup(prefix, 0)
      const name = m[1] ?? m[2]
      const matches = !!body && prefix[body.ce] === '}' && body.ce - body.cs < 120 &&
        /^\s*(?:\\def\s*\\@captype\s*\{\s*(?:figure|table)\s*\}\s*)?\\caption\s*$/.test(prefix.slice(body.cs, body.ce))
      captionAliases.set(name, matches && captionAliases.get(name) !== false)
      const format = !!body && prefix[body.ce] === '}' &&
        /^\s*\\(?:textcolor\s*\{\s*[A-Za-z][A-Za-z0-9!.-]{0,48}\s*\}|textbf|textit|textsl|textsf|textrm|emph|underline|textsc)\s*$/.test(prefix.slice(body.cs, body.ce))
      formatAliases.set(name, format && formatAliases.get(name) !== false)
      const listing = body && prefix[body.ce] === '}' ? listingAlias(prefix.slice(body.cs, body.ce)) : undefined
      const prior = listingAliases.get(name)
      listingAliases.set(name, !listingAliases.has(name) ||
        prior && prior.open === listing?.open && prior.close === listing?.close ? listing : undefined)
    }
    for (const m of clean.matchAll(/\\let\s*\\([A-Za-z@]+)/g)) uncertain.add(m[1])
    for (const { name, body, count, optional } of graphicDeclarations(clean, uncertain)) {
      recordCalls(name, body)
      const required = count - Number(optional)
      const previous = additional.get(name)
      if (previous === null || previous && (previous.required !== required || previous.optional !== optional)) {
        additional.set(name, null)
        continue
      }
      const captions = captionParameters(body, count, optional).filter(n => !previous || previous.captions?.includes(n))
      additional.set(name, { required, optional, mode: captions.length ? 'captions' : 'protect', captions })
    }
    const pattern = /\\(?:newcommand|renewcommand|providecommand|DeclareRobustCommand)\*?\s*(?:\{\s*\\([A-Za-z@]+)\s*\}|\\([A-Za-z@]+))\s*\[([1-9])\]\s*/g
    for (const m of clean.matchAll(pattern)) {
      const name = m[1] || m[2]
      if (ambiguous.has(name)) continue
      const count = Number(m[3])
      const start = m.index + m[0].length
      const option = readOptional(clean, start)
      const group = readBraceGroup(clean, skipSpaces(clean, option ?? start))
      if (!group || clean[group.ce] !== '}') continue
      const body = clean.slice(group.cs, group.ce).trim()
      // Translate only arguments used exclusively as captions. A parameter
      // that also supplies a filename, width or label must stay byte-exact.
      const captions = captionParameters(body, count, !!option)
      recordCalls(name, body)
      const mode = /^\\(?:begin\s*\{(?:equation|align|alignat|flalign|eqnarray|gather|multline|displaymath)\*?\}|\[)/.test(body)
        ? 'display'
        : count === 1 && !option && /^(?:\\(?:mbox|hbox)\s*\{\s*\$\s*#1\s*\$\s*\}|\\ensuremath\s*\{\s*#1\s*\}|\$\s*#1\s*\$|\\\(\s*#1\s*\\\))$/.test(body)
          ? 'inline-math'
        : /^\\ensuremath\b/.test(body) && !/\\(?:caption|subcaption)\b/.test(body)
          ? 'protect'
          : (!option || count > 1) && body === '#' + count ? 'last'
            : !option && count === 1 && (
              /^\\(?:textbf|textit|textsl|textsf|textrm|emph|underline|textsc)\s*\{\s*#1\s*\}$/.test(body) ||
              /^\\textcolor\s*\{\s*[A-Za-z][A-Za-z0-9!.-]{0,48}\s*\}\s*\{\s*#1\s*\}$/.test(body) ||
              /^\{\s*(?:\\(?:bfseries|itshape|sffamily)\b\s*)?\\color\s*\{\s*[A-Za-z][A-Za-z0-9!.-]{0,48}\s*\}\s*(?:#1|\{\s*#1\s*\})\s*\}$/.test(body))
              ? 'format'
              : !option && count === 1 && printedProse(body) ? 'prose'
              : captions.length ? 'captions' : undefined
      const signature = JSON.stringify({ count, mode, captions, optional: !!option })
      if (known.has(name) && known.get(name) !== signature) {
        specs.delete(name)
        ambiguous.add(name)
      } else {
        known.set(name, signature)
        // Two versions of a graphics macro can swap an image and a
        // description. Retain the complete protected signature and expose
        // only rows that are printed as text in every declaration.
        const previous = specs.get(name) ?? wrappers.get(name)
        const panelText = panelTextParameters(body, count, !!option).filter(n =>
          !previous || ('panelText' in previous && previous.panelText?.includes(n)))
        const spec: CommandSpec = {
          mode: mode ?? (panelText.length ? 'captions' : 'protect'),
          captions, panelText, optional: !!option, required: count - Number(!!option),
        }
        if (mode) specs.set(name, spec)
        else wrappers.set(name, spec)
      }
    }
  }
  // A custom row can call another macro which eventually builds an image
  // name from argument #3 or #4. Consume the entire declared signature,
  // including nested wrappers, even when the graphics primitive is last.
  // Existing display and explicit caption handling takes precedence.
  const graphics = new Set(['includegraphics', 'includesvg', 'includepdf'])
  for (const child of graphics) {
    for (const parent of callers.get(child) ?? []) {
      if (ambiguous.has(parent)) continue
      graphics.add(parent)
      // xparse and primitive signatures affect only chains ending in
      // graphics. Leave unrelated math, format and revision aliases alone.
      const extra = additional.get(parent)
      const spec = extra ?? wrappers.get(parent)
      if (uncertain.has(parent)) {
        // A later \let or unsupported declaration can change the caption
        // position. Avoid forwarding through that name in either direction.
        const prior = specs.get(parent) ?? spec
        if (prior?.mode === 'captions' || prior?.mode === 'protect') {
          specs.set(parent, { mode: 'protect', required: prior.required, optional: prior.optional })
        }
        continue
      }
      if (extra === null || (extra && known.has(parent))) {
        // A mixed newcommand / xparse redefinition can swap a caption
        // with a filename. Retain a common arity without guessing roles.
        const prior = specs.get(parent) ?? wrappers.get(parent)
        if (extra && prior && 'required' in prior && prior.required === extra.required && prior.optional === extra.optional) {
          specs.set(parent, { mode: 'protect', required: extra.required, optional: extra.optional })
        } else specs.delete(parent)
        continue
      }
      if (!spec || specs.has(parent)) continue
      const pass = forwards.get(parent)
      const target = specs.get(child)
      if (pass?.child === child && !spec.optional && spec.mode === 'protect' &&
          target?.mode === 'captions' && target.captions?.length && pass.indexes.length === target.required &&
          pass.indexes.every(i => i < spec.required)) {
        const captions = target.captions.map(i => pass.indexes[i])
        specs.set(parent, { ...spec, mode: 'captions', captions })
      } else specs.set(parent, spec)
    }
  }
  if (finalChanges) {
    // The published version prints insertions and the first argument of
    // replacements. Keep deletion text and author IDs out of the model.
    for (const name of ['added', 'highlight', 'deleted', 'replaced']) {
      if (known.has(name)) continue
      const mode = name === 'replaced' ? 'replacement' : name === 'deleted' ? 'protect' : 'last'
      specs.set(name, { mode, optional: true, required: name === 'replaced' ? 2 : 1 })
    }
  }
  for (const [name, forwards] of captionAliases) {
    if (forwards && !known.has(name) && !ambiguous.has(name)) {
      specs.set(name, { mode: 'captions', required: 1, optional: true, captions: [0] })
    }
  }
  for (const [name, forwards] of formatAliases) {
    if (forwards && !known.has(name) && !ambiguous.has(name)) {
      specs.set(name, { mode: 'format', required: 1, optional: false })
    }
  }
  for (const name of packages.names()) {
    if (!known.has(name) && !specs.has(name) && !ambiguous.has(name)) {
      specs.set(name, { mode: 'format', required: 1, optional: false, checklist: true })
    }
  }
  if (packages.tableNote() && !specs.has('tablefootnote')) {
    specs.set('tablefootnote', { mode: 'prose', required: 1, optional: true })
  }
  // Don't open a formatting macro which another declaration could have
  // reassigned to an input path, math symbol or identifier.
  for (const [name, spec] of specs) {
    if (spec.mode === 'prose' && (uncertain.has(name) || additional.has(name) || graphics.has(name))) specs.delete(name)
  }
  if (packages.highlight() && !specs.has('hl')) {
    specs.set('hl', { mode: 'highlight', required: 1, optional: false })
  }
  for (const [name, listing] of listingAliases) {
    if (listing && !known.has(name) && !ambiguous.has(name)) specs.set(name, listing)
  }
  for (const literal of literals.names()) {
    // Environment names must not shadow a same-named inline command.
    specs.set('\\begin{' + literal + '}', { mode: 'listing', literal, required: 0, optional: false })
  }
  for (const [name, edge] of edges) {
    if (edge && !known.has(name) && !specs.has(name) && !ambiguous.has(name)) specs.set(name, edge)
  }
  return specs
}

function macroArguments(src: string, end: number, spec: Exclude<MacroSpec, ListingAlias | MathEdge>) {
  let pos = spec.optional ? readOptional(src, argumentStart(src, end)) ?? end : end
  let last = pos
  const captions: { cs: number; ce: number }[] = []
  for (let n = 0; n < spec.required; n++) {
    const group = readBraceGroup(src, argumentStart(src, pos))
    if (!group || src[group.ce] !== '}') return
    pos = group.end
    last = group.cs
    if (spec.captions?.includes(n) || spec.mode === 'replacement' && n === 0) captions.push(group)
    else if (spec.panelText?.includes(n)) {
      const shown = panelProse(src, group.cs, group.ce)
      if (shown) captions.push(shown)
    }
  }
  return { end: pos, last, captions }
}

// Standalone publication indices are literal metadata. Require a complete
// line of classification codes, not a paragraph merely mentioning PACS.
function classificationLines(visible: string) {
  const ranges = new Map<number, number>()
  if (!/\b(?:pacs|msc)/i.test(visible)) return ranges
  const category = /^(?:\d{2}\.\d{2}\.?[-+]?[A-Za-z]{1,2}|\d{2}[A-Z]\d{2}|\d{2}[-–]\d{2})$/
  const line = /^[ \t]*((?:PACS(?:[ \t]+numbers?)?|MSC(?:[ \t]*(?:19|20)\d\d)?)[ \t]*:[ \t]*|\\(?:PACS|MSC)(?:\[(?:19|20)\d\d\])?[ \t]+)([^\r\n\\]{1,600})(?=\\\\|\\end\b|\r?$)/gim
  for (const m of visible.matchAll(line)) {
    const codes = m[2].trim().replace(/[.;,]$/, '').split(/\s*[,;]\s*/)
    if (!codes.every(s => category.test(s))) continue
    const start = m.index + m[0].indexOf(m[1])
    const end = start + m[1].length + m[2].trimEnd().length
    ranges.set(start, end)
  }
  return ranges
}

function worthTranslating(s: string): boolean {
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length
  const latin = (s.match(/[A-Za-z]/g) || []).length
  if (latin < 3) return false
  if (cjk > 0 && cjk * 3 > latin) return false
  return true
}

// Some early submissions have no thebibliography or BibTeX. Only skip a
// manually typed list after an explicit heading, with multiple bracketed
// entries and publication years. An appendix always starts a new scope.
function manualReferencesEnd(visible: string, from: number) {
  const stop = /\\(?:(?:sub){0,2}section|chapter|part|appendix|acknowledg(?:e)?ments?)\b|\\(?:begin\s*\{appendices\}|end\s*\{document\})/g
  stop.lastIndex = from
  const end = stop.exec(visible)?.index ?? visible.length
  const body = visible.slice(from, end)
  const items = /(?:^|\n|\\par\b)[\s~]*(?:\\(?: |quad\b|qquad\b|noindent\b)\s*)*\[([A-Za-z0-9][\w.+:-]{0,35})\]/g
  const first = items.exec(body)
  if (!first || first.index !== 0 || !items.test(body)) return
  const date = /\b(?:18|19|20)\d{2}[a-z]?\b/g
  if (date.test(body) && date.test(body)) return end
}

// Long technical reports sometimes put the contributor credits in the
// document body. Protect only runs of individually coloured, line-broken
// names inside a multi-column credits section, not the role or its prose.
function contributorLines(visible: string) {
  const ranges = new Map<number, number>()
  if (!visible.includes('multicols') || !visible.includes('\\color')) return ranges
  const markers = /\\(?:section\*?\s*\{([^{}\n]+)\}|begin\s*\{(multicols\*?)\})/g
  let credits = false
  for (const m of visible.matchAll(markers)) {
    if (m[1]) {
      credits = /\b(?:authors?|contributors?|contributions?|acknowledg(?:e)?ments?|credits)\b/i.test(m[1])
      continue
    }
    if (!credits) continue
    const start = m.index + m[0].length
    const { close } = blockEnd(visible, m[2], start, false)
    if (close < 0) continue
    const body = visible.slice(start, close)
    const name = /^([ \t]*)\\color\{[-\w.!@]+\}[ \t]+(?:\p{Lu}[\p{L}.'’-]*[ \t]+){1,3}\p{Lu}[\p{L}.'’-]*\*?[ \t]*\\\\[ \t]*\r?$/gmu
    let first = -1, last = -1, count = 0
    const flush = () => { if (count >= 3) ranges.set(start + first, start + last) }
    for (const line of body.matchAll(name)) {
      if (last < 0 || line.index !== last + 1) {
        flush()
        first = line.index + line[1].length
        count = 0
      }
      count++
      last = line.index + line[0].length
    }
    flush()
  }
  return ranges
}

export function scanLatex(src: string, titleField = false,
  onDisplay?: (start: number, end: number, env: string, body: string) => void,
  macros = collectMacroSpecs([src]), depth = 0, exists?: FileExists, panelLiterals?: PanelLiteral[],
  printedFloats?: ReadonlySet<number>): ScanResult {
  if (depth > 24) return { segments: [], authors: [], warnings: ['嵌套层级过深，保留原文。'] }
  const lineStarts = buildLineStarts(src)
  const warnings: string[] = []
  const segments: RawSegment[] = []

  let docClass: string | undefined
  let title: string | undefined
  const authors: string[] = []
  let abstractText: string | undefined

  let active = false
  let spanStart = 0
  let spanKind: Segment['kind'] = 'para'
  let payload = ''
  let tokens: ProtectedToken[] = []
  let inAbstract = false
  let tableDepth = 0
  /** 段内花括号栈：'region' 闭合即结束本段，'inline' 闭合继续 */
  let braceStack: Array<'region' | 'inline'> = []

  const flushSpan = (end: number) => {
    if (!active) return
    active = false
    braceStack = []
    const text = payload.replace(/\s+/g, ' ').trim()
    if (!worthTranslating(text)) {
      payload = ''
      tokens = []
      return
    }
    segments.push({
      start: spanStart,
      end: Math.max(end, spanStart + 1),
      line: lineOf(lineStarts, spanStart),
      kind: spanKind,
      payload: text,
      tokens,
    })
    if (inAbstract && !abstractText && spanKind === 'abstract') {
      abstractText = text.replace(/⟦\d+⟧/g, '').trim()
    }
    payload = ''
    tokens = []
  }

  const beginSpan = (at: number, kind: Segment['kind']) => {
    if (active) flushSpan(at)
    active = true
    spanStart = at
    spanKind = titleField ? 'title' : tableDepth > 0 && kind === 'para' ? 'cell' : kind
    braceStack = []
  }

  const pushProtected = (raw: string, kind: ProtectedToken['kind'], display?: string) => {
    const idx = tokens.length
    tokens.push({ raw, kind, display: display ?? raw })
    payload += `⟦${idx}⟧`
  }

  const captionFont = (name: string, end: number) => active && spanKind === 'caption' &&
    src[end] === '{' && src[end + 1] !== '}' &&
    /^(?:tiny|scriptsize|footnotesize|small|normalsize|large|Large|LARGE|huge|Huge|bfseries|itshape)$/.test(name)

  const noteFont = (name: string, at: number, end: number) => {
    if (!active || !braceStack.length || !noteSize.test(name) || macros.has(name) || src[end] !== '{' ||
        !/^\\footnote(?:text)?(?:\[[^\]\n]{0,64}\])?\{$/.test(tokens.at(-1)?.raw ?? '')) return false
    const group = readBraceGroup(src, end)
    if (!group || src[group.ce] !== '}' || group.ce - group.cs > 4096) return false
    const text = src.slice(group.cs, group.ce)
    return (text.match(/[A-Za-z]{2,}/g)?.length ?? 0) >= 4 &&
      !/@|\\(?:begin|end|input|include|def|label|verb|email|corref)\b|#\d/.test(text) &&
      !macros.opaqueNotes?.has(src.slice(at, group.end))
  }

  const appendCaption = (cs: number, ce: number, optional = false, embedded = false) => {
    const fragment = src.slice(cs, ce)
    const sub = scanLatex(fragment, false, undefined, macros, depth + 1, exists)
    // A leading label followed by a percent/newline can split the next
    // sentence into a separate paragraph. Check its exact printed range.
    const captions = embedded && fragment.length <= 131072 && fragment.includes('\\caption')
      ? [...captionGroups(activeSource(fragment, exists))] : []
    for (const row of sub.segments) {
      const cell = embedded && row.kind === 'cell' && (isExplanatoryCell(src.slice(row.start + cs, row.end + cs)) ||
        !!codedColumn(row.payload, src, row.start + cs))
      if (embedded && row.kind !== 'caption' && !cell &&
          !(row.kind === 'para' && captions.some(g => g.cs <= row.start && row.end <= g.ce))) continue
      // A, B, … are referenced as keys by the surrounding prose. Merge
      // each with its own spacing token so neither can be translated away.
      if (cell && /^[A-Z]⟦0⟧ /.test(row.payload) && /^\\[;,]$/.test(row.tokens[0]?.raw ?? '')) {
        const code = row.payload[0]
        row.tokens[0] = { raw: code + row.tokens[0].raw, kind: 'other', display: code + ' ' }
        row.payload = row.payload.slice(1)
      }
      segments.push({ ...row, kind: cell ? 'cell' : 'caption', optionalCaption: optional || row.optionalCaption || undefined,
        start: row.start + cs, end: row.end + cs,
        line: lineOf(lineStarts, row.start + cs) })
    }
  }

  let i = 0
  // 章节子文件（\input 进来的）既没有 \documentclass 也没有 \begin{document}，
  // 它们整篇都是正文；否则会把整章当 preamble 跳过，一个字都不翻。
  const visible = activeSource(src, exists)
  const exposed: Array<{ start: number; end: number }> = []
  const inactive = inactiveRanges(src, exists, exposed)
  let hidden = 0
  const isFragment = !/\\documentclass\b|\\begin\s*\{document\}/.test(visible)
  // A file of pure alignment rows carries its environment in the parent.
  // Require every non-empty line to be a row; do not reclassify body text.
  if (!titleField && isFragment && visible.includes('\\tabularnewline') &&
      visible.split('\n').every(line => !line.trim() ||
        (/(?<!\\)&/.test(line) && /\\tabularnewline\*?(?:\s*\[[^\]]*\])?\s*$/.test(line)))) tableDepth = 1
  const credits = contributorLines(visible)
  const classifications = classificationLines(visible)
  const listings = listingRanges(visible, macros)
  const displays = aliasDisplays(visible, macros)
  let abstractBeforeBody = false
  let inDoc = isFragment
  let columnHeaderEnd = -1
  const replacementEnds = new Map<number, number>()
  let literalIndex = 0

  while (i < src.length) {
    // Preserve both branches in the source. Never submit an inactive
    // branch, or allow a translated span to replace the conditional.
    while (hidden < inactive.length && inactive[hidden].end <= i) hidden++
    if (hidden < inactive.length && inactive[hidden].start <= i) {
      flushSpan(i)
      i = inactive[hidden++].end
      continue
    }
    const literal = panelLiterals?.[literalIndex]
    if (literal && i === literal.start) {
      if (!active) beginSpan(i, 'caption')
      pushProtected(src.slice(i, literal.end), 'other', literal.display)
      i = literal.end
      literalIndex++
      continue
    }
    const c = src[i]
    if (inDoc && classifications.size && classifications.has(i)) {
      flushSpan(i)
      i = classifications.get(i)!
      continue
    }
    if (i === columnHeaderEnd) {
      flushSpan(i++)
      continue
    }

    // ---------- 注释 ----------
    // 注释绝不能进段内：替换后的译文是单行，会把 `%` 之后的内容全部注释掉
    // （典型炸法：%\vspace{-.5em} 后面同一行的 \begin{equation} 被吞）
    if (c === '%') {
      flushSpan(i)
      const nl = src.indexOf('\n', i)
      i = nl < 0 ? src.length : nl
      continue
    }

    // ---------- 控制序列 ----------
    if (c === '\\') {
      const afterListing = inDoc && listings.get(i)
      if (afterListing) { flushSpan(i); i = afterListing; continue }
      const equation = inDoc && displays.get(i)
      if (equation) {
        flushSpan(i)
        if (onDisplay && !tableDepth) onDisplay(i, equation.end, equation.env, src.slice(equation.body, equation.close))
        i = equation.end
        continue
      }
      const afterCredits = credits.get(i)
      if (afterCredits !== undefined) { flushSpan(i); i = afterCredits; continue }
      const { name, end } = readCommand(src, i)
      const file = readInput(src, i)
      if (file) {
        flushSpan(i)
        i = file.end
        continue
      }
      if (name === 'IfFileExists') {
        flushSpan(i)
        i = readBraceGroup(src, argumentStart(src, end))?.end ?? end
        continue
      }

      const boxPrefix = name === 'hangindent' ? hangingIndent :
        /^(?:hbox|vbox|vtop)$/.test(name) ? sizedBox :
        /^(?:raise|lower|moveleft|moveright)$/.test(name) ? boxShift : undefined
      if (boxPrefix) {
        const match = boxPrefix.exec(src.slice(end, end + 190))
        if (match) {
          const stop = end + match[0].length
          if (active) {
            pushProtected(src.slice(i, stop), 'cmd', '')
            if (src[stop - 1] === '{') braceStack.push('inline')
          }
          i = stop
          continue
        }
      }
      if (SKIP_PRIMITIVES.has(name) || DIM_REGISTERS.has(name) ||
          (/^[a-zA-Z@]+$/.test(name) && /^[ \t]*=/.test(src.slice(end, end + 16)))) {
        bareLength.lastIndex = end
        if (bareLength.test(src)) {
          const stop = bareLength.lastIndex
          if (active) pushProtected(src.slice(i, stop), 'cmd', '')
          i = stop
          continue
        }
      }
      // Some journal templates prepare a hand-written table inside a
      // register. Its catcodes, alignment tabs and dimensions are code.
      if (name === 'setbox' || name === 'halign' || name === 'valign') {
        const prefix = name === 'setbox'
          ? boxAssignment
          : /^\s*(?:(?:to|spread)\s*[^{}\n]{1,50})?(?=\{)/
        const m = prefix.exec(src.slice(end, end + 190))
        if (m) {
          const box = readBraceGroup(src, end + m[0].length)
          if (box && src[box.ce] === '}') {
            flushSpan(i)
            i = box.end
            continue
          }
        }
      }

      // A page break and any subsequent drawing commands do not belong
      // to the preceding sentence or to the translation cache key.
      if (inDoc && !braceStack.length && !tableDepth &&
          /^(?:clearpage|cleardoublepage|newpage|par)$/.test(name)) {
        flushSpan(i)
        i = end
        continue
      }

      // The optional argument of \twocolumn contains document content in ICML/CVPR.
      if (name === 'twocolumn' && src[end] === '[') {
        flushSpan(i)
        columnHeaderEnd = (readOptional(src, end) ?? end) - 1
        i = end + 1
        continue
      }
      if (name === '(' || name === '[') {
        const { close } = mathBoundary(src, i)
        if (close >= 0) {
          if (onDisplay && inDoc && !tableDepth) {
            onDisplay(i, close + 2, name === '[' ? 'displaymath' : 'math', src.slice(end, close))
          }
          if (!active && inDoc) beginSpan(i, inAbstract ? 'abstract' : 'para')
          if (active) pushProtected(src.slice(i, close + 2), 'math')
          i = close + 2
          continue
        }
      }
      // A PDF may literally quote a command in running prose. Preserve
      // its name together with the printed backslash as non-executable text.
      if (name === 'textbackslash') {
        const code = /^\{\}([A-Za-z@]{1,64})(?![A-Za-z@])/.exec(src.slice(end, end + 68))
        if (code) {
          const stop = end + code[0].length
          if (!active && inDoc) beginSpan(i, inAbstract ? 'abstract' : 'para')
          if (active) pushProtected(src.slice(i, stop), 'other', '\\' + code[1])
          i = stop
          continue
        }
      }
      // A prompt field such as \{input\} is one literal identifier.
      // Separating the braces lets a model translate or erase its key.
      if (name === '{') {
        const field = /^[A-Za-z](?:[A-Za-z0-9.:-]|\\_){0,79}\\\}/.exec(src.slice(end, end + 162))
        if (field) {
          const stop = end + field[0].length
          if (!active && inDoc) beginSpan(i, inAbstract ? 'abstract' : 'para')
          if (active) pushProtected(src.slice(i, stop), 'other', '{' + field[0].slice(0, -2).replace(/\\_/g, '_') + '}')
          i = stop
          continue
        }
      }
      // A fragment included from a longtable need not contain \begin{tabular}.
      // Its row terminator must never join the last cell to the next row's ID.
      if (name === '\\' || name === 'tabularnewline') {
        let k = end
        if (src[k] === '*') k++
        const opt = readOptional(src, name === 'tabularnewline' ? argumentStart(src, k) : k)
        if (opt !== null) k = opt
        if (active && (titleField || braceStack.length > 0)) pushProtected(src.slice(i, k), 'align', ' ')
        else flushSpan(i)
        i = k
        continue
      }
      // TeX consumes a base letter after both Z\"urich and Erd\H os.
      // Preserve whitespace inside a control-word accent. A redefined
      // command or a braced argument stays on the usual macro path.
      const combining = name.length === 1 && accentMark[name]
      if (combining && !macros.has(name)) {
        const word = /[A-Za-z]/.test(name)
        let base = end
        if (word) while (src[base] === ' ' || src[base] === '\t') base++
        const glyph = ((src[base] ?? '') + combining).normalize()
        if (/^[A-Za-z]$/.test(src[base] ?? '') && (!word || (base > end && glyph.length === 1))) {
          if (!active && titleField) beginSpan(i, 'title')
          if (active) pushProtected(src.slice(i, base + 1), 'cmd', glyph)
          i = base + 1
          continue
        }
      }
      // 单字符转义：\$ \% \& \# \_ \{ \} 等
      if (name.length === 1 && PROTECT_SYMBOLS.has(name)) {
        if (active) pushProtected(src.slice(i, end), 'other', name === '&' ? '&' : '')
        i = end
        continue
      }

      // \verb / \lstinline / \mintinline —— 定界符可以是任意字符
      if (name === 'mintinline' || name === 'mint' || name === 'inputminted') {
        // Language and path/code are separate arguments. Do not send
        // filenames or snippets to the model even when an option is present.
        let k = argumentStart(src, end)
        k = argumentStart(src, readOptional(src, k) ?? k)
        const language = readBraceGroup(src, k)
        if (language) {
          k = name === 'inputminted' ? argumentStart(src, language.end) : skipSpaces(src, language.end)
          k = name === 'inputminted' ? readBraceGroup(src, k)?.end ?? k : readCode(src, k)
          if (name === 'inputminted') flushSpan(i)
          else if (active) pushProtected(src.slice(i, k), 'cmd', '')
          i = k
          continue
        }
      }
      if (name === 'verb' || name === 'lstinline') {
        let k = end
        if (src[k] === '*') k++
        const opt = readOptional(src, k)
        if (opt !== null) k = opt
        const delim = src[k]
        if (delim) {
          const close = src.indexOf(delim, k + 1)
          const newline = src.indexOf('\n', k)
          const stop = name === 'lstinline' && delim === '{'
            ? readCode(src, k) || k
            : close < 0 || (newline >= 0 && close > newline) ? k : close + 1
          if (active) pushProtected(src.slice(i, stop), 'verb', '(code)')
          i = stop
          continue
        }
        i = end
        continue
      }

      // Astronomy catalogues contain source IDs, units, field names and
      // format codes. Only the surrounding title and notes are prose.
      if (name === 'startdata') {
        const dataEnd = /\\enddata\b/g
        dataEnd.lastIndex = end
        if (dataEnd.test(visible)) {
          flushSpan(i)
          i = dataEnd.lastIndex
          continue
        }
      }

      if (tableDepth && (name.startsWith('Set') || name === 'cmidrule')) {
        const stop = tableDirectiveEnd(src, name, end)
        if (stop !== undefined) {
          flushSpan(i)
          i = stop
          continue
        }
      }

      // \begin{...} / \end{...}
      if (name === 'begin' || name === 'end') {
        const g = readBraceGroup(src, argumentStart(src, end))
        if (g) {
          const env = src.slice(g.cs, g.ce).trim()
          // 吃掉环境自带的必选参数（列格式等），否则会被当正文翻译
          let argEnd = g.end
          if (name === 'begin' && BLOCK_ENVS.has(env)) {
            // enumitem accepts options across line breaks and TeX comments.
            argEnd = readOptional(src, argumentStart(src, argEnd)) ?? argEnd
          }
          const nArgs = name === 'begin' && env !== 'tcolorbox' && env !== 'mdframed' ? ENV_ARG_GROUPS[env] ?? 0 : 0
          for (let n = 0; n < nArgs; n++) {
            let k = argumentStart(src, argEnd)
            for (;;) {
              const opt = readOptional(src, k)
              if (opt !== null) {
                k = argumentStart(src, opt)
                continue
              }
              break
            }
            if (src[k] === '{') {
              const gg = readBraceGroup(src, k)
              if (!gg) break
              argEnd = gg.end
              continue
            }
            break
          }
          // AASTeX puts the float placement *after* the column spec.
          if (name === 'begin' && /^(?:split)?deluxetable\*?$/.test(env)) {
            argEnd = readOptional(src, argumentStart(src, argEnd)) ?? argEnd
          }
          // textpos expects {width}[anchor](x,y). Treat decimal points and
          // commas as TeX syntax, even across comments or nested lengths.
          if (name === 'begin' && /^textblock\*?$/.test(env)) {
            argEnd = readOptional(src, argumentStart(src, argEnd)) ?? argEnd
            argEnd = readOptional(src, argumentStart(src, argEnd), '(', ')') ?? argEnd
          }
          const cmdEnd = argEnd
          flushSpan(i)
          if (extendedTables.has(env)) {
            tableDepth = Math.max(0, tableDepth + (name === 'begin' ? 1 : -1))
            if (name === 'begin') {
              const args = readTableArguments(src, env, g.end)
              if (args) {
                if (inDoc && args.caption) appendCaption(args.caption.cs, args.caption.ce, true)
                i = args.end
                continue
              }
            }
          }
          // The optional argument of a theorem is its printed name. Keep
          // package key-value lists, citation-only labels and placement
          // options out of the text stream. Preserve square brackets in
          // translated titles using the same grouping as for subfigures.
          if (inDoc && name === 'begin' && THEOREM_ENVS.has(env) && argEnd > g.end) {
            const cs = argumentStart(src, g.end) + 1
            const content = src.slice(cs, argEnd - 1)
            if (content.length <= 1500 && !/\\(?:label|begin|end|input|include)\b|[=#]/.test(content)) {
              const sub = scanLatex(content, false, undefined, macros, depth + 1, exists)
              if (sub.segments.length === 1) {
                const row = sub.segments[0]
                if (row.kind === 'para' && /[a-z]{3}/.test(row.payload)) {
                  const start = cs + row.start
                  segments.push({ ...row, kind: 'heading', optionalCaption: true, start,
                    end: cs + row.end, line: lineOf(lineStarts, start) })
                }
              }
            }
          }
          if (/^(?:tabular[x*y]?|longtable)$/.test(env)) tableDepth = Math.max(0, tableDepth + (name === 'begin' ? 1 : -1))
          if (name === 'begin') {
            if (env === 'document') {
              inDoc = true
              i = cmdEnd
              continue
            }
            // Keep complete HTML examples in text boxes byte-for-byte.
            // A natural-language box may mention a tag without being code.
            if (/^(?:tcolorbox|mdframed|framed)$/.test(env) &&
                /^\s*(?:<!doctype\s+html>\s*)?<html\b/i.test(visible.slice(cmdEnd, cmdEnd + 512))) {
              const block = blockEnd(visible, env, cmdEnd, false)
              const body = visible.slice(cmdEnd, block.close)
              if (block.close >= 0 && /<\/html\s*>\s*(?:<\/body\s*>)?\s*$/i.test(body) && /<(?:body|p|div|table|img)\b/i.test(body)) {
                i = block.end
                continue
              }
            }
            const literal = VERBATIM_ENVS.has(env)
            const math = MATH_ENVS.has(env)
            if (literal || math || SKIP_ENVS.has(env)) {
              const block = blockEnd(literal ? src : visible, env, cmdEnd, literal)
              if (math && inDoc && block.close >= 0) {
                const split = equationIntertext(visible, env, cmdEnd, block.close)
                let first = i, from = cmdEnd, prefix = ''
                if (split) for (const note of split.ranges) {
                  // Separate reader formulas around each paragraph. The
                  // source alignment and all its labels remain untouched.
                  if (onDisplay) {
                    const before = visible.slice(from, note.start)
                    const last = /\\\\\*?(?:\s*\[[^\]\r\n]{0,64}\])?\s*$/.exec(before)
                    onDisplay(first, note.start, env, prefix + src.slice(from, last ? from + last.index : note.start))
                  }
                  const sub = scanLatex(src.slice(note.cs, note.ce), false, undefined, macros, depth + 1, exists)
                  for (const row of sub.segments) {
                    const start = note.cs + row.start
                    segments.push({ ...row, start, end: note.cs + row.end, line: lineOf(lineStarts, start) })
                  }
                  first = from = note.end
                  prefix = split.prefix
                }
                if (onDisplay) onDisplay(first, block.end, env, prefix + src.slice(from, block.close))
              }
              i = block.end
              if (env === 'tikzpicture') warnings.push('图内文字未翻译（TikZ 图形）')
              continue
            }
            if (env === 'abstract') {
              inAbstract = true
              if (!inDoc) {
                const { close } = blockEnd(visible, env, cmdEnd, false)
                if (close >= cmdEnd && !/\\begin\s*\{document\}/.test(visible.slice(cmdEnd, close))) {
                  inDoc = abstractBeforeBody = true
                }
              }
            }
            i = cmdEnd
            continue
          }
          if (env === 'abstract') {
            inAbstract = false
            if (abstractBeforeBody) inDoc = abstractBeforeBody = false
          }
          if (env === 'document') { i = src.length; continue }
          i = cmdEnd
          continue
        }
        i = end
        continue
      }

      if (name === 'hypertarget' && inDoc && !titleField && !tableDepth && !macros.has(name)) {
        const heading = anchoredHeading(src, end)
        if (heading) {
          flushSpan(i)
          const inner = scanLatex(src.slice(heading.cs, heading.ce), false, undefined, macros, depth + 1, exists)
          for (const row of inner.segments) {
            if (row.kind !== 'heading') continue
            const start = heading.cs + row.start
            segments.push({ ...row, templateText: true, start, end: heading.cs + row.end, line: lineOf(lineStarts, start) })
          }
          i = heading.end
          continue
        }
      }
      // 章节标题：可选短标题丢弃，长标题成段
      if (name === 'subtitle' || name === 'section' || name === 'subsection' || name === 'subsubsection' || name === 'chapter' || name === 'part' || name === 'paragraph' || name === 'subparagraph' || name === 'parabf' || name === 'parhead') {
        flushSpan(i)
        let k = argumentStart(src, end)
        const starred = src[k] === '*'
        if (starred) k = argumentStart(src, k + 1)
        const opt = readOptional(src, k)
        if (opt !== null) k = argumentStart(src, opt)
        if (src[k] === '{') {
          const g = readBraceGroup(src, k)!
          beginSpan(g.cs, 'heading')
          if (starred && (name === 'section' || name === 'chapter') &&
              /^\s*(?:References|Bibliography)\s*$/i.test(src.slice(g.cs, g.ce))) {
            const stop = manualReferencesEnd(visible, g.end)
            if (stop !== undefined) {
              payload = src.slice(g.cs, g.ce)
              flushSpan(g.ce)
              i = stop
              continue
            }
          }
          i = g.cs
          continue
        }
        i = k
        continue
      }

      // IEEEtran journal mode puts both environments inside one command,
      // sometimes before \begin{document}. Scan only its displayed body.
      if (/^IEEE(?:compsoc)?titleabstractindextext$/.test(name)) {
        const g = readBraceGroup(src, argumentStart(src, end))
        if (g && src[g.ce] === '}') {
          flushSpan(i)
          const block = scanLatex(src.slice(g.cs, g.ce), false, undefined, macros, depth + 1, exists)
          for (const row of block.segments) {
            segments.push({ ...row, start: row.start + g.cs, end: row.end + g.cs,
              line: lineOf(lineStarts, g.cs + row.start) })
          }
          abstractText ??= block.abstract
          i = g.end
          continue
        }
      }
      // JSS prints \Abstract and \Keywords, while Plain... supplies
      // unformatted metadata. A preamble may also put a comment or a line
      // break before the mandatory abstract argument.
      const journal = docClass === 'jss' && !macros.has(name)
      if (name === 'abstract' || (journal && name === 'Abstract')) {
        const at = name === 'abstract' && inDoc ? end : argumentStart(src, end)
        const g = readBraceGroup(src, at)
        if (!g || src[g.ce] !== '}') { i = end; continue }
        flushSpan(i)
        const block = scanLatex(src.slice(g.cs, g.ce), false, undefined, macros, depth + 1, exists)
        for (const seg of block.segments) {
          segments.push({ ...seg, kind: 'abstract', start: seg.start + g.cs, end: seg.end + g.cs,
            ...((at !== end || journal) && { templateText: true as const }),
            line: lineOf(lineStarts, g.cs + seg.start) })
        }
        abstractText ??= block.segments.map(s => s.payload.replace(/⟦\d+⟧/g, '')).join(' ').trim()
        i = g.end
        continue
      }
      if (name === 'title' || name === 'icmltitle' || name === 'icmltitlerunning' || (journal && name === 'Shorttitle')) {
        let k = argumentStart(src, end)
        const opt = readOptional(src, k)
        if (opt !== null) k = argumentStart(src, opt)
        if (src[k] === '{') {
          const g = readBraceGroup(src, k)!
          const prefix = /^(?:\s*\\(?:ex)?hyphenpenalty\s*=?\s*[+-]?\d{1,6}(?!\d)(?:\\relax\b)?)+\s*/.exec(visible.slice(g.cs, g.ce))
          const titleStart = g.cs + (prefix?.[0].length ?? 0)
          const running = name === 'icmltitlerunning' || name === 'Shorttitle'
          if (!running || !title) title = titleText(visible.slice(titleStart, g.ce), true, macros.titleNames)
          flushSpan(i)
          const inner = scanLatex(src.slice(titleStart, g.ce), true, undefined, macros, depth + 1, exists)
          for (const seg of inner.segments) {
            segments.push({ ...seg, runningTitle: running || undefined, start: titleStart + seg.start, end: titleStart + seg.end,
              ...(name === 'Shorttitle' && { templateText: true as const }),
              line: lineOf(lineStarts, titleStart + seg.start) })
          }
          i = g.end
          continue
        }
        i = k
        continue
      }

      if (name === 'author') {
        let k = end
        const opt = readOptional(src, k)
        if (opt !== null) k = opt
        if (src[k] === '{') {
          const g = readBraceGroup(src, k)!
          const block = src.slice(g.cs, g.ce)
          for (const a of block.split(/\\and|\\qquad|\\quad|\\\\/)) {
            const clean = a
              .replace(/\\[a-zA-Z]+\*?(\[[^\]]*\])?\{([^{}]*)\}/g, '$2')
              .replace(/\\[a-zA-Z]+/g, ' ')
              .replace(/[{}~]/g, ' ')
              .replace(/\s+/g, ' ')
              .trim()
            if (clean && clean.length < 80) authors.push(clean)
          }
          flushSpan(i)

          // 作者块里的 \thanks{...} 通常是"同等贡献/资助"说明，篇幅不短，
          // 值得单独成段翻译。用子扫描复用同一套切段逻辑。
          let cursor = 0
          for (;;) {
            const at = block.indexOf('\\thanks', cursor)
            if (at < 0) break
            cursor = at + 7
            const gg = readBraceGroup(src, g.cs + at + 7)
            if (!gg) continue
            const sub = scanLatex(src.slice(gg.cs, gg.ce), false, undefined, macros, depth + 1, exists)
            for (const s2 of sub.segments) {
              segments.push({
                start: s2.start + gg.cs,
                end: s2.end + gg.cs,
                line: lineOf(lineStarts, s2.start + gg.cs),
                kind: 'footnote',
                payload: s2.payload,
                tokens: s2.tokens,
              })
            }
          }

          i = g.end
          continue
        }
        i = k
        continue
      }

      if (name === 'documentclass') {
        let k = end
        const opt = readOptional(src, k)
        const p = opt ?? end
        if (src[p] === '{') {
          const g = readBraceGroup(src, p)!
          docClass = src.slice(g.cs, g.ce).trim()
          i = g.end
          continue
        }
        i = end
        continue
      }

      // 宏定义整条保护：\def\foo#1{...} / \newcommand{\foo}[1]{...}
      if (DEF_COMMANDS.has(name)) {
        // A title-page wrapper can display the only caption of a teaser.
        // Also scan standalone floats whose invocations were verified.
        // Leave the author's original macro, layout and artwork opaque.
        const title = /^(?:renewcommand|newcommand|def|gdef)$/.test(name)
          ? /^\*?\s*(?:\{\s*\\@?maketitle\s*\}|\\@?maketitle)\s*(?=\{)/.exec(visible.slice(end, end + 200))
          : null
        const printed = printedFloats?.has(i) ?
          /^\*?\s*(?:\{\s*\\[a-zA-Z]+\s*\}|\\[a-zA-Z]+)\s*(?=\{)/.exec(visible.slice(end, end + 200)) : null
        const heading = title ?? printed
        if (heading) {
          const group = readBraceGroup(visible, end + heading[0].length)
          if (group && visible[group.ce] === '}') {
            const body = visible.slice(group.cs, group.ce)
            // floatMacroEvents already checked a called float, including
            // local path builders with an escaped parameter (##1).
            if (/\\caption(?:of)?\b/.test(body) && (printed || !/#[1-9]/.test(body))) {
              flushSpan(i)
              appendCaption(group.cs, group.ce, false, true)
              i = group.end
              continue
            }
          }
        }
        let k = end
        if (src[k] === '*') k++
        k = name.endsWith('DocumentCommand') ? argumentStart(src, k) : skipSpaces(src, k)
        // 命令名：\newcommand{\foo} 或 \def\foo
        if (src[k] === '\\') {
          k = readCommand(src, k).end
        } else if (src[k] === '{') {
          const g = readBraceGroup(src, k)
          if (g) k = g.end
        }
        if (/^(?:g|e|x)?def$/.test(name)) {
          // Delimited TeX parameters can contain arbitrary tokens, e.g.
          // \def\parse#1arXiv:#2 [#3]#4@{...}. The replacement begins
          // at the first unescaped opening brace, not after the first #1.
          let j = k
          while (j < src.length && j - k < 1024 && src[j] !== '{' && src[j] !== '}') {
            if (src[j] === '\\') j += 2
            else if (src[j] === '%') {
              const lineEnd = src.indexOf('\n', j)
              if (lineEnd < 0) break
              j = lineEnd + 1
            } else j++
          }
          const body = readBraceGroup(src, j)
          if (body && src[body.ce] === '}') {
            if (active) pushProtected(src.slice(i, body.end), 'cmd', '')
            i = body.end
            continue
          }
        }
        // 参数文本 #1#2#3 与默认值 [2][default]
        for (let guard = 0; guard < 12; guard++) {
          const opt = readOptional(src, argumentStart(src, k))
          if (opt !== null) {
            k = opt
            continue
          }
          if (src[k] === '#') {
            k++
            if (/\d/.test(src[k] ?? '')) k++
            continue
          }
          break
        }
        // xparse supplies the argument signature followed by the body.
        const bodies = name.endsWith('environment') || name.endsWith('DocumentCommand') ? 2 : 1
        for (let guard = 0; guard < bodies; guard++) {
          const at = argumentStart(src, k)
          if (src[at] === '{') {
            const g = readBraceGroup(src, at)
            if (!g) break
            k = g.end
            continue
          }
          break
        }
        if (active) pushProtected(src.slice(i, k), 'cmd', '')
        i = k
        continue
      }

      // Keywords may appear in the preamble (AMS, JHEP) or in the
      // document (ACM, Springer). Both these and acknowledgements can
      // also be zero-argument switches. Only scan a complete braced body.
      if (name === 'keywords' || (journal && name === 'Keywords') || (inDoc && /^(?:acks|acknowledg(?:e)?ments?)$/.test(name))) {
        const group = readBraceGroup(src, argumentStart(src, end))
        if (group && src[group.ce] === '}' && !macros.has(name)) {
          flushSpan(i)
          const block = scanLatex(src.slice(group.cs, group.ce), false, undefined, macros, depth + 1, exists)
          for (const row of block.segments) {
            segments.push({ ...row, kind: name.toLowerCase() === 'keywords' ? 'keywords' : row.kind,
              start: row.start + group.cs, end: row.end + group.cs,
              line: lineOf(lineStarts, group.cs + row.start) })
          }
          i = group.end
          continue
        }
      }

      if (!inDoc && !active) {
        let k = end
        for (let guard = 0; guard < 6; guard++) {
          const opt = readOptional(src, k)
          if (opt !== null) {
            k = opt
            continue
          }
          if (src[k] === '{') {
            const g = readBraceGroup(src, k)
            if (!g) break
            k = g.end
            continue
          }
          break
        }
        i = k
        continue
      }

      // \item：只保护命令本身与可选标签
      if (name === 'item') {
        let k = end
        const opt = readOptional(src, k)
        if (opt !== null) k = opt
        flushSpan(i)
        i = k
        continue
      }

      if (name === 'tablenotetext' && !macros.has(name)) {
        const mark = readBraceGroup(src, argumentStart(src, end))
        const text = mark && readBraceGroup(src, argumentStart(src, mark.end))
        if (text && src[text.ce] === '}') {
          flushSpan(i)
          appendCaption(text.cs, text.ce)
          i = text.end
          continue
        }
      }
      // A font declaration followed by a whole float is a group, not
      // a macro with a single opaque argument.
      if (!active && src[end] === '{' && /^(?:tiny|scriptsize|footnotesize|small|normalsize|large|Large)$/.test(name)) {
        const group = readBraceGroup(visible, end)
        if (group && visible[group.ce] === '}' &&
            /\\(?:caption(?:of)?\b|begin\s*\{(?:tabular[x*]?|longtable|figure\*?|table\*?)\})/.test(visible.slice(group.cs, group.ce))) {
          appendCaption(group.cs, group.ce, false, true)
          i = group.end
          continue
        }
      }
      // A size declaration or \noindent can precede a braced paragraph
      // of its own. Recover notes in figures and tables, including prose
      // after \end{center}. Never expose the surrounding command or a
      // template, drawing, verbatim block, filename or key to the model.
      if (!active && !titleField && !tableDepth && !macros.has(name) && src[end] === '{' &&
          /^(?:tiny|scriptsize|footnotesize|small|normalsize|noindent)$/.test(name)) {
        const group = readBraceGroup(visible, end)
        if (group && visible[group.ce] === '}') {
          const text = visible.slice(group.cs, group.ce).trim()
          const note = /^(?:\\(?:footnotesize|small|noindent|itshape|scriptsize)\b\s*)*(?:\\(?:textbf|textit|emph)\{\s*)?(?:Notes?|Sources?|Remarks?|Legend)\b[.:}]/i.test(text)
          if ((note || (/^(?:\\(?:footnotesize|small|noindent|itshape|scriptsize)\b\s*)*[A-Z]/.test(text) &&
              /[.!?]$/.test(text) && (text.match(/\b[a-z]{3,}\b/g)?.length ?? 0) >= 4)) &&
              !/\\(?:begin|end|verb|input|include|includegraphics|caption|def|newcommand|renewcommand)\b|#\d/.test(text)) {
            const inner = scanLatex(src.slice(group.cs, group.ce), false, undefined, macros, depth + 1, exists)
            for (const row of inner.segments) {
              const start = group.cs + row.start
              segments.push({ ...row, kind: note ? 'caption' : inAbstract ? 'footnote' : row.kind,
                start, end: group.cs + row.end, line: lineOf(lineStarts, start) })
            }
            i = group.end
            continue
          }
        }
      }
      // A panel's final square-bracket argument is the printed caption.
      // With two options, the first is a short list entry. Never send the
      // panel body, dimensions or filename for translation.
      if (!titleField && !macros.has(name) &&
          /^(?:subfloat|subfigure|subtable|subcaptionbox|captionbox)$/.test(name)) {
        let at = argumentStart(src, end + Number(src[end] === '*'))
        const isBox = name.endsWith('box')
        let caption: { cs: number; ce: number } | undefined
        for (let arg = 0; arg < (isBox ? 1 : 2); arg++) {
          const stop = readOptional(src, at)
          if (stop === null) break
          caption = { cs: at + 1, ce: stop - 1 }
          at = argumentStart(src, stop)
        }
        if (isBox) {
          const title = readBraceGroup(src, at)
          caption = undefined
          if (title && src[title.ce] === '}') {
            caption = title
            at = argumentStart(src, title.end)
            for (let arg = 0; arg < 2; arg++) {
              const stop = readOptional(src, at)
              if (stop === null) break
              at = argumentStart(src, stop)
            }
          }
        }
        const body = readBraceGroup(src, at)
        if (body && src[body.ce] === '}') {
          flushSpan(i)
          if (caption) appendCaption(caption.cs, caption.ce, !isBox)
          i = body.end
          continue
        }
      }
      // A parbox can contain the only explicit caption of a table.
      // Its width and placement options and any other payload are opaque.
      if (!titleField && !macros.has(name) && /^(?:parbox|makebox|framebox|fbox)$/.test(name)) {
        let at = argumentStart(src, end)
        for (let arg = 0; arg < 3; arg++) {
          const stop = readOptional(src, at)
          if (stop === null) break
          at = argumentStart(src, stop)
        }
        if (name === 'parbox') {
          const width = readBraceGroup(src, at)
          if (width) at = argumentStart(src, width.end)
        }
        const body = readBraceGroup(src, at)
        if (body && src[body.ce] === '}' && (name === 'framebox' || name === 'fbox')) {
          if (!active && !tableDepth && at === argumentStart(src, end)) {
            const note = boxedParagraph(src, body.cs, body.ce)
            if (note) {
              i = note.cs
              continue
            }
          }
          const content = visible.slice(body.cs, body.ce).trim()
          // A framed minipage is still a document fragment. Let the usual
          // environment logic protect its dimensions, code, tabs and math.
          if (/^\\begin\s*\{minipage\}/.test(content) && /\\end\s*\{minipage\}$/.test(content) &&
              !/\\(?:ttfamily|tt|verbatiminput|lstinputlisting)\b/.test(content)) {
            flushSpan(i)
            i = body.cs
            continue
          }
        }
        if (body && src[body.ce] === '}' &&
            /\\(?:caption(?:of|box)?|subcaption(?:box)?|subfloat|subfigure|subtable)\b/.test(visible.slice(body.cs, body.ce))) {
          flushSpan(i)
          appendCaption(body.cs, body.ce, false, true)
          i = body.end
          continue
        }
      }

      // 区域命令（图注等）：闭括号即结束本段
      if (REGION_COMMANDS.has(name)) {
        let k = argumentStart(src, src[end] === '*' ? end + 1 : end)
        if (name === 'captionof') {
          const type = readBraceGroup(src, k)
          if (type) k = argumentStart(src, type.end)
        }
        const opt = readOptional(src, k)
        if (opt !== null) k = argumentStart(src, opt)
        if (src[k] === '{') {
          // Earlier scans already translated the contents of \caption
          // followed by a line break. Keep those exact offsets reusable.
          if (name.endsWith('caption') && /\s/.test(src[end]) && src[k + 1] !== '\\') {
            const group = readBraceGroup(src, k)!
            flushSpan(i)
            appendCaption(group.cs, group.ce)
            i = group.end
            continue
          }
          beginSpan(i, name.endsWith('caption') || name === 'captionof' || name === 'tablecomments' ? 'caption' : 'para')
          pushProtected(src.slice(i, k + 1), 'cmd', '')
          braceStack.push('region')
          i = k + 1
          continue
        }
        i = k
        continue
      }

      // 行内文本命令：保护 `\cmd{`，内容继续当散文
      const inline = macros.get(name)
      if (INLINE_COMMANDS.has(name) || inline?.mode === 'format' || captionFont(name, end) || noteFont(name, i, end)) {
        let k = end
        const opt = readOptional(src, k)
        if (opt !== null) k = opt
        const answer = inline?.mode === 'format' && inline.checklist ? answerMark(name) : undefined
        if (answer && src[k] === '{') {
          const group = readBraceGroup(src, k)
          const raw = group && src.slice(i, group.end)
          // Empty answers are immutable marks. Retain the entire old token
          // when reopening a translation that already paid for this row.
          if (group && raw && (opt !== null || group.ce === group.cs || inline?.mode === 'format' && inline.opaque?.has(raw))) {
            if (active) pushProtected(raw, 'cmd', '')
            i = group.end
            continue
          }
        }
        if (src[k] === '{') {
          if (!active) beginSpan(i, inAbstract ? 'abstract' : 'para')
          pushProtected(src.slice(i, k + 1), 'cmd', answer ? answer.en + ' ' : '')
          braceStack.push('inline')
          i = k + 1
          continue
        }
        if (active) pushProtected(src.slice(i, k), 'cmd', answer && opt === null ? answer.en : '')
        i = k
        continue
      }

      // \href{url}{text}
      if (name === 'href') {
        let k = end
        const g1 = readBraceGroup(src, k)
        if (g1) {
          if (!active) beginSpan(i, 'link')
          pushProtected(src.slice(i, g1.end), 'other', '')
          k = g1.end
          if (src[k] === '{') {
            pushProtected('{', 'cmd', '')
            braceStack.push('region')
            i = k + 1
            continue
          }
        }
        i = end
        continue
      }

      if (!titleField && (name === 'resizebox' || name === 'scalebox')) {
        const table = readScaledTable(src, name, end)
        if (table) {
          flushSpan(i)
          appendCaption(table.cs, table.ce, false, true)
          i = table.end
          continue
        }
      }
      if (tableDepth && (name === 'multicolumn' || name === 'multirow')) {
        const cell = readSpanningCell(src, name, end, macro => macros.get(macro)?.mode === 'format')
        if (cell) {
          flushSpan(i)
          const inner = scanLatex(src.slice(cell.cs, cell.ce), false, undefined, macros, depth + 1, exists, cell.literals)
          for (const row of inner.segments) {
            const start = cell.cs + row.start
            segments.push({ ...row, kind: cell.literals ? 'caption' : 'cell', start, end: cell.cs + row.end, line: lineOf(lineStarts, start) })
          }
          i = cell.end
          continue
        }
      }

      // 已知整条保护命令
      if (PROTECT_COMMANDS.has(name)) {
        let k = end
        if (src[k] === '*') k++
        // A newline after an optional citation argument or graphics
        // options is allowed. Never treat the key or filename as prose.
        const oneArgument = CITE_COMMANDS.has(name) || REF_COMMANDS.has(name) ||
          ['label', 'input', 'include', 'url', 'path', 'nolinkurl', 'includegraphics', 'includesvg', 'lstinputlisting',
            'plotone', 'pdfinfo', 'tablehead', 'colhead', 'tablewidth', 'tablecolumns', 'correspondingauthor'].includes(name)
        const limit = oneArgument ? 1 : name === 'markboth' || name === 'plottwo' || name === 'scalebox' ? 2 :
          name === 'rowcolors' || name === 'multirow' || name === 'multicolumn' || name === 'resizebox' ||
            name === 'DefineVerbatimEnvironment' || name === 'RecustomVerbatimEnvironment' ? 3 :
            name === 'plotfiddle' ? 7 : 0
        let groups = 0
        for (let guard = 0; guard < Math.max(name === 'multirow' ? 6 : 5, limit); guard++) {
          if (limit) {
            const next = argumentStart(src, k)
            if (src[next] === '[' || src[next] === '{') k = next
          }
          const opt = readOptional(src, k)
          if (opt !== null) {
            k = opt
            continue
          }
          if (src[k] === '{') {
            const g = readBraceGroup(src, k)
            if (!g) break
            k = g.end
            if (++groups === limit) break
            continue
          }
          break
        }
        const kind: ProtectedToken['kind'] = CITE_COMMANDS.has(name)
          ? 'cite'
          : REF_COMMANDS.has(name)
            ? 'ref'
            : 'cmd'
        if (name === 'input' || name === 'include') flushSpan(i)
        else if (active) pushProtected(src.slice(i, k), kind, '')
        i = k
        continue
      }

      // A macro can wrap an entire numbered equation, including values,
      // units and a label in separate arguments. Keep it out of the model.
      const spec = inDoc ? macros.get(name) : undefined
      if (spec && spec.mode !== 'listing' && spec.mode !== 'math-edge') {
        const args = macroArguments(src, end, spec)
        if (args) {
          if (spec.mode === 'inline-math') {
            const formula = src.slice(args.last, args.end - 1)
            if (onDisplay && !tableDepth) onDisplay(i, args.end, 'math', formula)
            if (!active) beginSpan(i, inAbstract ? 'abstract' : 'para')
            pushProtected(src.slice(i, args.end), 'math', '\\(' + formula + '\\)')
            i = args.end
          } else if (spec.mode === 'highlight') {
            // The soul package reconstructs tokens before native CJK shaping.
            // Only unpack plain explanations that can be typeset safely.
            const raw = src.slice(i, args.end)
            if (src[end] === '{' && highlightProse(src.slice(args.last, args.end - 1)) && !spec.opaque?.has(raw)) {
              if (!active) beginSpan(i, inAbstract ? 'abstract' : 'para')
              pushProtected(src.slice(i, args.last), 'cmd', '')
              braceStack.push('inline')
              i = args.last
            } else {
              if (active || titleField) {
                if (!active) beginSpan(i, 'title')
                pushProtected(raw, 'cmd', '')
              }
              i = args.end
            }
          } else if (spec.mode === 'replacement') {
            const shown = args.captions[0]
            // Protect the original revision suffix together with the
            // closing brace, including inside a caption or inline span.
            replacementEnds.set(shown.ce, args.end)
            if (active) {
              pushProtected(src.slice(i, shown.cs), 'cmd', '')
              braceStack.push('inline')
            }
            i = shown.cs
          } else if (spec.mode === 'captions') {
            flushSpan(i)
            for (const { cs, ce } of args.captions) appendCaption(cs, ce)
            i = args.end
          } else if (spec.mode === 'prose') {
            const raw = src.slice(i, args.end)
            // Author credit and contact blocks are metadata. Keep them out
            // of the translator even when the template uses a footnote.
            const contact = /(?:@|\\(?:Letter|email|corref)\b|\bcorresponding\s+authors?\b|\bequal\s+contribution\b)/i.test(raw)
            if (contact || spec.opaque?.has(raw)) {
              if (active) pushProtected(raw, 'cmd', '')
            } else if (active) {
              pushProtected(src.slice(i, args.last), 'cmd', '')
              braceStack.push('inline')
              i = args.last
              continue
            } else {
              const body = scanLatex(src.slice(args.last, args.end - 1), false, undefined, macros, depth + 1, exists)
              for (const row of body.segments) {
                const start = args.last + row.start
                segments.push({ ...row, templateText: true, start, end: args.last + row.end, line: lineOf(lineStarts, start) })
              }
            }
            i = args.end
          } else if (spec.mode === 'last') {
            // An explicit \newcommand{\revision}[2]{#2} only prints the
            // last argument. Keep discarded drafts and the wrapper intact.
            // Inline one-argument wrappers around cross-references often
            // carry template-specific keys and a cached reference phrase.
            if (active && spec.optional && spec.opaque?.has(src.slice(i, args.end))) {
              pushProtected(src.slice(i, args.end), 'cmd', '')
              i = args.end
              continue
            }
            if (active && spec.required === 1 && args.end - args.last < 140 &&
                /\\[A-Za-z@]*(?:ref|cite)\b/.test(src.slice(args.last, args.end)) &&
                (spec.opaque?.has(src.slice(i, args.end)) || !hasRevisionProse(src.slice(args.last, args.end - 1)))) {
              pushProtected(src.slice(i, args.end), 'cmd', '')
              i = args.end
              continue
            }
            if (!active) {
              i = args.last
              continue
            }
            pushProtected(src.slice(i, args.last), 'cmd', '')
            braceStack.push('inline')
            i = args.last
          } else {
            if (spec.mode === 'display') flushSpan(i)
            else if (active) pushProtected(src.slice(i, args.end), 'cmd', '')
            i = args.end
          }
          continue
        }
      }

      // 未知命令：保护命令名 + 紧跟的参数组（不吸收紧随其后的裸文本）
      {
        let k = end
        if (src[k] === '*') k++
        for (let guard = 0; guard < 2; guard++) {
          const opt = readOptional(src, k)
          if (opt !== null) {
            k = opt
            continue
          }
          if (src[k] === '{') {
            const g = readBraceGroup(src, k)
            if (!g) break
            k = g.end
            continue
          }
          break
        }
        if (!active && titleField) beginSpan(i, 'title')
        if (active) pushProtected(src.slice(i, k), 'cmd', '')
        i = k
        continue
      }
    }

    // ---------- 数学 ----------
    if (c === '$') {
      const { start, close, end: stop, display } = mathBoundary(src, i)
      if (onDisplay && inDoc && !tableDepth && close > start) {
        onDisplay(i, stop, display ? 'displaymath' : 'math', src.slice(start, close))
      }
      if (!active && inDoc) beginSpan(i, inAbstract ? 'abstract' : 'para')
      if (active) pushProtected(src.slice(i, stop), 'math', src.slice(i, stop))
      i = stop
      continue
    }

    // ---------- 空白 ----------
    if (c === '\n' || c === ' ' || c === '\t' || c === '\r') {
      let j = i
      let newlines = 0
      while (j < src.length && (src[j] === '\n' || src[j] === ' ' || src[j] === '\t' || src[j] === '\r')) {
        if (src[j] === '\n') newlines++
        j++
      }
      if (newlines >= 2) {
        flushSpan(i)
        i = j
        continue
      }
      if (active) payload += ' '
      i = j
      continue
    }

    // ---------- 表格单元格分隔 ----------
    if (c === '&') {
      if (active && braceStack.length > 0) pushProtected('&', 'align', '&')
      else flushSpan(i)
      i++
      continue
    }

    // ---------- 花括号 ----------
    if (c === '{') {
      if (active) {
        pushProtected('{', 'cmd', '')
        braceStack.push('inline')
      }
      i++
      continue
    }
    if (c === '}') {
      const end = replacementEnds.get(i) ?? i + 1
      if (active && braceStack.length > 0) {
        pushProtected(src.slice(i, end), 'cmd', '')
        const kind = braceStack.pop()
        i = end
        if (kind === 'region') flushSpan(i)
        continue
      }
      if (active) flushSpan(i)
      i = end
      continue
    }

    // ---------- 普通文本 ----------
    if (!active) {
      if (!inDoc) {
        i++
        continue
      }
      beginSpan(i, inAbstract ? 'abstract' : 'para')
    }
    // Uppercased journal titles may encode the second letter of an
    // element as a formatting command. Keep Cr XVII or Zn XXIII atomic.
    if (src[i + 1] === '\\' && c >= 'A' && c <= 'Z' && !/[A-Za-z0-9]/.test(src[i - 1] ?? '')) {
      const ion = /^([A-Z])\\lowercase\{([a-z])\}(?:~|[ \t]+)([IVXLCDM]{1,9})\b/.exec(src.slice(i, i + 60))
      if (ion) {
        pushProtected(ion[0], 'other', ion[1] + ion[2] + ' ' + ion[3])
        i += ion[0].length
        continue
      }
    }
    payload += c
    i++
  }

  flushSpan(src.length)
  if (exposed.length) {
    let next = 0
    for (const segment of segments) {
      while (next < exposed.length && exposed[next].end <= segment.start) next++
      const region = exposed[next]
      if (region && region.start <= segment.start && region.end >= segment.end) segment.templateText = true
    }
  }
  return { segments, docClass, title, authors, abstract: abstractText, warnings }
}

/** 收集源码里所有 \input / \include 引用 */
export function collectInputs(src: string): string[] {
  const out: string[] = []
  for (const input of collectFileInputs(src)) {
    if (input.dynamic) continue
    let p = input.directory ? input.directory.replace(/\/?$/, '/') + input.target : input.target
    if (!texExtension.test(p)) p += '.tex'
    out.push(p)
  }
  return out
}
