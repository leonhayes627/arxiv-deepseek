import type { Segment } from '../types'
import { readBraceGroup, visibleSource } from './lex'

/** Short table labels are often skipped by prose detection. Preserve any formatting wrappers. */
const labels: Record<string, string> = {
  'sub-cause': '具体原因', 'failed episodes': '失败回合数',
  'decision thresholds': '决策阈值', 'risks and harms': '风险与危害', 'multi-image scenarios': '多图场景',
  'video + single-image': '视频 + 单图', 'video + multi-image': '视频 + 多图',
  'instruction family': '指令类别', 'example instruction': '指令示例', 'explanation': '解释',
  'num examples': '示例数', 'require termination': '需要终止', 'no termination required': '无需终止',
  'plan rate': '规划率', 'execution rate': '执行率', 'param (m)': '参数量 (M)',
  'param (train/total)': '参数量（训练/总计）', 'llm decoder': 'LLM 解码器',
  'reference image': '参考图像', 'goal image': '目标图像', 'target image': '目标图像',
  'robot-use agent': '机器人操作智能体', 'unseen benchmark': '未见基准', 'in-domain': '域内',
  'out-of-domain': '域外', 'standard error': '标准误', 'confidence interval': '置信区间',
  'control group': '对照组', 'treatment group': '处理组', 'sample size': '样本量',
  'question id': '问题编号', 'question text': '问题内容', 'allowed values': '可选值',
  'sharpe ratio': '夏普比率', 'average return': '平均收益', 'standard deviation': '标准差',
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
  'zero-shot': '零样本', 'zero-shot (baseline)': '零样本（基线）',
  'zero shot': '零样本', 'one-shot': '单样本', 'in-context learning': '上下文学习',
  'not available': '不可用', 'not applicable': '不适用', success: '成功', failure: '失败',
  'no perturbation': '无扰动', 'visual observation': '视觉观测', 'coordinate mapping': '坐标映射',
  'action execution': '动作执行', 'with demonstration': '有示范', 'without demonstration': '无示范',
  'text demonstration': '文本示范', 'image demonstration': '图像示范',
  'correct hand': '用手正确', 'end-to-end': '端到端', 'cross-attn': '交叉注意力',
  'left wrist': '左腕', 'right wrist': '右腕', 'head camera': '头部相机', 'wrist camera': '腕部相机',
  'negated cartesian axes': '笛卡尔坐标轴取反', 'no demonstration': '无示范',
  'no skills': '无技能', 'skills on': '启用技能', 'tasks / skills': '任务 / 技能',
  'images only': '仅图像', 'full system': '完整系统', 'earlier run': '早期实验',
  'robot calls': '机器人调用次数', 'pictures shown': '显示图像数', 'prompt tokens': '提示词元数',
  'output tokens': '输出词元数', 'per task': '按任务', 'step limit': '步数上限',
  'time limit': '时间上限', 'reply limit': '回复上限', 'all trajectories': '全部轨迹',
  'general text': '通用文本', 'verified parameters': '已验证参数', 'scripted tests': '脚本测试',
  'image encoder': '图像编码器', 'context length': '上下文长度', 'training tokens': '训练词元数',
  'training epochs': '训练轮数', 'packed batch size': '打包批大小', 'image tile threshold': '图像分块阈值',
  'model type': '模型类型', 'model date': '模型日期', 'primary intended uses': '主要预期用途',
  'out-of-scope uses': '范围外用途', 'multi-task': '多任务', 'structured language': '结构化语言',
  'avg': '平均', 'samples': '样本数',
}

const proseLabels = new Map([
  ['scaled dot-product attention', '缩放点积注意力'], ['multi-head attention', '多头注意力'],
  ['cross-attention', '交叉注意力'], ['self-attention', '自注意力'], ['input prompt', '输入提示'],
  ['detailed description', '详细描述'], ['complex reasoning', '复杂推理'], ['model output', '模型输出'],
  ['example input', '输入示例'], ['example output', '输出示例'], ['experimental results', '实验结果'],
  ['qualitative results', '定性结果'], ['quantitative results', '定量结果'], ['ablation study', '消融实验'],
  ['multimodal chatbot', '多模态聊天机器人'], ['science qa', '科学问答'],
])

export function standaloneLabel(payload: string) {
  if (payload.length <= 48) return proseLabels.get(payload.trim().toLowerCase())
}

// Many short column headings are ambiguous in body text or benchmark lists.
// Confine those translations to the actual heading region of a ruled table.
const columnNames = new Map([
  ['name', '名称'], ['module', '模块'], ['modules', '模块'], ['literature', '文献'],
  ['time period', '时间段'], ['past context', '历史背景'], ['question', '问题'], ['questions', '问题数'],
  ['articles', '文章'], ['language', '语言'], ['vocab', '词表'], ['emb. dim.', '嵌入维度'],
  ['release', '发布'], ['date', '日期'], ['window', '窗口'], ['diff', '差值'], ['diff.', '差值'],
  ['mean', '均值'], ['std. dev.', '标准差'], ['error', '误差'], ['variance', '方差'],
  ['condition', '条件'], ['conditions', '条件'], ['entry', '条目'], ['type', '类型'], ['score', '得分'],
  ['scores', '得分'], ['best policy', '最佳策略'], ['policy', '策略'], ['successes', '成功次数'],
  ['failures', '失败次数'], ['task subset', '任务子集'], ['pairs', '配对数'], ['image demo', '图像示范'],
  ['text demo', '文本示范'], ['perturbed component', '受扰部件'], ['layout', '布局'], ['outcome', '结果'],
  ['calls', '调用次数'], ['call', '调用'], ['change', '变化'], ['notes', '说明'], ['tries', '尝试次数'],
  ['observation', '观测'], ['media', '媒体'], ['input', '输入'], ['output', '输出'], ['text', '文本'],
  ['setup', '设置'], ['setting', '设置'], ['settings', '设置'], ['environment', '环境'], ['control', '控制'],
  ['split', '划分'], ['size', '大小'], ['parameters', '参数'], ['params', '参数'], ['params.', '参数'],
  ['results', '结果'], ['time', '时间'], ['latency', '延迟'], ['cost', '成本'], ['speed', '速度'],
  ['number', '数量'], ['count', '数量'], ['source', '来源'], ['target', '目标'], ['input size', '输入大小'],
  ['description', '说明'], ['value', '值'], ['category', '类别'], ['metric', '指标'], ['metrics', '指标'],
  ['step', '步骤'], ['steps', '步数'], ['data', '数据'], ['example', '示例'], ['examples', '示例'],
  ['tasks', '任务'], ['skills', '技能'], ['instances', '实例数'], ['suite', '任务集'],
  ['simulator', '模拟器'], ['robot', '机器人'], ['cameras', '相机'], ['code lines', '代码行数'],
  ['prompt chars.', '提示字符数'], ['median lines', '行数中位数'], ['max. lines', '最大行数'],
  ['median chars.', '字符数中位数'], ['total chars.', '总字符数'], ['effect', '作用'],
  ['benchmark, setting', '基准与设置'], ['before', '之前'], ['after', '之后'],
  ['solved', '成功数'], ['rows', '行数'], ['records', '记录数'], ['turns', '轮次'],
  ['returns', '返回值'], ['perception', '感知'], ['geometry', '几何'], ['outlines', '轮廓'],
  ['and camera', '与相机'], ['seen', '已见'], ['unseen', '未见'], ['atomic', '原子任务'],
  ['trainable', '可训练'], ['layers', '层数'], ['filters', '滤波器数'], ['heads', '头数'],
])

const perturbationLabels = new Map([
  ['base', '无扰动'], ['static', '静态'], ['dynamic', '动态'], ['condition', '条件'],
  ['environment', '环境'], ['observation', '观测'], ['execution', '执行'],
  ['robot', '机器人'], ['language', '语言'],
])

// Single-word labels can also be names. Require nearby numerical
// observations for statistics and an exact separator for paired topics.
const statistics = new Map([
  ['mean', '均值'], ['median', '中位数'], ['variance', '方差'], ['min.', '最小值'], ['max.', '最大值'],
  ['observations', '观测数'], ['obs.', '观测数'], ['observations (mn)', '观测数（百万）'],
  ['constant', '常数项'], ['intercept', '截距'], ['pooled', '合并'], ['adj r-squared', '调整后决定系数'],
  ['top quintile', '最高五分位组'], ['bottom quintile', '最低五分位组'],
])
const topics = new Map([
  ['accuracy', '准确率'], ['precision', '精确率'], ['recall', '召回率'], ['speed', '速度'],
  ['training', '训练'], ['evaluation', '评估'], ['testing', '测试'], ['validation', '验证'],
  ['length', '长度'], ['dedup', '去重'], ['scope', '范围'], ['object', '对象'],
  ['revenue', '营收'], ['sales', '销售'], ['growth', '增长'], ['investment', '投资'],
  ['margins', '利润率'], ['profitability', '盈利能力'], ['financing', '融资'], ['capital structure', '资本结构'],
  ['risk', '风险'], ['uncertainty', '不确定性'], ['expectations', '预期'], ['surprise', '意外'],
  ['management tone', '管理层语气'], ['credibility', '可信度'], ['industry', '行业'], ['competitive position', '竞争地位'],
  ['attention', '注意力'], ['processing difficulty', '处理难度'], ['timing', '时机'], ['persistence', '持续性'],
  ['technology', '技术'], ['innovation', '创新'], ['global crisis', '全球危机'], ['macro shocks', '宏观冲击'],
  ['human capital', '人力资本'], ['labor', '劳动力'], ['labour', '劳动力'], ['second-order effects', '二阶效应'],
  ['safety', '安全性'], ['robustness', '鲁棒性'], ['efficiency', '效率'], ['cost', '成本'],
])

// Protocol tables often contain only a unit, ranges and a count. Keep
// the original digits, order, separators and TeX en dashes in the value.
function protocolTerm(payload: string, tail: string) {
  const seed = /^Seeds? (\d+(?:--\d+)?(?:, \d+(?:--\d+)?)*)(?:; layouts? (\d+(?:--\d+)?))?$/.exec(payload)
  if (seed) return '种子 ' + seed[1] + (seed[2] ? '；布局 ' + seed[2] : '')
  const ratio = /^(\d+ *\/ *\d+) \((\d+) instances?\)$/.exec(payload)
  if (ratio) return ratio[1] + '（' + ratio[2] + ' 个实例）'
  const count = /^(Hidden layouts; )?(\d+)\/task(?:\/(seed|setting))?$/.exec(payload)
  if (count) return (count[1] ? '隐藏布局；' : '') + count[2] + '/任务' +
    (count[3] === 'seed' ? '/种子' : count[3] === 'setting' ? '/设置' : '')
  const score = /^Score; (micro|macro) (SR|F1)$/.exec(payload)
  if (score) return '得分；' + (score[1] === 'macro' ? '宏' : '微') + '平均 ' + score[2]
  if (/^(?:Development|Test|Official test)$/.test(payload) &&
      /^\s*&\s*(?:Seeds? \d|Hidden layouts;)/.test(tail.slice(payload.length))) {
    return payload === 'Development' ? '开发集' : payload === 'Test' ? '测试集' : '正式测试'
  }
  const layers = /^(?:(Transformer) \((\d+) layers?\)|(\d+) layers?)$/.exec(payload)
  if (layers) return layers[1] ? layers[1] + '（' + layers[2] + ' 层）' : layers[3] + ' 层'
}

function tableTerms(payload: string, source: string, at: number) {
  if (payload.length > 88) return
  const pair = /^([A-Za-z -]+) ⟦0⟧ ([A-Za-z -]+)$/.exec(payload)
  if (pair && source.startsWith(pair[1] + ' \\& ' + pair[2], at)) {
    const left = topics.get(pair[1].toLowerCase()), right = topics.get(pair[2].toLowerCase())
    if (left && right) return left + '⟦0⟧' + right
  }
  const quantity = /^([1-9]\d*) (trials?|seeds?|min)$/.exec(payload)
  if (quantity) return quantity[1] + (quantity[2] === 'min' ? ' 分钟' : quantity[2].startsWith('trial') ? ' 次试验' : ' 个种子')
  const tail = source.slice(at, at + 220)
  if (tail.startsWith(payload)) {
    const protocol = protocolTerm(payload, tail)
    if (protocol) return protocol
  }
  if (payload === 'Adj.⟦0⟧⟦1⟧' && /^Adj\.\\ \$R\^2\$\s*&/.test(tail)) return '调整后⟦0⟧⟦1⟧'
  if (payload === 'Agreement rate (⟦0⟧)' && tail.startsWith('Agreement rate (\\%)')) return '一致率 (⟦0⟧)'
  if (/^Text Q\d+$/.test(payload) && /^\s*&/.test(tail.slice(payload.length)) &&
      /\bText Q\d+\s*&\s*Text Q\d+\s*&\s*Diff\b/.test(source.slice(Math.max(0, at - 48), at + 62))) return '文本' + payload.slice(4)
  if (payload === 'Diff' && /\bText Q\d+\s*&\s*Text Q\d+\s*&\s*$/.test(source.slice(Math.max(0, at - 50), at))) return '差值'
  if (payload === 'Period' && /^Period\s*&[^\\\n]*(?:\\multicolumn\{\d+\}\{[clr]\}\{)?\d{4}[-/]/.test(tail)) return '时期'
  if (payload === 'Avg. Ret.' && /\bSharpe Ratio\s*&\s*$/i.test(source.slice(Math.max(0, at - 58), at))) return '平均收益'
  const stat = statistics.get(payload.toLowerCase())
  if (stat && /^\s*&\s*[+\-]?\d[\d,.]*\s*&\s*[+\-]?\d/.test(tail.slice(payload.length))) return stat
}

function contextualLabel(word: string, source: string, at: number) {
  if (word.length > 72) return
  const before = source.slice(Math.max(0, at - 1800), at)
  const after = source.slice(at, at + 1800)
  const neighborhood = before.slice(-192) + after.slice(0, 192)
  if (word === 'head' && /left wrist/i.test(neighborhood) && /right wrist/i.test(neighborhood)) return '头部'
  if (word === 'none' && /&\s*No (?:perturbation|change|augmentation|noise)\b/i.test(after.slice(0, 96))) return '无'
  const start = before.lastIndexOf('\\begin{tabular')
  const rule = before.lastIndexOf('\\hline')
  const from = Math.max(before.lastIndexOf('\\toprule'),
    start >= 0 && rule > start && !before.slice(start, rule).includes('\\\\') ? rule : -1)
  const to = after.search(/\\(?:midrule|hline)\b/)
  if (from >= 0 && to >= 0) {
    const header = before.slice(from) + after.slice(0, to)
    if (header.includes('&') && !/\\(?:end|begin|midrule|bottomrule|caption)\b|(?<!\\)%/.test(header)) {
      const table = before.split(/\\(?:begin|end)\{table\*?\}/).at(-1) + after.split(/\\(?:begin|end)\{table\*?\}/, 1)[0]
      if (/\bscore\b/i.test(header) && /\bnotes\b/i.test(header) &&
          /\b(?:piano|semitones?|chords?|melody|musical|octaves?|midi)\b/i.test(table)) {
        if (word === 'score') return '乐谱'
        if (word === 'notes') return '音符数'
      }
      if (word === 'wall' && /\b(?:tries|runtime|time)\b/i.test(header)) return '耗时'
      if (word === 'body' && /\b(?:task|observation|robot)\b/i.test(header)) return '本体'
      if (word === 'head' && /\bwrist\b/i.test(header)) return '头部'
      if (/\bLost\s*&\s*Gained\b/i.test(header)) {
        if (word === 'lost') return '转败'
        if (word === 'gained') return '转胜'
      }
      if (/\bGen(?:eralization|\.)\s*&\s*Prec(?:ision|\.)\s*&\s*(?:Long-Horizon|LH)\b/i.test(header)) {
        if (word === 'mem.') return '记忆'
        if (word === 'all') return '总体'
        const name = benchmarkGroups.get(word)
        if (name) return name
      }
      return columnNames.get(word)
    }
  }
  const tasks = /^(official )?(\d+)(?:-task| tasks?)$/.exec(word)
  if (tasks) return (tasks[1] ? '官方 ' : '') + tasks[2] + ' 项任务'
  const subset = /^zero-shot (\d+\/\d+) \((\d+) tasks?\)$/.exec(word)
  if (subset) return '零样本 ' + subset[1] + '（' + subset[2] + ' 项任务）'
  const steps = /^([+-]?\d+) semitones?$/.exec(word)
  if (steps) return steps[1] + ' 个半音'
  if (start >= 0 && !before.slice(start).includes('\\end{tabular')) {
    const region = before.slice(start)
    const block = region + after.split(/\\(?:end|begin)\{tabular/, 1)[0]
    if (perturbationLabels.has(word) && /\bStatic\s*&/.test(block) && /\bDynamic\s*&/.test(block) &&
        /\bBase\s*&/.test(block) && /\\quad\s+Observation\s*&/.test(block)) return perturbationLabels.get(word)
    if (word === 'leaderboard' && /\b(?:SR|Score|Method|Rank)\s*&/i.test(block)) return '排行榜'
    if (word === 'skills' && /\b(?:Characters|Verified parameters|Step costs)\s*&/.test(block)) return '技能'
    if (word === 'characters' && /\bSkills\s*&/.test(block)) return '字符数'
    if (/\bPrompt tokens\s*&/i.test(block)) {
      if (word === 'turns') return '轮次'
      if (word === 'steps') return '步数'
      if (word === 'median') return '中位数'
    }
    if (word === 'text' && /\b(?:image|condition|modality)\b/i.test(region)) return '文本'
    if (word === 'diagnostic' && /\b(?:score|entry|type)\b/i.test(region)) return '诊断'
    if (word === 'report' && /\bmedia\b/i.test(region)) return '报告'
    if (word === 'humanoid' && /\b(?:body|robot)\b/i.test(region)) return '人形机器人'
  }
  const shots = /^(\d+)-shot$/.exec(word)
  if (shots) return shots[1] + ' 样本'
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
  if (source && /^time ⟦\d+⟧\d+(?:\.\d+)?$/.test(payload) && /^\s*time\s*\$\\times\$/.test(source.slice(at, at + 50))) {
    return '时间' + payload.slice(4)
  }
  const term = source && tableTerms(payload, source, at)
  if (term) return term
  const m = /^((?:⟦\d+⟧\s*)*)([^⟦⟧]+?)((?:\s*⟦\d+⟧)*)$/.exec(payload)
  if (!m) return
  const word = m[2].trim().toLowerCase()
  if (word === 'class' && source && /^class\s*&\s*sub-cause\s*&/i.test(source.slice(at, at + 160).trimStart())) {
    return m[1] + '类别' + m[3]
  }
  if (source) {
    if (word === 'rank' && /^rank\s*&\s*(?:module|model|method|team|name|question)\b/i.test(source.slice(at, at + 90))) return '排名'
    if (word === 'long' || word === 'short' || word === 'ret' || word === 'std' || word === 'avg. ret.') {
      const nearby = source.slice(Math.max(0, at - 1600), at + 160)
      if (/\bLong\s*&\s*Short\s*&\s*L-S\b/i.test(nearby.slice(Math.max(0, nearby.lastIndexOf('\\begin{tabular'), nearby.lastIndexOf('\\end{tabular'))))) {
        const value = { long: '多头', short: '空头', ret: '收益', std: '标准差', 'avg. ret.': '平均收益' }[word]
        return m[1] + value + m[3]
      }
    }
  }
  if (word === 'train' && source && objectRow(source, at)) return
  const label = labels[word] ?? standaloneLabel(word) ?? (source && (contextualLabel(word, source, at) ?? codedColumn(word, source, at)))
  if (typeof label === 'string') return m[1] + label + m[3]
}

// Literal headings inside the definition of a figure layout are not normal
// prose segments. Only localize a complete, typeset field in a figure; never
// edit a file path, ref key, TikZ node, inline code, or a comment.
const panelLabels = new Map([
  ['left wrist', '左腕'], ['right wrist', '右腕'], ['head', '头部'],
  ['early turn', '前一轮'], ['later turn', '后一轮'], ['masked', '已遮蔽'],
  ['capabilities', '能力'], ['limits', '局限'], ['limitations', '局限'],
  ['input', '输入'], ['output', '输出'], ['prediction', '预测'], ['ground truth', '真实值'],
  ['before', '之前'], ['after', '之后'], ['results', '结果'], ['reference', '参考'],
])

export function localizePanelLabels(tex: string) {
  if (!tex.includes('\\begin{figure') || !tex.includes('\\includegraphics')) return tex
  const edits: { at: number; end: number; label: string }[] = []
  for (const m of visibleSource(tex).matchAll(/\\begin\{(figure\*?)\}([\s\S]{1,65536}?)\\end\{\1\}/g)) {
    const body = m[2]
    if (!body.includes('\\includegraphics') || body.includes('\\begin{figure')) continue
    const offset = m.index! + m[0].indexOf('}') + 1
    const views = /(?:Left wrist|左腕)/i.test(body) && /(?:Right wrist|右腕)/i.test(body)
    const macros = new Set<string>()
    for (const decl of body.matchAll(/\\newcommand\{\\([a-zA-Z]*?(?:head|header|heading|cell|title))\}\s*\[1\]\s*(?=\{)/gi)) {
      const group = readBraceGroup(body, decl.index! + decl[0].length)
      if (!group || body[group.ce] !== '}' || group.ce - group.cs > 512) continue
      const def = body.slice(group.cs, group.ce)
      if ((def.match(/#1/g) ?? []).length !== 1 || !/\\(?:bfseries|scriptsize|footnotesize|centering)\b/.test(def) ||
          /\\(?:includegraphics|input|def|write|label|ref|csname|url|href|path)\b/.test(def)) continue
      if (/(?:\s|\\(?:bfseries|scriptsize|scshape)|\\textcolor\{[a-zA-Z!0-9]+\}\{)#1\s*\}/.test(def)) macros.add(decl[1])
    }
    for (const field of body.matchAll(/(?:\\([a-zA-Z]+)\{|\{(?:\\(?:centering|scriptsize|footnotesize|small|bfseries|scshape)\s*)+)([A-Za-z][A-Za-z ]{1,22})\}/g)) {
      if (field[1] && !macros.has(field[1])) continue
      const word = field[2].toLowerCase()
      const label = panelLabels.get(word)
      if (!label || (!views && /wrist|^head$| turn$/.test(word))) continue
      const end = offset + field.index! + field[0].length - 1
      const at = end - field[2].length
      if (tex.slice(at, end) !== field[2]) continue
      const prefix = body.slice(0, field.index)
      if (prefix.lastIndexOf('\\begin{tikzpicture}') > prefix.lastIndexOf('\\end{tikzpicture}')) continue
      edits.push({ at, end, label })
    }
  }
  for (const { at, end, label } of edits.reverse()) tex = tex.slice(0, at) + label + tex.slice(end)
  return tex
}

// Only match complete fields in a booktabs header. The same words can be
// benchmark names, prompts or file identifiers in the body of a table.
const headers = new Map([
  ['leaderboard', '排行榜'], ['agent track', '智能体赛道'], ['sr per dimension', '各维度成功率'],
  ['composite', '组合任务'], ['success rate', '成功率'], ['episodes', '回合数'],
  ['simulator', '仿真器'], ['robot', '机器人'], ['per task', '每项任务'], ['type', '类型'],
  ['mean', '均值'], ['in-domain', '域内'], ['unseen benchmarks', '未见基准'], ['sft variant', 'SFT 变体'],
  ['input', '输入'], ['task family', '任务类别'], ['representative tasks', '代表性任务'],
  ['avg.\\ real time (s)', '平均耗时 (s)'], ['loop rate ($\\downarrow$)', '循环率 ($\\downarrow$)'],
  ['motion commands per call', '每次调用的运动指令数'], ['share of calls (\\%)', '调用占比 (\\%)'],
  ['ended by the agent', '智能体终止'],
  ['rank', '排名'], ['model', '模型'], ['average', '平均'], ['task', '任务'], ['accuracy', '准确率'],
  ['dataset', '数据集'], ['parameters', '参数'], ['precision', '精确率'], ['recall', '召回率'],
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

/** Read old cached markup without changing its source range or draft identity. */
export function displayPayloads(row: Segment, source?: string) {
  const { payload, zhPayload } = row
  if (!source || !row.origLatex) return { payload, zhPayload }
  if (row.kind === 'title' && payload.startsWith('=')) {
    const prefix = /^(=[+-]?\d{1,6} )/.exec(payload)?.[1]
    if (prefix && /\\(?:ex)?hyphenpenalty$/.test(source.slice(Math.max(0, row.start - 20), row.start)) &&
        source.slice(row.start, row.end) === row.origLatex && row.origLatex.startsWith(prefix)) {
      return { payload: payload.slice(prefix.length), zhPayload: zhPayload?.startsWith(prefix) ? zhPayload.slice(prefix.length) : zhPayload }
    }
  }
  // The optional trim specification of booktabs rules used to become
  // part of a standalone cell and was displayed as a range of numbers.
  if (row.kind === 'cell' && !zhPayload && row.origLatex.startsWith('(') &&
      source.slice(Math.max(0, row.start - 9), row.start) === '\\cmidrule' && source.slice(row.start, row.end) === row.origLatex) {
    const field = /^\([lr]{1,2}\)\{\d+-\d+\}(?:\s*\\cmidrule(?:\([lr]{1,2}\))?\{\d+-\d+\})*\s*\\(?:textbf|tbf)\{([a-zA-Z -]{1,36})\}\s*$/.exec(row.origLatex)
    if (field) return { payload: field[1], zhPayload: headers.get(field[1].toLowerCase()) }
  }
  return { payload, zhPayload }
}

const benchmarkGroups = new Map([
  ['gen.', '泛化'], ['prec.', '精度'], ['long-hor.', '长时程'], ['memory', '记忆'], ['open', '开放'],
  ['long-horizon', '长时程'], ['generalization', '泛化'], ['precision', '精度'],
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
    // A custom boldface command can hide a whole field from the scanner.
    // Restrict changes to complete header cells. Never touch a number,
    // an unknown command, a label in data rows or a commented-out field.
    for (const item of text.matchAll(/(?:^|&|\n|\\multicolumn\{\d+\}\{[lcr|]+\}\{)[ \t]*\\(?:tbf|textbf)\{([A-Za-z][A-Za-z /(),.$%\\-]{0,72})\}(?=\}?\s*(?:&|\\\\|$))/g)) {
      const key = item[1], value = headers.get(key.toLowerCase())
      const at = start + item.index + item[0].length - key.length - 1
      if (value && source.slice(at, at + key.length) === key) changes.push({ at, end: at + key.length, value })
    }
    const ranking = /\brank\s*&\s*model\b/i.test(text)
    const subsets = ranking && /Gen\.\s*&\s*Prec\.\s*&\s*Long-Hor\.\s*&\s*Memory\s*&\s*Open\b/i.test(text)
    const end = masked.indexOf('\\end{tabular', start)
    let grouped = false
    if (end > start && end - start < 32768 && /^\s*Task\s*&/.test(text)) {
      const table = masked.slice(start, end)
      const groups = [...table.matchAll(/\\multicolumn\{[2-9]\d*\}\{[lcr]\}\{\\textit\{([A-Za-z-]+)\}\}/g)]
      grouped = !table.includes('\\begin{') && groups.some(m => m[1] === 'Generalization') &&
        groups.some(m => m[1] === 'Long-Horizon')
      if (grouped) for (const item of groups) {
        const value = benchmarkGroups.get(item[1].toLowerCase())
        const at = start + item.index + item[0].lastIndexOf(item[1])
        if (value && source.slice(at, at + item[1].length) === item[1]) changes.push({ at, end: at + item[1].length, value })
      }
    }
    // Preserve the span count, column specification, line breaks, units
    // and any unrecognized LaTeX. Never edit across a source comment.
    const edits: typeof changes = []
    for (const item of text.matchAll(/(?:^|&|\\\\)\s*(?:\\(?:multi(?:row|column)\{[^{}]*\}\{[^{}]*\}|makecell)\{)*([A-Za-z][A-Za-z /(),.$%\\-]{0,86}?)(?=\}*\s*(?:&|\\\\(?![A-Za-z(])|$))/g)) {
      const key = item[1]
      const at = start + item.index + item[0].length - key.length
      const value = (subsets && benchmarkGroups.get(key.toLowerCase())) || headers.get(key.toLowerCase())
      if (value && source.slice(at, at + key.length) === key) edits.push({ at, end: at + key.length, value })
    }
    const spans = /\\multicolumn\{\d+\}\{[lcr]\}\{(?:Leaderboard|Agent track|SR per dimension|Success Rate|Ended by the agent)\}/i.test(text)
    if (grouped || spans || (edits.length >= 2 && (ranking || /(?:depth view|processed images|motion commands|reads\\\\force|traced to|cost per|model \(effort\)|\btool\s*&\s*purpose\b)/i.test(text)))) changes.push(...edits)
  }
  for (const { at, end, value } of changes.sort((a,b) => b.at - a.at)) source = source.slice(0, at) + value + source.slice(end)
  return source
}
