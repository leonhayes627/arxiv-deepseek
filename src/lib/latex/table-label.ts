/** Short table labels are often skipped by prose detection. Preserve any formatting wrappers. */
const labels: Record<string, string> = {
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
  if (word === 'train' && source && objectRow(source, at)) return
  const label = labels[word] ?? (source && codedColumn(word, source, at))
  if (typeof label === 'string') return m[1] + label + m[3]
}
