// Increment when new readable content can be found in a previously
// completed scan. Never infer scanner capabilities from wall-clock time.
export const PATH_SCAN_REVISION = 3
// Revision 4 also reads captions stored in invoked float definitions and
// text in conditional camera-ready wrappers. File paths are unchanged.
// Revision 5 adds journal front matter, declared prose wrappers and
// selected etoolbox bodies that older scans could skip.
export const SCAN_REVISION = 5

/** 论文处理阶段。degraded 表示"只出双语对照，未出中文 PDF"。 */
export type Stage =
  | 'queued'
  | 'downloading'
  | 'parsing'
  | 'segmenting'
  | 'preflight'
  | 'translating'
  | 'assembling'
  | 'compiling'
  | 'checking'
  | 'done'
  | 'degraded'
  | 'paused'
  | 'failed'

export interface PaperMeta {
  id: string
  version?: string
  title?: string
  titleZh?: string
  authors?: string[]
  abstract?: string
  abstractZh?: string
  docClass?: string
  primaryClass?: string
  publishedAt?: string
}

export interface LayoutIssue {
  kind: 'edge' | 'blank' | 'overflow' | 'collision' | 'font' | 'wrap' | 'reference' | 'size'
  /** Physical PDF page, independent of printed page labels. */
  page?: number
  line?: number
  message: string
}

export interface LayoutReport {
  status: 'pass' | 'review' | 'partial'
  pages: number
  rendered: number
  textPages?: number
  boxes: number
  figurePages?: number[]
  /** PDF artwork can contain collisions independent of the translated layout. */
  labelOverlapPages?: number[]
  issueCount: number
  issues: LayoutIssue[]
  incomplete?: string
}

export interface PaperState {
  layout?: LayoutReport
  /** A layout sample has a separate cache key. It must never enter the paid translation branch. */
  preview?: boolean
  /** Explicit original-page mode, distinct from PDF fallback for a source-less submission. */
  preservePages?: boolean
  pdfSource?: { pages: number; textPages: number; orientation?: 'preview' | 'unknown' }
  id: string
  /** 只记录公开的模型信息，凭据不进入论文缓存。 */
  translation?: TranslationSettings
  scanRevision?: number
  fallbackCount?: number
  /** 有有效译文但 PDF 为保证排版使用原文的段落，不需要付费补译。 */
  pdfFallbackCount?: number
  previousAvailable?: boolean
  compileOnly?: boolean
  usage?: { requests: number; promptTokens: number; completionTokens: number }
  meta: PaperMeta
  stage: Stage
  segmentTotal: number
  segmentDone: number
  /** 编译修复轮次，0 表示未进入修复 */
  compileRounds: number
  /** 人可读的告警（如某段回退原文、编译降级） */
  warnings: string[]
  /** 过程说明（如注释了哪些冲突宏包），仅供排查，不作为问题提示 */
  notes?: string[]
  error?: { code: string; message: string; detail?: string }
  /** 相对 paperDir 的路径 */
  pdfPath?: string
  createdAt: string
  updatedAt: string
}

/** Read-only local scan of an existing edition, before a paid retry. */
export interface RetryPlan {
  updatedAt: string
  refresh: boolean
  preserved: number
  localized: number
  added: number
  remaining: number
}

export interface TranslationSettings {
  provider: 'deepseek'
  model: string
  concurrency: number
}

export interface LayoutSelfTest {
  status: 'pass' | 'limited' | 'error'
  message: string
}

export interface PublicSettings extends TranslationSettings {
  keySource: 'environment' | 'windows' | 'memory' | null
  hasSeparateSavedKey?: boolean
  canRemember: boolean
  revision?: string
  glossary?: string
}

/** 受保护片段：绝不送进模型，原样保留 */
export interface ProtectedToken {
  raw: string
  kind: 'math' | 'cite' | 'ref' | 'cmd' | 'verb' | 'comment' | 'align' | 'other'
  /** 阅读器展示用（如 [41]、$x^2$） */
  display: string
}

export interface Segment {
  /** Text inside a subfigure's optional caption. A translated ] must stay grouped. */
  optionalCaption?: boolean
  runningTitle?: boolean
  id: number
  /** Content hidden by a recognized template wrapper in older scans. */
  templateText?: true
  /** 相对 srcDir 的文件路径 */
  file: string
  /** 在文件中的字符区间 [start, end) */
  start: number
  end: number
  /** 起始行（1-based），用于编译报错反查 */
  line: number
  kind: 'para' | 'heading' | 'abstract' | 'caption' | 'item' | 'footnote' | 'title' | 'cell' | 'link' | 'keywords'
  /** 送模型的文本（受保护片段已替换为 ⟦k⟧） */
  payload: string
  /** 原文区间的原始 latex，用于编译失败时回滚 */
  origLatex?: string
  /** 有序受保护片段，索引即哨兵编号 */
  tokens: ProtectedToken[]
  /** 模型返回（含哨兵） */
  zhPayload?: string
  /** 人工校对后的本地译文，重新编译时优先于自动表头。 */
  reviewed?: boolean
  /** 本地规则填入的短标签。用户校对与已付费译文不继承此标记。 */
  localLabel?: true
  /** 回填后的 latex，可直接替换原文区间 */
  zhLatex?: string
  /** 阅读器用：中文（公式保持 $...$ 形式） */
  zhText?: string
  /** 阅读器用：英文（公式保持 $...$ 形式） */
  enText?: string
  status: 'pending' | 'done' | 'fallback' | 'failed'
  attempts: number
  error?: string
}

/** 一次编译的结果 */
export interface CompileResult {
  ok: boolean
  rounds: number
  log: string
  /** Nonfatal BibTeX errors must not trigger translation retries. */
  bibliographyWarning?: string
  /** 从日志解析出的错误 */
  errors: CompileError[]
  pdfPath?: string
}

export interface CompileError {
  file?: string
  line?: number
  message: string
  kind:
    | 'missing-package'
    | 'missing-file'
    | 'missing-font'
    | 'font-map'
    | 'disk-full'
    | 'brace'
    | 'env'
    | 'math'
    | 'encoding'
    | 'driver'
    | 'alignment'
    | 'undefined'
    | 'other'
}
