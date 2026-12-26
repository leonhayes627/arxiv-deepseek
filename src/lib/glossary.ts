// The term list is local. Only entries found in the original segment
// belong in a model request, never the complete user's dictionary.
const common: [string, string][] = [
  ['coding agent', '编程智能体'], ['visuomotor policy', '视觉运动策略'],
  ['motion control', '运动控制'], ['motion primitive', '运动原语'], ['gripper', '夹爪'],
  ['point cloud', '点云'], ['robot policy', '机器人策略'], ['joint trajectory', '关节轨迹'],
  ['reinforcement learning', '强化学习'], ['policy gradient', '策略梯度'],
  ['ablation study', '消融实验'], ['ground truth', '真实标注'], ['loss function', '损失函数'],
  ['large language model', '大语言模型'], ['vision-language model', '视觉语言模型'],
  ['training-free', '免训练'], ['fine-tuning', '微调'], ['pre-training', '预训练'],
  ['instruction tuning', '指令微调'], ['vision encoder', '视觉编码器'],
  ['in-context learning', '上下文学习'], ['few-shot learning', '少样本学习'],
  ['zero-shot', '零样本'], ['self-attention', '自注意力'], ['cross-attention', '交叉注意力'],
  ['residual learning', '残差学习'], ['test-time scaling', '测试时扩展'],
  ['vision-language-action model', '视觉语言动作模型'], ['graph neural network', '图神经网络'],
  ['end effector', '末端执行器'], ['imitation learning', '模仿学习'],
  ['inverse kinematics', '逆运动学'], ['degrees of freedom', '自由度'],
  ['chain of thought', '思维链'], ['learning rate', '学习率'],
  ['confidence interval', '置信区间'], ['credible interval', '可信区间'],
  ['posterior distribution', '后验分布'], ['prior distribution', '先验分布'],
  ['maximum likelihood', '最大似然'], ['standard deviation', '标准差'],
  ['standard error', '标准误'], ['mean squared error', '均方误差'],
  ['root mean squared error', '均方根误差'], ['partial differential equation', '偏微分方程'],
  ['boundary condition', '边界条件'], ['initial condition', '初始条件'],
  ['gravitational wave', '引力波'], ['cosmic microwave background', '宇宙微波背景'],
  ['power spectrum', '功率谱'], ['luminosity distance', '光度距离'],
]

function canonical(text: string) {
  // Keep a hyphen before digits as a model suffix (VLA-2 ≠ VLA).
  return text.normalize('NFKC').replace(/[‐‑‒–—]/g, '-').replace(/-(?!\d)/g, ' ').replace(/\s+/g, ' ').trim()
}

export function normalizeGlossary(value: unknown): string {
  if (typeof value !== 'string') throw new Error('术语表必须是纯文本。')
  if (value.length > 4000) throw new Error('术语表过长，请精简到 4000 字符以内。')
  const entries = new Map<string, [string, string]>()
  for (const [i, line] of value.split(/\r\n?|\n/).entries()) {
    if (!line.trim()) continue
    const where = '术语表第 ' + (i + 1) + ' 行'
    if (/(?:^|[^a-z0-9])sk[-_][\w-]{6,}/i.test(line.normalize('NFKC'))) {
      throw new Error(where + '疑似包含密钥，请移除。')
    }
    const pair = line.split(/[=＝]/).map(v => v.trim().replace(/[ \t]+/g, ' '))
    const [source, target] = pair
    if (pair.length !== 2 || !/[A-Za-z]/.test(source) || !/[\p{L}]/u.test(target) ||
        pair.some(v => v.length > 80 || !/^[\p{L}\p{M}\p{N} .,+/()（）·、，’'&#_‐‑‒–—-]+$/u.test(v))) {
      throw new Error(where + '格式有误。每行填写“英文术语 = 中文译名”，每项不超过 80 字符。')
    }
    const key = canonical(source).toLowerCase()
    const old = entries.get(key)
    if (old && old[1] !== target) throw new Error(where + '与前面的译名冲突，请为同一术语保留一个译名。')
    if (!old) entries.set(key, [source, target])
  }
  if (entries.size > 60) throw new Error('最多可设置 60 条自定义术语。')
  const result = [...entries.values()].map(e => e.join(' = ')).join('\n')
  if (result.length > 4000 || Buffer.byteLength(result) > 4096) throw new Error('术语表过长，请精简到 4 KB 以内。')
  return result
}

function matcher([source, target]: string[], custom: boolean) {
  const key = canonical(source)
  const literal = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // English acronyms are case-sensitive so US does not match "us".
  const flags = custom && /^[A-Z0-9]{2,8}$/.test(key) ? 'gu' : 'giu'
  // A user's "point cloud" must also outrank the built-in translation
  // for "point clouds", while acronyms, identifiers and C++ stay literal.
  const form = !/[a-z]{3}$/.test(key) || /s$/.test(key) ? literal
    : /[^aeiou]y$/.test(key) ? literal.slice(0, -1) + '(?:y|ies)'
    : /(?:ch|sh|x|z)$/.test(key) ? literal + '(?:es)?' : literal + 's?'
  const pattern = new RegExp('(?<![\\p{L}\\p{N}_])' + form + '(?![\\p{L}\\p{N}_]|-\\d)', flags)
  return { key: key.toLowerCase(), pattern, text: source + ' = ' + target }
}

const builtins = common.map(entry => matcher(entry, false)).sort((a, b) => b.key.length - a.key.length)

export function termMatcher(glossary?: string) {
  const own = glossary ? normalizeGlossary(glossary).split('\n').filter(Boolean)
    .map(line => matcher(line.split(' = '), true)).sort((a, b) => b.key.length - a.key.length) : []
  const entries = [...own, ...builtins]
  return (payload: string) => {
    const source = canonical(payload)
    // Suppress only fully covered occurrences. A separate mention of MSE
    // still needs its entry, as does a longer term around a custom keyword.
    const used = new Uint8Array(source.length)
    const matches: string[] = []
    for (const entry of entries) {
      let found = false
      for (const hit of source.matchAll(entry.pattern)) {
        const start = hit.index, end = start + hit[0].length
        if (!used.subarray(start, end).includes(0)) continue
        used.fill(1, start, end)
        found = true
      }
      if (found) matches.push(entry.text)
    }
    return matches.join('；')
  }
}
