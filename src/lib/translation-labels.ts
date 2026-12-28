import type { ProtectedToken, Segment } from './types'

// Complete, freestanding labels only. In particular, do not split an unknown
// hyphenated model name into ordinary words or translate a caption prefix.
const captions = new Map([
  ['Crowd-Sourced', '众包'], ['Short-Horizon', '短时域'], ['Long-Horizon', '长时域'],
])
const stages = new Map([['One', '单'], ['Single', '单'], ['Two', '两'], ['Multi', '多']])
const training = new Map([['Semi-Supervised', '半监督'], ['Unsupervised', '无监督'], ['Supervised', '监督']])

function plainCaption(text: string, tokens: ProtectedToken[]) {
  const wrapped = tokens.length === 2 && /^\\(?:sub)?caption\{$/.test(tokens[0].raw) && tokens[1].raw === '}'
  if (tokens.length && !wrapped) return
  const body = wrapped ? /^⟦0⟧([A-Za-z-]+)⟦1⟧$/.exec(text)?.[1] : text
  if (!body) return
  let label = captions.get(body)
  const stage = /^([A-Za-z]+)-Stage-([A-Za-z-]+)$/.exec(body)
  if (stage && stages.has(stage[1]) && training.has(stage[2])) {
    label = stages.get(stage[1]) + '阶段' + training.get(stage[2])
  }
  return label && (wrapped ? '⟦0⟧' + label + '⟦1⟧' : label)
}

const quantifiers = new Map([['all', '所有'], ['any', '任意'], ['each', '每个']])
const directives = new Map([
  ['Compute', '计算'], ['Form', '构造'], ['Form the matrix', '构造矩阵'],
  ['Form the product', '计算乘积'], ['Fix some', '固定某个'],
])

function mathClause(text: string, count: number) {
  // Keep the original comma, final stop and ties, including the case where
  // punctuation is inside a display and absent from the visible prose.
  const lead = /^For (all|any|each)([ ~])⟦0⟧(?:([,:] )(define )?⟦1⟧)?([.,:;]?)$/.exec(text)
  if (lead && count === (lead[3] ? 2 : 1)) {
    const next = lead[3] ? lead[3] + (lead[4] ? '定义 ' : '') + '⟦1⟧' : ''
    return '对于' + quantifiers.get(lead[1]) + lead[2] + '⟦0⟧' + next + lead[5]
  }
  if (count === 1) {
    const command = /^([A-Za-z ]+)([ ~]⟦0⟧[.,:;]?)$/.exec(text)
    if (command && directives.has(command[1])) return directives.get(command[1]) + command[2]
  } else if (count === 2) {
    if (/^Overwrite ⟦0⟧ by ⟦1⟧[.,;]?$/.test(text)) return text.replace('Overwrite', '将').replace('by', '替换为')
    if (/^Find ⟦0⟧ such that ⟦1⟧[.,;]?$/.test(text)) return text.replace('Find', '求').replace('such that', '使得')
    if (/^Suppose that ⟦0⟧\. Then ⟦1⟧[.,;]?$/.test(text)) return text.replace('Suppose that', '假设').replace('Then', '则')
  }
}

const references = new Map([
  ['Theorem', '定理'], ['Lemma', '引理'], ['Proposition', '命题'], ['Corollary', '推论'],
  ['Definition', '定义'], ['Example', '示例'], ['Equation', '公式'], ['Algorithm', '算法'],
])
const mathLabels = new Map([
  ['Case', '情形'], ['Cluster', '簇'], ['Possible neighbor', '可能的邻居'], ['Possible neighbour', '可能的邻居'],
  ['Forward process and', '前向过程与'], ['Reverse process and', '逆向过程与'],
])
const namedLabels = new Map([
  ['Datasheet for', '数据说明'], ['Dataset Card for', '数据集卡片'], ['Model Card for', '模型卡片'],
  ['Evaluation of', '评估'], ['Safety Evaluation of', '安全性评估'], ['Analysis of', '分析'], ['Self-Evolution of', '自我演化'],
])
const nameToken = (t: ProtectedToken) => t.kind === 'cmd' && !!t.display && /^\\[A-Za-z]+(?:\{\})?$/.test(t.raw)

/** A narrow local fallback for short, structurally unambiguous fields. The
 * caller checks the original envelopes again with restorePayload. */
export function localShortLabel({ kind, payload, tokens }: Pick<Segment, 'kind' | 'payload' | 'tokens'>) {
  if (payload.length > 100 || tokens.length > 3) return
  if (kind === 'para' || kind === 'item') {
    if (tokens.length === 3 && nameToken(tokens[0]) && nameToken(tokens[1]) && tokens[2].kind === 'ref' &&
        /^\\ref\{/.test(tokens[2].raw) && /^Collection of ⟦0⟧ and ⟦1⟧ in Appendix[ ~]⟦2⟧[.,;]?$/.test(payload)) {
      return payload.replace('Collection of ', '').replace('and', '和').replace(' in Appendix', ' 的收集，见附录')
    }
    if (tokens.length && tokens.every(t => t.kind === 'math' && /[A-Za-z0-9]/.test(t.raw))) return mathClause(payload, tokens.length)
    return
  }
  if (kind !== 'heading' && kind !== 'caption' && kind !== 'title') return
  if (kind === 'caption' && payload.includes('-') && !payload.includes(' ')) return plainCaption(payload, tokens)
  if (tokens.length === 2 && tokens.every(t => t.kind === 'math')) {
    if (payload === 'Correlation between ⟦0⟧ and ⟦1⟧') return '⟦0⟧ 与 ⟦1⟧ 之间的相关性'
    if (payload === 'Comparison between ⟦0⟧ and ⟦1⟧') return '⟦0⟧ 与 ⟦1⟧ 之间的比较'
  }
  if (tokens.length !== 1) return
  const token = tokens[0]
  const label = /^(Proof of )?([A-Za-z -]+)([ ~]⟦0⟧)$/.exec(payload)
  if (!label) return
  const [, proof, term, field] = label
  if (token.kind === 'ref' && /^\\(?:eq)?ref\*?\{/.test(token.raw) && references.has(term)) {
    return references.get(term) + field + (proof ? ' 的证明' : '')
  }
  if (proof) return
  const first = '⟦0⟧' + field[0]
  if (token.kind === 'ref' || (token.kind === 'cmd' && /^\\texorpdfstring\{\\(?:[cC]ref|ref)\{[^{}]+\}\}\{[^{}]+\}$/.test(token.raw))) {
    if (term === 'Proof of') return first + '的证明'
    if (term === 'Proofs in') return first + '中的证明'
    if (term === 'Supplement to') return first + '的补充说明'
  }
  if (term === 'Comparison with' && token.kind === 'cite') return '与' + field + ' 的比较'
  if (term === 'Cases involving' && token.kind === 'math') return '涉及' + field + ' 的情形'
  if (token.kind === 'math' && mathLabels.has(term)) return mathLabels.get(term) + field
  if (nameToken(token) && namedLabels.has(term)) return first + namedLabels.get(term)
}
