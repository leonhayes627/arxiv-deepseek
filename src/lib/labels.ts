import { SCAN_REVISION, type PaperState, type Stage } from './types'

export const STAGE_LABEL: Record<Stage, string> = {
  queued: '排队中',
  paused: '已暂停',
  downloading: '下载源码',
  parsing: '解析结构',
  segmenting: '切分段落',
  preflight: '免费预检',
  translating: '翻译',
  assembling: '组装',
  compiling: '编译 PDF',
  checking: '检查排版',
  done: '已完成',
  degraded: '仅对照',
  failed: '失败',
}

export const STAGE_ORDER: Stage[] = [
  'downloading',
  'parsing',
  'segmenting',
  'preflight',
  'translating',
  'assembling',
  'compiling',
  'checking',
]

export const STAGE_DESC: Record<string, string> = {
  queued: '等待前面的论文处理完成',
  downloading: '正在获取论文原稿和元数据，可以暂停后继续',
  parsing: '定位主文件与文档类',
  segmenting: '保护式切段，抽离公式与命令',
  preflight: '正在本机试编译中文 PDF，通过后才会调用 DeepSeek',
  translating: '逐段翻译，校验占位标记',
  assembling: '回填译文并注入中文支持',
  compiling: '测量表格和图文尺寸，生成中文 PDF',
  checking: '逐页检查 PDF 边界、图表位置与编译警告',
}

export function badgeClass(stage: Stage): string {
  if (stage === 'done') return 'badge done'
  if (stage === 'degraded' || stage === 'paused') return 'badge warn'
  if (stage === 'failed') return 'badge fail'
  return 'badge run'
}

export function needsReview(p: PaperState): boolean {
  return p.stage === 'done' && (!!p.fallbackCount || !!p.pdfFallbackCount || (!!p.layout && p.layout.status !== 'pass'))
}

/** A zero fallback count covers only the text known to that scanner.
 * Check older completed papers on open, without modifying their files. */
export function shouldInspectScan(p: PaperState) {
  return !p.preview && p.segmentTotal > 0 && (p.stage === 'done' || p.stage === 'degraded') &&
    (!!p.fallbackCount || (p.scanRevision ?? 0) < SCAN_REVISION)
}

export function paperStatus(p: PaperState) {
  if (p.stage === 'translating') return '翻译中 ' + p.segmentDone + '/' + p.segmentTotal
  if (p.stage === 'paused' && ['LAYOUT_PREFLIGHT', 'PREFLIGHT_INPUT'].includes(p.error?.code ?? '')) return '预检未通过'
  if (p.stage !== 'done') return p.preview && p.stage === 'degraded' ? '试排失败' : STAGE_LABEL[p.stage]
  if (p.fallbackCount) return p.preview ? '样张待复核' : '待补译 ' + p.fallbackCount + ' 段'
  if (p.pdfFallbackCount) return p.preview ? '样张待复核' : 'PDF 中保留原文 ' + p.pdfFallbackCount + ' 段'
  if (p.layout?.status === 'review') return '排版待复核'
  if (p.layout?.status === 'partial') return '检查不完整'
  return p.preview ? '试排完成' : '已完成'
}

export function authorNames(authors: string[], limit = 5) {
  const names = authors.map(a => a.replace(/^center\s+(?=[A-Z])/, '')
    .replace(/\$\s*\^\s*(?:\{[^{}$]{1,18}\}|[\d*,†‡§¶\s]+|\\(?:ast|dagger|ddagger|star))\s*\$/g, '')
    .replace(/\s+/g, ' ').trim()).filter(Boolean)
  return names.slice(0, limit).join('、') + (names.length > limit ? ' 等' : '')
}

/** These phases can still lead to billable requests. Never pause a free
 * recompile in the middle of committing edits or publishing its PDF. */
export function canPauseTranslation(state: Pick<PaperState, 'stage' | 'preview' | 'compileOnly'>) {
  return !state.preview && !state.compileOnly && ['queued', 'downloading', 'parsing', 'segmenting', 'preflight', 'translating'].includes(state.stage)
}

export function isRunning(stage: Stage): boolean {
  return stage === 'queued' || STAGE_ORDER.includes(stage)
}

export function stageIndex(stage: Stage): number {
  return STAGE_ORDER.indexOf(stage)
}

export function progressPercent(state: PaperState): number {
  const idx = stageIndex(state.stage)
  if (state.stage === 'done' || state.stage === 'degraded') return 100
  if (state.stage === 'failed') return 100
  if (idx < 0) return 0
  const base = (idx / STAGE_ORDER.length) * 100
  if (state.stage === 'translating' && state.segmentTotal > 0) {
    const inner = (state.segmentDone / state.segmentTotal) * (100 / STAGE_ORDER.length)
    return Math.min(99, base + inner)
  }
  return base
}

export function formatTime(iso: string): string {
  const d = new Date(iso)
  const diff = Date.now() - d.getTime()
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} 小时前`
  const day = Math.floor(h / 24)
  if (day < 30) return `${day} 天前`
  return d.toLocaleDateString('zh-CN')
}
