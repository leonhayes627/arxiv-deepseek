import { codeLabel, modelSettingLabel } from './latex/identifiers'
import { methodName } from './latex/restore'
import { addressOnly } from './translation-contacts'
import type { Segment } from './types'

type Candidate = Pick<Segment, 'kind' | 'payload' | 'tokens' | 'origLatex'>

function taskAction(kind: Segment['kind'], text: string, origLatex?: string) {
  return (kind === 'cell' || kind === 'item') && !origLatex?.includes('\\texttt{') &&
    /^(?:make|put|take|pour|fold|move|draw|write|remove|pick|place|carry|close|open|lift|insert|rotate|sort|stack|arrange|push|pull|press|turn|find|measure|add|build|collect|select|compare|compute|estimate|calculate|predict|generate|train|evaluate) (?:a |an |the )?[a-z]+(?:[ -][a-z]+){0,2}[.!]?$/i.test(text) &&
    text.split(' ').some(w => /^[a-z]/.test(w) && w.length >= 2) && !/[A-Z]/.test(text.slice(1))
}

// Old versions could mark short actions done without ever translating
// them. Only surface literal prose, never a formatted code name or command.
export function plainTaskAction({ kind, payload, tokens, origLatex }: Candidate) {
  return !tokens.length && origLatex?.trim() === payload && taskAction(kind, payload, origLatex)
}

// Many concise research-table phrases use title case, with no lower-case
// words at all. Require both a technical modifier and a descriptive noun.
// Keep names, paper citations, opaque TeX and benchmark IDs out of the rule.
const technicalModifier = /^(?:absolute|average|relative|mean|median|peak|maximum|minimum|standard|total|annual|monthly|long-term|short-term|observed|expected|estimated|measured|statistical|economic|macroeconomic|gross|net|cash-flow|market|profit|information|macro|event|energy|surface|data|sample|signal|training|test|validation|model|prediction|classification|image|goal-image|block|desk|toy|clutter|towel|chemistry|cross-cutting|extracted)$/i
const descriptiveNoun = /^(?:analysis|comparison|performance|evaluation|results?|accuracy|error|variance|deviation|uncertainty|rate|latency|speed|throughput|memory|consumption|efficiency|size|temperature|pressure|density|classification|exposure|level|demand|growth|trajectory|quality|mapping|effects?|quantities|reversal|experiment|arrangement|sorting|search|stacking|folding|tidying)$/i
function descriptiveCell(text: string) {
  if (text.length > 80 || !/^[A-Za-z][a-z]+(?:-[A-Za-z][a-z]+)*(?: [A-Za-z][a-z]+(?:-[A-Za-z][a-z]+)*){1,5}$/.test(text)) return false
  const parts = text.split(' ')
  return technicalModifier.test(parts[0]) && descriptiveNoun.test(parts.at(-1)!)
}

// Keep this decision free of network, settings and cache dependencies. An
// older paper can list newly eligible source-only sentences without sending
// them for translation or altering a saved translation.
function standardCandidate({ payload, kind, tokens, origLatex }: Candidate): boolean {
  if (origLatex && (codeLabel(origLatex, kind === 'cell') || (kind === 'cell' && modelSettingLabel(origLatex)))) return false
  const text = payload.replace(/⟦\d+⟧/g, ' ').replace(/\s+/g, ' ').trim()
  if (!text) return false
  if ((kind === 'title' || kind === 'heading' || kind === 'keywords') && methodName(text) &&
      tokens.every(t => t.kind === 'cmd' && /^(?:\\(?:emph|textit|textbf|textsf|textsc)\{|\})$/.test(t.raw))) return false
  // Subfigures often have just a method name. A formula, command or
  // piece of prose next to it still needs the normal caption checks.
  if (kind === 'caption' && /^[A-Za-z][A-Za-z0-9]{2,}$/.test(text) && methodName(text) &&
      ((!tokens.length && payload === text) || (tokens.length === 2 && /^\\(?:sub)?caption\{$/.test(tokens[0].raw) &&
        tokens[1].raw === '}' && payload === '⟦0⟧' + text + '⟦1⟧'))) return false
  if (kind === 'keywords') return /[A-Za-z]{2,}/.test(text) && /[a-z]/.test(text)
  if (kind === 'heading' && /^(?:[A-Z][A-Za-z]*\d+[.-][A-Z][\w.-]*|[A-Z]{2,}(?:-[A-Z0-9]{2,})+)\.?$/.test(text) &&
      !/^(?:STEP|STAGE|CHAPTER|PART|SECTION|APPENDIX|TABLE|FIGURE)-\d+\.?$/.test(text)) return false
  if (kind === 'cell' && tokens.filter(t => t.kind === 'cite').length >= 2 &&
      /^(?:[\w.+-]+(?: [\w.+-]+){0,2}~?\s*⟦\d+⟧\s*,\s*)+⟦\d+⟧,?$/.test(payload) &&
      /^\\textcolor\{[^{}]+\}\{[A-Z][\w .-]{1,75}\}$/.test(tokens.at(-1)!.raw)) return false
  if (kind === 'caption' && /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+$/.test(text) && /[A-Z].*[A-Z]/.test(text)) return false
  // Benchmark and dataset lists should retain their published names and citations.
  // A formatting span can also produce two markers. Short titles like
  // "Scaling with \emph{ModelName}" still contain translatable prose.
  // Consume whitespace once if the comma is absent. Two adjacent stars
  // here would retry every split of every space when prose ends the list.
  if (!tokens.some(t => t.raw.endsWith('{')) && /[A-Z]/.test(text) &&
      /^(?:[\w.+-]+(?: [\w.+-]+){0,2}~?\s*⟦\d+⟧\s*(?:,\s*)?)+$/.test(payload)) {
    // A label such as "Results for $x$" is prose, unlike a list of
    // product names with citations or a sequence of math identifiers.
    const label = kind === 'title' || kind === 'heading' || kind === 'caption'
    return label && [...payload.matchAll(/\b(?:for|of|with|without|on|from|using|under|over|versus|vs|see)~?\s*⟦(\d+)⟧/gi)]
      .some(m => tokens[Number(m[1])]?.kind === 'math')
  }
  const words = text.split(' ').filter(Boolean)

  if (kind === 'title' || kind === 'heading' || kind === 'abstract' || kind === 'caption' || kind === 'footnote') {
    return words.length >= 1 && /[A-Za-z]/.test(text)
  }

  const lower = words.filter((w) => /^[a-z]/.test(w) && w.length >= 2)
  if (lower.length >= 2) return true
  // Imperatives in benchmark tables are often only a verb and an object.
  // Keep identifiers and capitalized model names out of this rule.
  if (taskAction(kind, text, origLatex)) return true
  if (kind === 'cell' && !tokens.length && descriptiveCell(text)) return true
  if (words.length >= 5 && /[.,;:]/.test(text)) return true
  return false
}

const referenceLabel = /^(?:(?:fig(?:ure)?s?|tables?|tabs?|algorithms?|alg|equations?|eqs?|sections?|secs?|theorems?|thm|lemmas?|propositions?|corollaries|corollary|appendix|appendices|examples?|definitions?)\.?\s+)?⟦\d+⟧/i

// PDF reading pages often contain standalone captions and one-line proofs.
// A bare label or a list of versioned identifiers is not explanatory text.
export function briefExplanation(text: string) {
  if (/^Proof[.:]\s+[A-Za-z][a-z]{3,}(?:\s+[A-Za-z][a-z'-]*){0,5}[.!]$/.test(text)) return true
  const label = /^(?:fig(?:ure)?\.?|table)\s+(?:[A-Z]?\d+(?:\.\d+)*|[IVXL]+)\s*[.:\u2013\u2014-]\s*/i.exec(text)
  if (!label) return false
  const body = text.slice(label[0].length)
  const words = body.match(/(?<![\w./+-])[A-Za-z][a-z]{2,}(?:-[A-Za-z][a-z]{2,})*(?![\w/+-])/g) ?? []
  return words.filter(word => !/^(?:and|for|the|with|from|versus)$/i.test(word)).length >= 2 ||
    /^[A-Za-z][a-z]{2,}ing (?:up|in|on|to|by|of|at)\s+\S/i.test(body)
}

// Count visible English words, not the opaque fields placed by the TeX
// scanner. "We failed." and "Let $x=1$." carry meaning even though each
// has fewer than two lower-case words. A standalone name is insufficient.
function hasShortSyntax({ kind, payload, tokens, origLatex }: Candidate) {
  if ((kind !== 'para' && kind !== 'item') || payload.length > 180 || !/[a-z]{2}/.test(payload) ||
      (origLatex && codeLabel(origLatex))) return false
  const text = payload.replace(/⟦(\d+)⟧/g, (mark, id) => {
    const t = tokens[Number(id)]
    return t?.kind === 'cmd' && (t.raw === '}' || t.raw.endsWith('{')) ? '' : ' ' + mark + ' '
  }).replace(/[\s~]+/g, ' ').trim()
  const closed = /[.!?:;]$/.test(text)
  if (briefExplanation(text)) return true
  const math = tokens.some(t => t.kind === 'math')
  const ref = tokens.some(t => t.kind === 'ref' || t.kind === 'cite')
  if ((closed || math || ref) && /^(?:We|It|They|This|These|Those) [a-z][a-z'-]+\b/.test(text)) return true
  if (closed && /^(?:No|Not|Without|By) [a-z][a-z-]+[.!?]$/.test(text)) return true
  if (math && /^(?:let|given|assume|suppose|then|thus|hence|therefore|similarly|consequently|finally|now|choose|set|denote|define|consider|for|when|if|since|where|using|clearly|otherwise|conversely)[,:]? ⟦\d+⟧/i.test(text)) return true
  if (math && closed && /^(?:results?|proof|example|case) (?:for|of|with) ⟦\d+⟧/i.test(text)) return true
  if (ref) {
    const lead = /^(?:see|according to|proof of|by|from|as in|using|in|cf\.) /i.exec(text)
    if (lead && referenceLabel.test(text.slice(lead[0].length))) return true
    const label = referenceLabel.exec(text)
    if (label && /^ (?:shows?|gives?|lists?|illustrates?|compares?|reports?|summarizes?|presents?|implies?|holds?)\b/i.test(text.slice(label[0].length))) return true
  }
  return false
}

/** Only the short sentences that older scanners could mark done in English. */
export function shortProse(row: Candidate): boolean {
  return hasShortSyntax(row) && !standardCandidate(row)
}

// Only adjacent, non-printing anchors at the very end have a unique
// insertion point. A label interleaved with a formula or prose does not.
export function headingAnchors({ kind, payload, tokens }: Candidate) {
  if ((kind !== 'heading' && kind !== 'title') || !tokens.length || tokens.length > 3 ||
      !tokens.every(t => t.kind === 'cmd' && /^\\label\s*\{[^{}]+\}$/.test(t.raw))) return
  const suffix = tokens.map((_, i) => '⟦' + i + '⟧').join('')
  const body = payload.slice(0, -suffix.length)
  if (payload.endsWith(suffix) && !/[⟦⟧]/.test(body) && /[A-Za-z]/.test(body)) return suffix
}

// A terse heading can look exactly like the benchmark list above once
// symbols, references and named macros are opaque. Require a grammatical
// relation as well as a real operand. A citation alone is insufficient.
export function symbolicHeading(row: Candidate): boolean {
  const { kind, payload, tokens } = row
  if ((kind !== 'heading' && kind !== 'caption' && kind !== 'title') ||
      !tokens.length || tokens.length > 3 || payload.length > 120 ||
      !payload.endsWith('⟧') || /[,;:/]/.test(payload)) return false
  // A trailing \label anchors a section in the document; it is not a
  // citation qualifying a product name. Apply the plain-heading rules
  // to its visible words while retaining the original label tokens.
  if (headingAnchors(row)) {
    const body = payload.slice(0, payload.indexOf('⟦')).trim()
    return /[a-z]{2}/.test(body) && !methodName(body) && !standardCandidate(row) &&
      standardCandidate({ kind, tokens: [], payload: body, origLatex: body })
  }
  if (tokens[0].kind === 'cite' || !tokens.every(t => {
    if (t.kind === 'math' || t.kind === 'ref' || t.kind === 'cite') return true
    return t.kind === 'cmd' && (/^\\[A-Za-z]+(?:\{\d*\})?$/.test(t.raw) ||
      /^\\ce\{[A-Za-z0-9+-]+\}$/.test(t.raw) ||
      /^\\texorpdfstring\{\\(?:[cC]ref|ref)\{[^{}]+\}\}\{[^{}]+\}$/.test(t.raw))
  })) return false
  const phrase = payload.replace(/~/g, ' ')
  const relation = /^([A-Za-z]+(?:[ -][A-Za-z]+)?) (?:of|on|for|with|in|to|between|and|involving) (?:[a-z]+ |[A-Z]{2,})?⟦0⟧/.exec(phrase)
  const explanatory = (relation &&
    /^(?:[A-Z][a-z]+[ -])?(?:[A-Za-z][a-z]+(?:tion|sion|ity|ness|ment|ysis|ing)|[Cc]onstraints?|[Pp]rocess|[Cc]ases?|[Pp]roofs?|[Mm]odels?|[Rr]esults?|[Cc]ard|[Ss]upplement|[Dd]atasheet)$/.test(relation[1])) ||
    /^(?:Compare|Treat|Contrast|Evaluate) ⟦0⟧ (?:as|with|against|and) (?:[a-z]+ ){0,2}⟦1⟧$/.test(phrase) ||
    /^[A-Z][a-z]+ly [A-Za-z][a-z]+ing ⟦0⟧$/.test(phrase) ||
    /^The [a-z]{3,} [A-Za-z][a-z]+s ⟦0⟧ and ⟦1⟧$/.test(phrase)
  return explanatory && !standardCandidate(row)
}

export function needsTranslation(row: Candidate): boolean {
  if (addressOnly(row)) return false
  return standardCandidate(row) || hasShortSyntax(row) || symbolicHeading(row)
}
