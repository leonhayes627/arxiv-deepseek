import { codeLabel } from './latex/identifiers'
import { methodName } from './latex/restore'
import type { Segment } from './types'

type Candidate = Pick<Segment, 'kind' | 'payload' | 'tokens' | 'origLatex'>

// Keep this decision free of network, settings and cache dependencies. An
// older paper can list newly eligible source-only sentences without sending
// them for translation or altering a saved translation.
function standardCandidate({ payload, kind, tokens, origLatex }: Candidate): boolean {
  if (origLatex && codeLabel(origLatex)) return false
  const text = payload.replace(/⟦\d+⟧/g, ' ').replace(/\s+/g, ' ').trim()
  if (!text) return false
  if ((kind === 'title' || kind === 'heading' || kind === 'keywords') && methodName(text) &&
      tokens.every(t => t.kind === 'cmd' && /^(?:\\(?:emph|textit|textbf|textsf|textsc)\{|\})$/.test(t.raw))) return false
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
  if ((kind === 'cell' || kind === 'item') && !origLatex?.includes('\\texttt{') &&
      /^(?:make|put|take|pour|fold|move|draw|write|remove|pick|place|carry|close|open|lift|insert|rotate|sort|stack|arrange|push|pull|press|turn|find|measure|add|build|collect|select|compare|compute|estimate|calculate|predict|generate|train|evaluate) (?:a |an |the )?[a-z]+(?:[ -][a-z]+){0,2}[.!]?$/i.test(text) &&
      lower.length > 0 && !/[A-Z]/.test(text.slice(1))) return true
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

export function needsTranslation(row: Candidate): boolean {
  return standardCandidate(row) || hasShortSyntax(row)
}
