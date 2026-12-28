import type { Segment } from '../types'
import { plainTaskAction } from '../translation-selection'
import { preserveIdentifiers, restorePayload } from './restore'
import { documentStart } from './lex'
import { isExplanatoryCell } from './table-content'

type Profile = 'normal' | 'long'
const sample = '本段为中文排版测试样本，用于检查文档的换行方式与图表宽度。下面讨论不同条件下的实验设计、计算方法及参数设置。各组数据的比较应结合正文、插图与相关公式，注意分栏的边界以及跨页编号。具体步骤与观测结果列在下表中，图中各条曲线分别对应不同情况。我们进一步比较测量值与理论计算的差异，并对相关影响因素进行说明。'
const punctuation: Record<string, string> = { ',': '，', '.': '。', '?': '？', '!': '！', ':': '：', ';': '；' }
const headings: Record<string, string> = {
  introduction: '引言', abstract: '摘要', related: '相关研究', 'related work': '相关工作',
  experiments: '实验', conclusions: '结论', conclusion: '结论', acknowledgements: '致谢',
  acknowledgments: '致谢', results: '结果', discussion: '讨论', method: '方法',
  appendix: '附录', references: '参考文献', background: '背景', overview: '概述', methods: '方法',
}

// Direct cells have already been separated from the table layout. In a
// questionnaire, prose can end in '?' or list actions separated by '/'.
// This only changes placeholder lengths, never paid translation selection.
function sampleCell(text: string) {
  if (isExplanatoryCell(text)) return true
  const question = text.trim()
  if (!question.endsWith('?') || question.length > 6144) return false
  if (/^(?:Any|What|Which|How) [a-z]{2,} [a-z]{2,}\?$/.test(question)) return true
  const prose = question.replace(/\?/g, '.')
    .replace(/\b[A-Za-z]{3,}(?:\/[A-Za-z]{3,}){2,4}\b/g, group => group.replaceAll('/', ' '))
  return isExplanatoryCell(prose)
}

// Keep the actual numbers, common acronyms, short table entries, and
// protected TeX tokens. Length factors are workload settings, not a
// prediction of any particular model's output.
function placeholder(s: Segment, profile: Profile) {
  // A second scan treats an untranslated action as a missed sentence.
  // Exercise its real cell width and any highlighted prose in the sample too.
  if (s.kind === 'cell' && !plainTaskAction(s) && !s.tokens.some(t => t.raw === '\\hl{') &&
      !sampleCell(s.origLatex ?? s.payload)) return s.zhPayload ?? s.payload
  const continuation = s.kind === 'cell' && /^\s*(?:\.{3}|…)\s/.test(s.payload)
  const title = s.payload.trim().toLowerCase()
  if (Object.hasOwn(headings, title)) return headings[title]
  const factor = (s.kind === 'caption' ? .35 : s.kind === 'heading' ? .28 : .32) * (profile === 'long' ? 1.31 : 1)
  let pos = (s.id * 47 + 31) % sample.length
  const parts = /⟦\d+⟧|\b(?:[A-Z][A-Za-z]*\d+[A-Za-z0-9.-]*|[A-Z]{2,}(?:-[A-Za-z0-9]+)*|[0-9]+(?:\.[0-9]+)*)\b|[a-zA-Z][a-zA-Z'-]*(?:[ \t]+[A-Za-z][a-zA-Z'-]*)*|[,.?!:;]/g
  const source = continuation ? s.payload.replace(/^(\s*)\.{3}/, '$1…') : s.payload
  // Split versioned names before matching phrases. Otherwise the phrase
  // in "performance of Qwen2.5-VL" swallows "Qwen" and localizes the dot.
  const chunks = source.split(/(\b[A-Za-z][A-Za-z-]*\d+(?:\.\d+)+(?:-[A-Za-z0-9]+)*\b)/g)
  return chunks.map((chunk, i) => i % 2 ? chunk : chunk.replace(parts, word => {
    if (continuation && /^(?:[kMGTP]?Hz|amu|kpc|pc|au|keV|eV|cm|mm|km|kg|mg)$/.test(word)) return word
    if (!/^[a-zA-Z]/.test(word)) return punctuation[word] ?? word
    if (/^(?:[a-zA-Z]|[A-Z]{2,})$/.test(word) || /\d/.test(word)) return word
    const length = Math.max(1, Math.round(word.length * factor))
    const str = sample.repeat(Math.ceil((pos + length) / sample.length)).slice(pos, pos + length)
    pos = (pos + length) % sample.length
    return str.replace(/^[，。、“”]/, '测').replace(/[，。、“”]$/, '试')
  })).join('').replace(/([\u4e00-\u9fa5]) +(?=[\u4e00-\u9fa5，。：；])/g, '$1')
}

export function fillLayoutSample(rows: Segment[], profile: Profile) {
  for (const s of rows) {
    if (s.status === 'done' || s.zhPayload) continue
    const simulated = placeholder(s, profile)
    const text = preserveIdentifiers(s.payload, simulated, s.tokens, { methodNames: s.kind === 'title' })
    if (text === s.payload) {
      Object.assign(s, { status: 'done', zhText: s.enText, zhLatex: s.origLatex })
      continue
    }
    const restored = restorePayload(text, s.tokens, s.origLatex)
    if (!restored.ok) throw new Error(s.file + ' 第 ' + s.line + ' 行的测试占位符无法还原')
    Object.assign(s, { status: 'done', zhPayload: text, zhLatex: restored.latex })
  }
}

// An out-of-flow label travels with each page, even after downloading it.
export function markLayoutSample(tex: string) {
  const at = documentStart(tex)
  if (at < 0) throw new Error('未找到正文起点，无法标记排版样张。')
  // A listing may be mid-token when TeX ships a page. Typesetting CJK
  // inside that hook can flush pending code into the margin. Prepare
  // the stamp once in normal document mode and only copy its box. Use
  // the body family without loading an extra CJK font. Anchor it to the
  // lower margin, clear of running heads on cropped camera-ready pages.
  const mark = '\\newsavebox{\\ArxivZhLayoutStamp}\n' +
    '\\AddToHook{begindocument/end}{\\sbox{\\ArxivZhLayoutStamp}{\\normalfont\\rmfamily\\fontsize{6}{7}\\selectfont 排版样张 / LAYOUT SAMPLE}}\n' +
    // Older REVTeX leaves both paper dimensions at zero and relies on
    // the driver default. In that case use the known top edge. Both
    // anchors must also cancel the physical offsets used by AASTeX.
    '\\AddToHook{shipout/foreground}{\\ifdim\\paperheight>100pt\\relax' +
    '\\put(\\dimexpr14pt-\\hoffset\\relax,\\dimexpr14pt-\\paperheight+\\voffset\\relax){\\usebox{\\ArxivZhLayoutStamp}}' +
    '\\else\\put(\\dimexpr14pt-\\hoffset\\relax,\\dimexpr-18pt+\\voffset\\relax){\\usebox{\\ArxivZhLayoutStamp}}\\fi}\n'
  return tex.slice(0, at) + mark + tex.slice(at)
}
