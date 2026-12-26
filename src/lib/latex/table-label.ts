/** Short table labels are often skipped by prose detection. Preserve any formatting wrappers. */
const labels: Record<string, string> = {
  'sub-cause': '具体原因', 'failed episodes': '失败回合数',
  'images read': '图像读取次数', 'metric programs': '度量程序数', technique: '技术',
  'frame differencing': '帧差法', 'color threshold': '颜色阈值', 'multi-camera cross-check': '多相机交叉核对',
  benchmark: '基准', episodes: '回合数', overall: '总体', file: '文件', 'supplied content': '提供的内容',
  'motion-control': '运动控制', 'feedback-control': '反馈控制', image: '图像', metric: '度量',
  processing: '处理', programs: '程序', clients: '客户端', effects: '影响',
  'possible neighbour': '可能的邻居', 'possible neighbor': '可能的邻居',
  accuracy: '准确率', 'attention method': '注意力方法', total: '总计', train: '训练',
  throughput: '吞吐量', epochs: '轮数', average: '平均', 'max seq. len.': '最大序列长度',
  baseline: '基线', validation: '验证', recall: '召回率',
  'layer type': '层类型', 'complexity per layer': '每层复杂度', sequential: '串行',
  operations: '操作数', 'maximum path length': '最大路径长度', 'self-attention': '自注意力',
  recurrent: '循环层', convolutional: '卷积层', 'self-attention (restricted)': '局部自注意力',
  'model name': '模型名称', model: '模型', method: '方法', 'full model': '完整模型',
  dataset: '数据集', task: '任务', scenario: '场景', general: '通用', 'avg.': '平均',
  'vision encoder': '视觉编码器', 'language model': '语言模型', optimizer: '优化器',
  'batch size': '批大小', 'learning rate': '学习率', 'weight decay': '权重衰减',
  'warmup steps': '预热步数', 'fine-tuning epochs': '微调轮数', 'image resolution': '图像分辨率',
  width: '宽度', depth: '深度', 'norm type': '归一化方式', 'loss type': '损失类型',
  'stage 1': '阶段一', 'stage 2': '阶段二', 'stage 3': '阶段三', 'semi-supervised': '半监督',
  'question:': '问题：', 'answer:': '回答：', '0-shot': '零样本', 'few-shot': '少样本',
}

// A train can be a vehicle category or a named benchmark scene. Keep the
// published English identifier alongside other class/scene names. Restrict
// the evidence to nearby cells in this row, never surrounding paragraphs.
function objectRow(source: string, at: number) {
  const left = source.slice(Math.max(0, at - 1200), at).split(/\\\\|\\(?:tabularnewline|cr)\b|\n\s*\n/).at(-1) ?? ''
  const right = source.slice(at, at + 1200).split(/\\\\|\\(?:tabularnewline|cr)\b|\n\s*\n/, 1)[0]
  const row = (left + right).replace(/(?<!\\)%[^\r\n]*/g, '')
    .replace(/\\(?:tiny|scriptsize|footnotesize|small|textbf|textit|textsf|makecell|emph|bfseries|bf)\b|[{}~]/g, '')
  const objects = /^(?:aero(?:plane)?|airplane|bike|bird|boat|bottle|bus|car|cat|chair|cow|dog|horse|mbike|motorcycle|person|plant|sheep|sofa|tv|truck|playroom|dr johnson)$/i
  return row.split(/(?<!\\)&/).some(cell => objects.test(cell.trim()))
}

const codedColumns = new Map([
  ['all', '合计'], ['cause of failure', '失败原因'], ['analyzed failed episodes', '已分析的失败回合'],
  ['failure category', '失败类别'], ['error category', '错误类别'], ['category', '类别'],
  ['label', '标签'], ['description', '说明'], ['number of cases', '案例数'], ['count', '数量'],
  ['code', '编号'], ['error type', '错误类型'], ['total', '总计'],
])

/** Recognize generic columns only in a table that actually enumerates
 * classes. In an ordinary benchmark, e.g. "All" can be a model variant. */
export function codedColumn(payload: string, source: string, at: number) {
  const value = codedColumns.get(payload.trim().toLowerCase())
  if (!value) return
  const prefix = source.slice(Math.max(0, at - 8192), at)
  const start = prefix.lastIndexOf('\\begin{tabular')
  const suffix = source.slice(at, at + 8192)
  const end = suffix.indexOf('\\end{tabular')
  if (start < 0 || end < 0 || prefix.lastIndexOf('\\end{tabular') > start ||
      suffix.slice(0, end).includes('\\begin{tabular')) return
  const block = prefix.slice(start) + suffix.slice(0, end)
  if ((block.match(/^[ \t]*[A-Z]\\[;,]\s+[A-Z][a-z]+ [a-z][^\n&]{5,}&/gm)?.length ?? 0) >= 2) return value
}

export function translateTableLabel(payload: string, source?: string, at = 0): string | undefined {
  const m = /^((?:⟦\d+⟧\s*)*)([^⟦⟧]+?)((?:\s*⟦\d+⟧)*)$/.exec(payload)
  if (!m) return
  const word = m[2].trim().toLowerCase()
  if (word === 'class' && source && /^class\s*&\s*sub-cause\s*&/i.test(source.slice(at, at + 160).trimStart())) {
    return m[1] + '类别' + m[3]
  }
  if (word === 'train' && source && objectRow(source, at)) return
  const label = labels[word] ?? (source && codedColumn(word, source, at))
  if (typeof label === 'string') return m[1] + label + m[3]
}

// Only match complete fields in a booktabs header. The same words can be
// benchmark names, prompts or file identifiers in the body of a table.
const headers = new Map([
  ['purpose', '用途'], ['scene', '场景'], ['verify', '验证'], ['inspect', '检查'],
  ['crop / zoom', '裁剪 / 缩放'], ['grid / markers', '网格 / 标记'], ['depth view', '深度图'],
  ['mask overlay', '掩码叠加'], ['mosaic', '拼接图'], ['processed images', '处理后图像'],
  ['tasks', '任务'], ['tool', '工具'], ['benchmark', '基准'], ['agent', '智能体'],
  ['model (effort)', '模型（推理强度）'], ['success (\\%)', '成功率（\\%）'],
  ['method', '方法'], ['setting', '设置'], ['success rate (\\%)', '成功率（\\%）'],
  ['processed\\\\images', '处理后\\\\图像'], ['targets traced to\\\\computed coordinates', '可追溯至计算\\\\坐标的目标'],
  ['motion commands\\\\per episode', '每回合\\\\运动指令数'], ['through own\\\\programs', '通过自编\\\\程序'],
  ['feedback\\\\program', '反馈\\\\程序'], ['reads\\\\force', '读取\\\\力值'], ['velocity\\\\servo', '速度\\\\伺服'],
  ['turns, median\\\\(succ. / fail.)', '回合轮数中位数\\\\（成功 / 失败）'],
  ['tokens / turn,\\\\median', '每轮词元数\\\\中位数'], ['cost (\\$),\\\\mean', '平均费用\\\\（\\$）'],
  ['cost per\\\\success (\\$)', '每次成功\\\\费用（\\$）'],
])

export function localizeTableHeaders(source: string, masked: string) {
  const changes: Array<{ at: number; end: number; value: string }> = []
  for (const header of masked.matchAll(/\\toprule\b([\s\S]{1,2560}?)\\midrule\b/g)) {
    const text = header[1]
    if (!text.includes('&') || /\\(?:begin|end|toprule|def|newcommand|verb|texttt)\b|#/.test(text)) continue
    const before = masked.slice(Math.max(0, header.index - 640), header.index)
    if (!/^\\begin\{(?:tabular\*?|tabularx|longtable)\}/.test(before.slice(before.lastIndexOf('\\begin{'))) ||
        before.lastIndexOf('\\end{') > before.lastIndexOf('\\begin{')) continue
    const start = header.index + '\\toprule'.length
    // Preserve the span count, column specification, line breaks, units
    // and any unrecognized LaTeX. Never edit across a source comment.
    const edits: typeof changes = []
    for (const item of text.matchAll(/(?:^|&|\\\\)\s*(?:\\(?:multi(?:row|column)\{[^{}]*\}\{[^{}]*\}|makecell)\{)*([A-Za-z][A-Za-z /(),.$%\\-]{0,86}?)(?=\}*\s*(?:&|\\\\(?![A-Za-z(])|$))/g)) {
      const key = item[1]
      const at = start + item.index + item[0].length - key.length
      const value = headers.get(key.toLowerCase())
      if (value && source.slice(at, at + key.length) === key) edits.push({ at, end: at + key.length, value })
    }
    if (edits.length >= 2 && /(?:depth view|processed images|motion commands|reads\\\\force|traced to|cost per|model \(effort\)|\btool\s*&\s*purpose\b)/i.test(text)) changes.push(...edits)
  }
  for (const { at, end, value } of changes.reverse()) source = source.slice(0, at) + value + source.slice(end)
  return source
}
