import { readBraceGroup, visibleSource } from './lex'
import { tiedPanelEdits } from './panel-row'
import { activeSource, declarationReader } from './inputs'

type Edit = { start: number; end: number; text: string }

/** Two adjacent half-width pictures can end up on different rows just
 * because their source code spans two lines. The sum must fill exactly
 * the local measure. A textwidth in a single column can be much wider. */
function alignImageRow(row: string, start: number, source: string, edits: Edit[], narrow: boolean) {
  const graphic = /\\includegraphics\*?\s*\[\s*width\s*=\s*(0?\.\d{1,7})\s*\\(linewidth|textwidth)\s*\]\s*\{[^{}#\n]{1,512}\}/y
  let at = 0, total = 0
  let basis = ''
  const widths: number[] = []
  const gaps: number[] = []
  for (let i = 0; i < 8; i++) {
    graphic.lastIndex = at
    const match = graphic.exec(row)
    if (!match || (basis && basis !== match[2])) return
    basis = match[2]
    widths.push(start + at + match[0].indexOf('\\' + basis))
    total += Number(match[1])
    if (total > 1.000001) return
    at = graphic.lastIndex
    if (/^\s*\\(?:caption\b|end\s*\{(?:center|figure\*?)\})/.test(row.slice(at))) {
      // In a two-column document, two .48\textwidth images separated
      // only by whitespace can be a deliberate top-and-bottom comparison.
      // Rebase plain images only when the author tied the row together.
      if (narrow && basis === 'textwidth' && !gaps.length && total >= .85 && widths.length > 1) {
        for (const pos of widths) edits.push({ start: pos, end: pos + basis.length + 1, text: '\\linewidth' })
      }
      if (total >= .995 && basis === 'linewidth') {
        for (const pos of gaps) edits.push({ start: start + pos, end: start + pos, text: '\\ignorespaces' })
      }
      return
    }
    const gap = /^(?:[ \t]|\\hfill\b)*(?:\r?\n(?:[ \t]|\\hfill\b)*)?/.exec(row.slice(at))![0]
    const raw = source.slice(start + at, start + at + gap.length)
    if (gap && gap === raw && !gap.includes('\\')) gaps.push(at)
    at += gap.length
  }
}

/** A negative skip may center an image with white margins in its original
 * template. Keep it when the rendered image fits. Only inspect an isolated
 * centered row, never a panel grid or a table deliberately overlaid on it. */
function fitCenteredGraphics(masked: string, source: string, edits: Edit[]) {
  if (!masked.includes('\\includegraphics')) return
  const centered = /^[ \t]*\\begin\s*\{(figure\*?)\}\s*(?:\[[!htbpH ]{1,16}\]\s*)?(?:\\begin\s*\{center\}|\\centering\b)\s*/gm
  const shift = /^\\hspace\*?\s*\{\s*(-\s*(?:\d{1,4}(?:\.\d{0,6})?|\.\d{1,6})\s*(?:bp|pt|mm|cm|in|em|ex|\\(?:line|column|text)width))\s*\}/
  for (const m of masked.matchAll(centered)) {
    const start = m.index + m[0].length
    if (m[1] === 'figure') {
      const parts = tiedPanelEdits(source.slice(start, start + 16384))
      if (parts) {
        for (const part of parts) edits.push({ start: start + part.start, end: start + part.end, text: part.text })
        continue
      }
    }
    const row = masked.slice(start, start + 2048)
    if (row.startsWith('\\includegraphics')) alignImageRow(row, start, source, edits, m[1] === 'figure')
    if (!row.includes('\\hspace')) continue
    const left = shift.exec(row)
    const image = /^\s*(\\includegraphics\*?\s*(?:\[[^\]#]{0,1024}\]\s*)?\{[^{}#]{1,512}\})/.exec(row.slice(left?.[0].length ?? 0))
    if (!image) continue
    const before = (left?.[0].length ?? 0) + image[0].length
    const rest = row.slice(before).trimStart()
    const right = shift.exec(rest)
    if (!left && !right) continue
    if (!/^\s*\\(?:caption\b|end\s*\{(?:center|figure\*?)\})/.test(rest.slice(right?.[0].length ?? 0))) continue
    const end = start + (right ? row.length - rest.length + right[0].length : before)
    const original = source.slice(start, end)
    if (original !== masked.slice(start, end)) continue
    const lines = (original.match(/\n/g)?.length ?? 0) - (image[1].match(/\n/g)?.length ?? 0)
    const text = '\\ArxivZhShifted{' + (left?.[1] ?? '0pt') + '}{' + (right?.[1] ?? '0pt') + '}{' +
      '%\n'.repeat(lines) + image[1] + '}'
    edits.push({ start, end, text })
  }
}

/** A newline between two half-width panels is an extra interword space.
 * Ignore implicit spaces only on a full row of siblings. A paragraph,
 * explicit gap, manual break or unequal reference dimensions ends the row. */
function closePanelGaps(text: string, source: string, edits: Edit[]) {
  type Panel = { start: number; end: number; ratio: number; basis: string; name: string; widthAt: number; ratioAt: number; ratioSize: number }
  const stack: Panel[] = []
  const rows: Panel[][] = []
  const floats: string[] = []
  const tokens = /\\(begin|end)\s*\{(minipage|subfigure|subtable|figure\*?|table\*?)\}/g
  for (const m of text.matchAll(tokens)) {
    if (/^(?:figure|table)/.test(m[2])) {
      if (m[1] === 'begin') floats.push(m[2])
      else floats.pop()
      rows[stack.length] = []
      continue
    }
    if (m[1] === 'begin') {
      const width = /^(?:\s*\[[^\]]{0,80}\]){0,3}\s*\{\s*(0?\.\d+)\s*\\(textwidth|linewidth|columnwidth)\s*\}/.exec(
        text.slice(m.index + m[0].length, m.index + m[0].length + 320))
      const widthAt = width?.[2] === 'textwidth' ? m.index + m[0].length + width[0].lastIndexOf('\\textwidth') : -1
      const ratioAt = width ? m.index + m[0].length + width[0].lastIndexOf(width[1]) : -1
      stack.push({ start: m.index, end: 0, ratio: Number(width?.[1]), basis: width?.[2] ?? '', name: m[2],
        widthAt, ratioAt, ratioSize: width?.[1].length ?? 0 })
      rows[stack.length] = []
      continue
    }
    const panel = stack.pop()
    if (!panel || panel.name !== m[2] || !panel.ratio) continue
    panel.end = m.index + m[0].length
    let row = rows[stack.length] ?? []
    const last = row.at(-1)
    const local = panel.basis === 'textwidth' && !stack.length && floats.length === 1 && !floats[0].endsWith('*')
    // A comment after \end{subfigure} explicitly suppresses the break
    // between the panels. Fit two slightly oversized equal halves only
    // when the author joined them. Respect gaps and manual line breaks.
    if (last && row.length === 1 && !stack.length && floats.length === 1 &&
        /^sub(?:figure|table)$/.test(panel.name) && last.name === panel.name &&
        last.basis === panel.basis && last.ratio === panel.ratio && panel.ratio > .5 && panel.ratio <= .52 &&
        /^(?:%[^\n]*\n[ \t]*)*$/.test(source.slice(last.end, panel.start))) {
      for (const part of [last, panel]) {
        edits.push({ start: part.ratioAt, end: part.ratioAt + part.ratioSize, text: '.5' })
        if (local) edits.push({ start: part.widthAt, end: part.widthAt + '\\textwidth'.length, text: '\\linewidth' })
      }
      rows[stack.length] = []
      continue
    }
    // A line of explicit ties between two full-row minipages adds
    // non-shrinkable glue. Remove only the ties, never a real comment
    // or a forced break, and keep the source line count unchanged.
    if (last && row.length === 1 && floats.length === 1 && !stack.length &&
        panel.name === 'minipage' && last.name === panel.name && last.basis === panel.basis &&
        panel.basis !== 'textwidth' && Math.abs(last.ratio + panel.ratio - 1) < 1e-6) {
      const gap = source.slice(last.end, panel.start)
      if (/^[ \t]*(?:%?\r?\n[ \t]*)?~{1,16}[ \t]*$/.test(gap)) {
        edits.push({ start: last.end, end: panel.start, text: '\\ignorespaces' + gap.replace(/~/g, '') })
        rows[stack.length] = []
        continue
      }
    }
    const plain = /^[ \t]*(?:\r?\n[ \t]*)?$/
    const join = /^(?:[ \t]|\\hfill\b)*(?:\r?\n(?:[ \t]|\\hfill\b)*)?$/
    if (last && (last.name !== panel.name || last.basis !== panel.basis || panel.start - last.end > 200 ||
      !(local ? join.test(text.slice(last.end, panel.start)) : plain.test(source.slice(last.end, panel.start))))) row = []
    row.push(panel)
    rows[stack.length] = row
    const total = row.reduce((sum, p) => sum + p.ratio, 0)
    // A single-column float in a two-column class still inherits the full
    // textwidth. Two nominal half-page panels would occupy *two* columns.
    // Preserve each fraction and only rebase a row of neighboring panels.
    if (local && row.length >= 2 && total >= .85 && total <= 1.000001 &&
        (total >= .995 || row.slice(1).every((p, i) =>
          p.start === row[i].end || /\\hfill\b|%/.test(source.slice(row[i].end, p.start))))) {
      for (const sibling of row) {
        if (sibling.widthAt < 0) continue
        edits.push({ start: sibling.widthAt, end: sibling.widthAt + '\\textwidth'.length, text: '\\linewidth' })
        sibling.widthAt = -1
      }
    }
    if (row.length >= 2 && total >= .995 && total <= 1.000001) {
      for (let i = 1; i < row.length; i++) {
        const end = row[i - 1].end
        if (end < row[i].start && plain.test(source.slice(end, row[i].start))) edits.push({ start: end, end, text: '\\ignorespaces' })
      }
      rows[stack.length] = []
    } else if (total > 1 || row.length > 16) rows[stack.length] = [panel]
  }
}

/** Legacy subfigure/subfloat bodies are already in an hbox. The normal
 * image hook cannot see their natural width. Measure absolute dimensions
 * inside that box as well, preserving the original star, trim and clip.
 * Only join an isolated graphic and its optional label. */
function trimSubfigureSpace(masked: string, source: string, edits: Edit[]) {
  const panel = /\\sub(?:figure|float)\s*(?:\[[^\]]{0,2048}\]\s*){0,2}\{(\s*(?:\\label\{[^{}#\n]{1,150}\}\s*)?)(\\includegraphics\*?\s*\[([^\]#\n]{1,512})\]\s*\{[^{}#%\n]{1,300}\})(\s*(?:\\label\{[^{}#\n]{1,150}\}\s*)?)\}/g
  let half: { edit: Edit; basis: string } | undefined
  for (const m of masked.matchAll(panel)) {
    const width = /(?:^|,)\s*width\s*=\s*([^,]+?)\s*(?=,|$)/.exec(m[3])?.[1]
    if (!width) continue
    const absolute = /^\d{1,4}(?:\.\d{1,6})?\s*(?:in|cm|mm|pt|bp)$/.test(width)
    const basis = /^0?\.50{0,5}\\(line|column)width$/.exec(width)?.[1]
    if (!absolute && !basis && !/^1?\\(?:line|column|text)width$/.test(width)) continue
    const end = m.index + m[0].length - 1
    const start = end - m[1].length - m[2].length - m[4].length
    // A bare percent just cancels a line break. A real comment, a
    // literal code sample or a macro argument must survive verbatim.
    const raw = source.slice(start, end)
    if (raw.replace(/%(?=\r?\n)/g, ' ') !== masked.slice(start, end)) continue
    const graphic = absolute ? '\\ArxivZhGraphicBox{' + m[2] + '}' : m[2]
    const join = (s: string) => s.replace(/^\s+|\s+$/g, white => white.replace(/[ \t]/g, '').replace(/\r?\n/g, '%$&'))
    const edit = { start, end, text: join(m[1]) + graphic + join(m[4]) }
    if (!basis) {
      edits.push(edit)
      half = undefined
      continue
    }
    // Leave solitary half panels and manual row breaks alone. A pair
    // that fills one line has no room for either internal or outer spaces.
    const gap = half && source.slice(half.edit.end + 1, m.index)
    if (half?.basis === basis && gap !== undefined && /^[ \t]*(?:%?\r?\n[ \t]*)?$/.test(gap)) {
      edits.push(half.edit, edit)
      if (gap && !gap.startsWith('%')) edits.push({ start: half.edit.end + 1, end: half.edit.end + 1, text: '\\ignorespaces' })
      half = undefined
    } else half = { edit, basis }
  }
}

/** Fixed-length numeric results should not be split into a paragraph in
 * each X cell. For a dense grid with short headers, let tabular measure the
 * natural column widths, then apply the existing whole-table width limit. */
function fitDenseTables(masked: string, edits: Edit[]) {
  const modes = new Map([['X', 'l']])
  for (const m of masked.matchAll(/\\newcolumntype\s*\{([A-Z])\}\s*\{\s*>\{\s*\\(centering|raggedright|raggedleft)\s*\\arraybackslash\s*\}\s*X\s*\}/g)) {
    modes.set(m[1], m[2] === 'centering' ? 'c' : m[2] === 'raggedright' ? 'l' : 'r')
  }
  const start = /\\begin\s*\{tabularx\}\s*\{\s*\\(?:line|column|text)width\s*\}\s*\{((?:@\{\})?(?:[lcr]?[ |A-Z]{8,140}|[lcr| ]{8,140})(?:@\{\})?)\}/g
  for (const m of masked.matchAll(start)) {
    const cols = m[1].match(/[A-Z]/g) ?? []
    const fixed = !cols.length && (m[1].match(/[lcr]/g)?.length ?? 0) >= 8
    if (!fixed && (cols.length < 8 || !cols.every(c => modes.has(c)))) continue
    const from = m.index + m[0].length
    const end = masked.indexOf('\\end{tabularx}', from)
    if (end < 0 || end - from > 90000) continue
    const body = masked.slice(from, end)
    if (/\\(?:begin|end|multicolumn|multirow|newline|par)\b/.test(body)) continue
    if (fixed) {
      // With no flexible X column, tabularx cannot shrink an overfull
      // row. Keep its requested width, letting the existing tabular*
      // measurement pass target only tables that actually protrude.
      const x = m.index + m[0].indexOf('tabularx') + 7
      edits.push({ start: x, end: x + 1, text: '*' })
      edits.push({ start: end, end: end + '\\end{tabularx}'.length, text: '\\end{tabular*}' })
      continue
    }
    const cells = body.split('&')
    const numeric = cells.filter(x => /^\s*(?:\\(?:textbf|mathbf|bfseries|emph)\s*)?\{?\s*\d+(?:\.\d+)?(?:\}|\s|\\\\|$)/.test(x)).length
    if (numeric < 2 * cols.length || numeric < cells.length * .65 ||
        cells.some(x => x.split('\\\\')[0].replace(/\\[a-zA-Z]+\{[^}]*\}/g, '').trim().length > 90)) continue
    const spec = m[1].replace(/[A-Z]/g, c => modes.get(c)!)
    edits.push({ start: m.index, end: from, text: '\\begingroup\\ifdim\\tabcolsep>1.5pt\\tabcolsep=1.5pt\\relax\\fi\\begin{tabular}{' + spec + '}' })
    edits.push({ start: end, end: end + '\\end{tabularx}'.length, text: '\\end{tabular}\\endgroup' })
  }
}

/** Reassembled prose can put both ends of a display in the middle of
 * a line. Track math shifts so adjacent inline formulas ($a$$b$) are
 * never mistaken for a display. Ignore escaped dollars and template code. */
function* simpleDisplays(masked: string) {
  const shifts = /\\[\s\S]|\$+|\n[ \t]*\n/g
  const document = /\\begin\s*\{document\}/.exec(masked)
  if (document) shifts.lastIndex = document.index + document[0].length
  let start = -1, inline = false
  let m: RegExpExecArray | null
  while ((m = shifts.exec(masked))) {
    if (m[0][0] === '\\') continue
    if (m[0][0] === '\n') { start = -1; inline = false; continue }
    if (m[0].length % 2) {
      inline = !inline
      start = -1
      continue
    }
    if (inline || m[0].length !== 2) continue
    if (start < 0) { start = m.index; continue }
    if (m.index - start >= 50 && m.index - start <= 4098) {
      yield { start, end: shifts.lastIndex, body: masked.slice(start + 2, m.index) }
    }
    start = -1
  }
}

function fitLegacyBoxes(masked: string, source: string, edits: Edit[]) {
  // Fit a copied register without modifying the stored table or evaluating
  // its alignment a second time. TeX's \hss hides the overflow in the log.
  for (const m of masked.matchAll(/\$\$\s*\\hss\s*(\\copy\s*(\\[a-zA-Z@]+))\s*\\hss\s*\$\$/g)) {
    const start = m.index + m[0].indexOf(m[1])
    edits.push({ start, end: start + m[1].length, text: '\\ArxivZhFitSaved{' + m[2] + '}' })
  }
  for (const m of masked.matchAll(/\\halign\s*\{\s*(\\hbox\s+to\s*([\d.]+(?:in|pt|em|cm|mm))\s*\{(\$?#\$?)(\\[a-zA-Z@]*leader[a-zA-Z@]*)\})/gi)) {
    const start = m.index + m[0].indexOf(m[1])
    edits.push({ start, end: start + m[1].length, text: '\\ArxivZhLeader{' + m[2] + '}{' + m[3] + '}{' + m[4] + '}' })
  }
  for (const part of masked.matchAll(/\\begin\s*\{(algorithm(?:2e)?\*?)\}[\s\S]*?\\end\s*\{\1\}/g)) {
    for (const m of part[0].matchAll(/\\mbox\s*(?=\{)/g)) {
      const start = part.index + m.index
      const g = readBraceGroup(masked, start + m[0].length)
      if (!g || g.ce - g.cs < 25 || g.end > part.index + part[0].length) continue
      if (!/[a-z]{4,}|[\u3400-\u9fff]/i.test(source.slice(g.cs, g.ce))) continue
      edits.push({ start, end: start + '\\mbox'.length, text: '\\ArxivZhAlgorithmBox' })
    }
  }
  // Keep TeX display tokens that carry their own alignment, positioning,
  // math shifts or numbers. Simple long displays can use the AMS fitter.
  for (const { start, end, body } of simpleDisplays(masked)) {
    if (/\\(?:hss|vbox|hbox|eqno|leqno|displaylines|halign|cr|tag|label|begin|end|def|setbox|over|atop|noalign)\b|[&#$]|\\\\/.test(body)) continue
    if (!/[=<>+\\]/.test(body) || source.slice(start, end).includes('%')) continue
    edits.push({ start, end: start + 2, text: '\\[' })
    edits.push({ start: end - 2, end, text: '\\]' })
  }
}

/** Legacy eqnarray draws its tags in zero-width boxes. A long right-hand
 * side may cover the number without causing an overfull warning. AMS align
 * reserves room and moves the tag when needed. Restrict this rewrite to
 * complete, numbered, one-relation rows in an AMS-enabled document. */
function reserveEquationTags(masked: string, source: string, edits: Edit[]) {
  for (const m of masked.matchAll(/^[ \t]*\\begin\{eqnarray\}([\s\S]{1,8192}?)\\end\{eqnarray\}/gm)) {
    const body = m[1]
    if (/\\(?:begin|end|nonumber|notag|tag|intertext|lefteqn|multicolumn|eqno|cr|def|newcommand)\b|#/.test(body)) continue
    const rows = body.split(/\\\\(?:\s*\[[^\]]*\])?/).filter(s => s.trim())
    const matches = [...body.matchAll(/&[ \t]*(?:=|<|>|\\(?:leq?|geq?|sim|equiv|approx|propto))[ \t]*&/g)]
    // eqnarray permits two aliases for one number. amsmath rejects
    // that case, so preserve the author's environment and both labels.
    if (!rows.length || rows.length !== matches.length ||
        rows.some(r => r.split('&').length !== 3 || (r.match(/\\label\b/g)?.length ?? 0) > 1)) continue
    const start = m.index + m[0].indexOf('\\begin')
    const inner = start + '\\begin{eqnarray}'.length
    const end = inner + body.length
    if (source.slice(end, end + '\\end{eqnarray}'.length) !== '\\end{eqnarray}') continue
    edits.push({ start, end: inner, text: '\\begin{align}' })
    for (const row of matches) {
      const index = inner + row.index + row[0].length - 1
      edits.push({ start: index, end: index + 1, text: ' ' })
    }
    edits.push({ start: end, end: end + '\\end{eqnarray}'.length, text: '\\end{align}' })
  }
}

const ams = /\\(?:usepackage|RequirePackage)(?:\s*\[[^\]]*\])?\s*\{[^}]*\b(?:amsmath|mathtools)\b[^}]*\}|\\documentclass(?:\[[^\]]*\])?\{ams(?:art|book)\}/

export function usesAmsMath(source: string) {
  return ams.test(visibleSource(source).split(/\\begin\s*\{document\}/, 1)[0])
}

/** Leave room on the opening page when a full-width teaser explicitly
 * pairs its caption with a separate footnote below the figure. Do not
 * change ordinary figures, subpanels or an author's narrower dimensions. */
function reserveOpeningFootnote(masked: string, source: string, edits: Edit[]) {
  const opening = /\\end\s*\{abstract\}\s*(?:\\addtocounter\s*\{footnote\}\s*\{-1\}\s*)?\\begin\s*\{figure\*\}\s*\[!?h!?\]\s*(?:\\centering\s*)?\\includegraphics\*?\s*\[\s*width\s*=\s*(?=\\textwidth\s*\])/.exec(masked)
  if (!opening) return
  const start = opening.index + opening[0].length
  const rest = masked.slice(start, start + 8192)
  const close = rest.search(/\\end\s*\{figure\*\}/)
  if (close === -1 || !/^\\end\s*\{figure\*\}\s*\\footnotetext\b/.test(rest.slice(close))) return
  const caption = rest.slice(0, close)
  if (!/\\caption\b/.test(caption) || !/\\footnotemark\b/.test(caption) ||
      /\\(?:includegraphics|begin)\b/.test(caption) || !source.startsWith('\\textwidth', start)) return
  edits.push({ start, end: start, text: '0.90' })
}

/** A run of forced wide tables can be deferred to the last page all at
 * once. Use the inter-table gap to recover space before shrinking any
 * content. Only a terminal run can change this register without affecting
 * unrelated floats later in the paper. */
function compactTerminalTables(masked: string, edits: Edit[]) {
  if (!masked.includes('table*') || /\\dblfloatsep\b/.test(masked)) return
  const boundaries = /\\(begin|end)\s*\{table\*\}(?:\s*\[([htb!]{1,8})\])?/g
  let count = 0, first = 0, end = 0, active = false
  for (const m of masked.matchAll(boundaries)) {
    if (m[1] === 'begin') {
      if (active || !m[2]?.includes('!') || !m[2].includes('t') || masked.slice(end, m.index).trim()) count = 0
      if (count === 0) first = m.index
      active = !!m[2]?.includes('!') && m[2].includes('t')
    } else {
      count = active ? count + 1 : 0
      active = false
      end = m.index + m[0].length
    }
  }
  if (count < 4 || active || !/^\s*\\end\s*\{document\}\s*$/.test(masked.slice(end))) return
  edits.push({ start: first, end: first, text:
    '\\ifdim\\dblfloatsep>6pt\\relax\\setlength{\\dblfloatsep}{6pt plus 1pt minus 1pt}\\fi' })
}

/** Numbered notebook inputs are often an unbreakable minipage containing
 * a complete verbatim transcript. Tighten only very tall inputs. Never edit
 * the program, reduce its font size or affect subsequent notebook cells. */
function compactNotebook(masked: string, source: string, edits: Edit[]) {
  if (!masked.includes('{jinput}') || masked.includes('env/jinput/begin')) return
  const declaration = /\\newenvironment\s*\{jinput\}(?:\s*\[[^\]]{0,50}\]){0,2}\s*(?=\{)/.exec(masked)
  if (!declaration) return
  const open = declaration.index + declaration[0].length
  const definition = readBraceGroup(masked, open)
  if (!definition || masked[definition.ce] !== '}') return
  const setup = masked.slice(definition.cs, definition.ce)
  if (!/\\ttfamily\b/.test(setup) || !/\\begin\s*\{minipage\}/.test(setup) ||
      /\\(?:linespread|baselinestretch|fontsize)\b/.test(setup)) return
  let start = -1
  for (const m of masked.matchAll(/^[ \t]*\\(begin|end)\s*\{jinput\}/gm)) {
    if (m.index < definition.end) continue
    if (m[1] === 'begin') { start = m.index; continue }
    if (start < 0) continue
    const body = source.slice(start, m.index)
    if ((body.match(/\n/g)?.length ?? 0) > 50 && /\\begin\{verbatim\}/.test(body) &&
        !/\\(?:linespread|baselinestretch|fontsize)\b/.test(masked.slice(start, m.index))) {
      edits.push({ start, end: start, text: '\\AddToHookNext{env/jinput/begin}{\\linespread{.89}\\selectfont}' })
    }
    start = -1
  }
}

/** Plain article defines abstract as an environment. Calling just its
 * opening half as a command leaves the quotation margin active throughout
 * the paper. Avoid classes, styles and authors that redefine the command. */
function closeArticleAbstract(masked: string, edits: Edit[]) {
  if (!/\\documentclass\s*(?:\[[^\]]*\]\s*)?\{article\}/.test(masked) ||
      /\\endabstract\b|\\(?:begin|end|(?:re)?newenvironment|provideenvironment)\s*\{abstract\}|\\(?:usepackage|RequirePackage)(?:\s*\[[^\]]*\])?\s*\{[^}]*\babstract\b/.test(masked)) return
  const commands = [...masked.matchAll(/\\abstract\b/g)]
  if (commands.length !== 1) return
  const start = commands[0].index
  const prefix = masked.slice(0, start)
  if (!/\\begin\s*\{document\}/.test(prefix) || !/\\maketitle\s*$/.test(prefix)) return
  const after = start + commands[0][0].length
  const group = readBraceGroup(masked, after + /^\s*/.exec(masked.slice(after))![0].length)
  if (!group || masked[group.ce] !== '}' ||
      !/^\s*\\(?:newpage|clearpage|section|tableofcontents|keywords?)\b/.test(masked.slice(group.end))) return
  edits.push({ start, end: after, text: '\\begin{abstract}' })
  // Retain the argument's own braces and its local formatting scope.
  edits.push({ start: group.end, end: group.end, text: '\\end{abstract}' })
}

/** Keep a large series of figures out of the bibliography. Only act before
 * the last numbered section of a one-column article, and only if LaTeX
 * actually had to defer floats. A hand-written break or barrier wins. */
function drainClosingFigures(masked: string, edits: Edit[]) {
  if (!/\\documentclass\s*(?:\[[^\]]*\]\s*)?\{article\}/.test(masked) ||
      /\btwocolumn\b|\\begin\s*\{multicols\*?\}|\\usepackage(?:\s*\[[^\]]*\])?\s*\{[^}]*\bplaceins\b/.test(masked)) return
  let consecutive = 0, end = -1, open = ''
  for (const m of masked.matchAll(/\\(begin|end)\s*\{(figure\*?)\}/g)) {
    if (m[1] === 'begin') {
      if (open || end === -1 || masked.slice(end, m.index).trim()) consecutive = 0
      open = m[2]
      continue
    }
    consecutive = open === m[2] ? consecutive + 1 : 0
    open = ''
    end = m.index + m[0].length
    if (consecutive < 5) continue
    const tail = masked.slice(end, end + 16384)
    const section = /^\s*(?=\\section\s*[\[{])/.exec(tail)
    if (!section) continue
    const next = tail.slice(section[0].length + '\\section'.length)
    if (!/^\\(?:bibliography\b|printbibliography\b|begin\s*\{thebibliography\})/.test(
      next.match(/\\(?:section(?!\s*\*)\b|bibliography\b|printbibliography\b|begin\s*\{(?:figure\*?|table\*?|thebibliography)\}|(?:clear(?:double)?page|newpage|FloatBarrier|appendix)\b)/)?.[0] ?? '')) continue
    const start = end + section[0].length
    edits.push({ start, end: start, text: '\\makeatletter\\ifx\\@deferlist\\@empty\\else\\clearpage\\fi\\makeatother' })
    return
  }
}

/** Blank input lines in an equation become \par while REVTeX collects the
 * display as a macro argument. Mark only truly empty lines in a complete
 * mathematical array. Keep line numbers, comment lines and row breaks. */
function protectArrayLines(masked: string, source: string, edits: Edit[]) {
  if (!/\\begin\s*\{array\}/.test(masked)) return
  let start = -1, env = ''
  for (const m of masked.matchAll(/\\(begin|end)\s*\{(equation\*?|eqnarray\*?|align\*?|gather\*?)\}/g)) {
    if (m[1] === 'begin') {
      start = m.index + m[0].length
      env = m[2]
      continue
    }
    const at = start
    start = -1
    if (at < 0 || env !== m[2]) continue
    const body = masked.slice(at, m.index)
    if (!/\\begin\s*\{array\}/.test(body) || !/\\end\s*\{array\}/.test(body) ||
        /\\(?:parbox|intertext|vbox|par\b|begin\s*\{(?!array\}))/.test(body)) continue
    for (const blank of source.slice(at, m.index).matchAll(/\n([ \t]*)(?=\r?\n)/g)) {
      const pos = at + blank.index + 1
      edits.push({ start: pos, end: pos, text: '%' })
    }
  }
}

/** An adjacent heading, run-in subheading and top float can strand
 * the first heading at the foot of a page. Let TeX check the actual
 * remaining space, outside boxes, without touching the float itself. */
function keepHeadingWithFigure(source: string, edits: Edit[]) {
  if (!source.includes('\\subsection') || !source.includes('\\subsubsection') || !source.includes('\\begin{figure}')) return
  const visible = activeSource(source)
  const pattern = /^([ \t]*)\\subsection\*?\{[^{}\r\n]{1,160}\}[ \t]*\r?\n\s*\\subsubsection\*?\{[^{}\r\n]{1,160}\}[ \t]*\r?\n\s*\\begin\{figure\}\[!?t!?\]/gm
  for (const m of source.matchAll(pattern)) {
    if (!visible.startsWith(m[0], m.index)) continue
    const at = m.index + m[1].length
    const text = '\\ifinner\\else\\ifvmode\\ifdim\\pagegoal<\\maxdimen' +
      '\\ifdim\\dimexpr\\pagegoal-\\pagetotal\\relax<4\\baselineskip\\pagebreak[4]\\fi\\fi\\fi\\fi'
    edits.push({ start: at, end: at, text })
  }
}

/** Vertical skips placed *outside* a movable float stay in the text
 * when the float moves. Two such skips can pull a footnote rule up over
 * the final lines of text. Leave spacing inside the float, rigid [H]
 * placements, macro definitions and inline adjustments alone. */
function floatMargins(source: string, edits: Edit[]) {
  if (!source.includes('\\vspace')) return
  const code = activeSource(source)
  const declaration = declarationReader(code)
  const token = /\\([A-Za-z@]+|.)/g
  const env = /\s*\{(figure\*?|table\*?|algorithm\*?)\}/y
  const skip = /^[ \t]*(\\vspace\*?[ \t]*\{[ \t]*-[ \t]*(?:\d{1,4}(?:\.\d*)?|\.\d+)[ \t]*(?:mm|pt|bp|cm|in|em|ex|\\baselineskip)[ \t]*\})[ \t]*$/gm
  const before = new Map<number, Edit>(), after = new Map<number, Edit>()
  for (const m of code.matchAll(skip)) {
    const start = m.index + m[0].indexOf('\\')
    if (!source.startsWith(m[1], start)) continue
    const edit = { start, end: start + m[1].length, text: '\\relax' }
    let prev = m.index, next = m.index + m[0].length
    while (prev > 0 && /\s/.test(code[prev - 1])) prev--
    while (next < code.length && /\s/.test(code[next])) next++
    before.set(next, edit)
    after.set(prev, edit)
  }
  if (!before.size) return
  const used = new Set<Edit>()
  let active: string | undefined
  for (let m; (m = token.exec(code));) {
    const end = declaration(m[1], token.lastIndex)
    if (end !== undefined) { token.lastIndex = end; continue }
    if (m[1] !== 'begin' && m[1] !== 'end') continue
    env.lastIndex = token.lastIndex
    const match = env.exec(code)
    if (!match) continue
    if (m[1] === 'begin') {
      active = /^\s*\[[^\]]{0,16}H/.test(code.slice(env.lastIndex, env.lastIndex + 64)) ? undefined : match[1]
      const edit = before.get(m.index)
      if (active && edit) used.add(edit)
    } else if (active === match[1]) {
      const edit = after.get(env.lastIndex)
      if (edit) used.add(edit)
      active = undefined
    }
  }
  for (const edit of used) edits.push(edit)
}

/** Fix only recognized structures in the build copy. Leave examples, source
 * comments, literal commands and the original mathematical tokens intact.
 */
export function layoutSource(source: string, amsInMain = false) {
  if (!/\$\$|\\(?:newenvironment\s*\{jinput\}|abstract\b|subfigure|subfloat|parbox|centerline|makebox|mbox|floatbox|halign|startlongtable|begin\s*\{(?:figure|table|tabularx|algorithm|eqnarray|array|longtable|deluxetable|widetext|flushleft|flushright|minipage|subfigure|subtable)|long(?:left|right))/.test(source)) return source
  const masked = visibleSource(source)
  const edits: Edit[] = []
  floatMargins(source, edits)
  protectArrayLines(masked, source, edits)
  drainClosingFigures(masked, edits)
  closeArticleAbstract(masked, edits)
  compactNotebook(masked, source, edits)
  keepHeadingWithFigure(source, edits)
  // Earlier REVTeX 4 balances the two columns above each wide display.
  // An in-place float can leave no room for the balancing rule. Permit
  // a float page and make display spacing shrinkable within this grid.
  if (/\\documentclass\s*\[[^\]]*\btwocolumn\b[^\]]*\]\s*\{revtex4\}/.test(masked) &&
      /\\begin\s*\{widetext\}/.test(masked)) {
    for (const m of masked.matchAll(/\\begin\s*\{figure\}\s*\[!?ht\]/g)) {
      const start = m.index + m[0].length - 3
      if (source.startsWith('ht]', start)) edits.push({ start, end: start + 2, text: 'tbp' })
    }
    const spacing = '\\setlength{\\abovedisplayskip}{4pt plus 2pt minus 2pt}' +
      '\\setlength{\\belowdisplayskip}{4pt plus 2pt minus 2pt}'
    for (const m of masked.matchAll(/\\begin\s*\{widetext\}/g)) {
      const start = m.index + m[0].length
      const rest = masked.slice(start, start + 32768)
      const end = rest.search(/\\end\s*\{widetext\}/)
      if (end < 0 || /\\(?:above|below)displayskip\b/.test(rest.slice(0, end))) continue
      edits.push({ start, end: start, text: spacing })
    }
  }
  // In the old REVTeX grid a forced flush just before the final [h]
  // plot can ship a page carrying only a page number. Keep the flush
  // immediately before the catalogue and never cross text or a section.
  if (/\\documentclass\s*(?:\[[^\]]*\]\s*)?\{(?:aastex6\d*|revtex4(?:-\d)?)\}/.test(masked)) {
    for (const m of masked.matchAll(/\\end\s*\{figure\*\}\s*(\\clearpage)\s*\\begin\s*\{figure\*\}\s*\[!?h!?\]/g)) {
      const remainder = masked.slice(m.index + m[0].length, m.index + m[0].length + 16384)
      const end = remainder.search(/\\end\s*\{figure\*\}/)
      if (end < 0 || /\\(?:begin|clearpage|section)\b/.test(remainder.slice(0, end)) ||
          !/\\(?:plotone|plottwo|includegraphics)\b/.test(remainder.slice(0, end)) ||
          !/^\\end\s*\{figure\*\}\s*\\clearpage\s*\\begin\s*\{(?:deluxetable|longtable)\*?\}/.test(remainder.slice(end))) continue
      const start = m.index + m[0].indexOf(m[1])
      edits.push({ start, end: start + m[1].length, text: '\\relax' })
    }
  }
  // Natural-width AASTeX catalogues may leave a repeated header and a
  // table note on a page of their own. Adjust only the local outer skips.
  if (/\\documentclass\s*(?:\[[^\]]*\]\s*)?\{aastex6\d*\}/.test(masked)) {
    const sep = '\\ifdefined\\longdeluxetable\\ifdefined\\LTpre\\ifdefined\\LTpost' +
      '\\setlength{\\LTpre}{3pt plus 2pt minus 1pt}\\setlength{\\LTpost}{3pt plus 2pt minus 1pt}\\fi\\fi\\fi'
    for (const m of masked.matchAll(/\\begin\s*\{deluxetable\*\}/g)) {
      const from = m.index + m[0].length
      const header = masked.slice(from, from + 8192).split(/\\(?:end|startdata|begin)\b/, 1)[0]
      const width = /\\tablewidth\s*\{\s*0(?:\.0+)?pt\s*\}/.exec(header)
      if (!width || /\\LT(?:pre|post)\b/.test(header)) continue
      const start = from + width.index + width[0].length
      edits.push({ start, end: start, text: sep })
    }
  }
  reserveOpeningFootnote(masked, source, edits)
  compactTerminalTables(masked, edits)
  closePanelGaps(masked, source, edits)
  fitCenteredGraphics(masked, source, edits)
  trimSubfigureSpace(masked, source, edits)
  fitDenseTables(masked, edits)
  fitLegacyBoxes(masked, source, edits)
  if (amsInMain || ams.test(masked)) reserveEquationTags(masked, source, edits)
  for (const m of masked.matchAll(/\\parbox(?=\s*\{(?:#\d|\\[a-zA-Z@]+|[\d.]+(?:cm|in|pt|em|mm))\}\s*\{\s*\\(?:raggedright|raggedleft|begin\{flush(?:left|right)\}))/g)) {
    edits.push({ start: m.index, end: m.index + m[0].length, text: '\\ArxivZhParbox' })
  }
  // After a multi-page AASTeX catalogue switches back to columns, the
  // next section can be stranded under the last row. Ask TeX how much
  // room is actually left; keep all data and author page breaks intact.
  for (const table of masked.matchAll(/\\startlongtable\s*\\begin\s*\{(deluxetable\*?)\}/g)) {
    const stop = new RegExp('\\\\end\\s*\\{' + table[1].replace('*', '\\*') + '\\}', 'g')
    stop.lastIndex = table.index + table[0].length
    if (!stop.test(masked)) continue
    const end = stop.lastIndex
    if (!/^\s*\\(?:sub)?section\b/.test(masked.slice(end, end + 512))) continue
    edits.push({ start: end, end, text: '\\par\\ifdim\\dimexpr\\pagegoal-\\pagetotal\\relax<6\\baselineskip' +
      '\\typeout{AZAASBREAK}\\clearpage\\fi{}' })
  }
  // Older engines accepted [!ct] by recovering from a LaTeX error.
  // Placement and centering are separate. Preserve all valid positions.
  for (const m of masked.matchAll(/\\begin\s*\{(?:figure|table)\*?\}\s*\[([!htbpc ]{1,16})\]/g)) {
    if (!m[1].includes('c')) continue
    const start = m.index + m[0].lastIndexOf('[') + 1
    if (source.slice(start, start + m[1].length) !== m[1]) continue
    const rest = m[1].replace(/[ c]/g, '')
    const text = /[htbp]/.test(rest) ? rest : rest + 'htbp'
    edits.push({ start, end: start + m[1].length, text })
  }
  // A centering box can hide overflow even from TeX's overfull warnings.
  // Fit the whole row, retaining its alignment. Leave picture coordinates,
  // zero-width overlays, special positioning and plain text boxes alone.
  const wrapper = /\\(centerline|makebox|mbox)(?:\s*\[([^\]\n]{1,64})\](?:\s*\[[lcr]\])?)?\s*\{\s*/g
  const fraction = /^(?:\d+(?:\.\d*)?|\.\d+)?\s*\\(?:textwidth|linewidth|columnwidth)$/
  const length = /^(?:\d+(?:\.\d*)?|\.\d+)\s*(?:bp|pt|mm|cm|in|em)$/
  for (const m of masked.matchAll(wrapper)) {
    const start = m.index + m[0].length
    const head = masked.slice(start, start + 48)
    if (m[1] === 'mbox' && /^\\(?:subfigure|subfloat)\b/.test(head)) {
      const open = m.index + m[0].indexOf('{')
      const row = masked.slice(open, open + 32768)
      const group = readBraceGroup(row, 0)
      if (!group || row[group.ce] !== '}') continue
      const contents = row.slice(group.cs, group.ce)
      if (!/\\includegraphics\b/.test(contents) || /\\(?:put|hss|llap|rlap|begin)\b/.test(contents)) continue
    } else if (!/^\\(?:includegraphics\b|resizebox\b|scalebox\b|rotatebox\b|begin\s*\{tabular\*?\})/.test(head)) continue
    if (m[2]) {
      const width = m[2].trim()
      if (m[1] !== 'makebox' || parseFloat(width) === 0 || !(fraction.test(width) || length.test(width))) continue
    }
    const text = m[1] === 'centerline' ? '\\ArxivZhGraphicLine' : '\\ArxivZhGraphicBox'
    edits.push({ start: m.index, end: m.index + m[1].length + 1, text })
  }
  // floatrow reserves a gap beyond the image and its side caption. Only
  // change a simple graphic if the two explicit fractions already fill a line.
  for (const m of masked.matchAll(/\\floatbox\s*\[([^\]]{1,512})\]\s*\{figure\}\s*\[\\FBwidth\]\s*(?=\{)/g)) {
    if (!m[1].includes('\\capbeside')) continue
    const cap = /\bcapbesidewidth\s*=\s*(0?\.\d+)\s*\\(textwidth|linewidth|columnwidth)\b/.exec(m[1])
    if (!cap) continue
    const caption = readBraceGroup(masked, m.index + m[0].length)
    if (!caption) continue
    const graphic = /^\s*\{\s*\\includegraphics\*?\s*\[\s*width\s*=\s*(0?\.\d+)\s*\\(textwidth|linewidth|columnwidth)(?=\s*\])/.exec(masked.slice(caption.end, caption.end + 512))
    if (!graphic || graphic[2] !== cap[2] || Number(graphic[1]) < .2 ||
        Number(graphic[1]) + Number(cap[1]) < .9999) continue
    const end = caption.end + graphic[0].length
    const start = caption.end + graphic[0].lastIndexOf(graphic[1])
    const fraction = (1 - Number(cap[1])).toFixed(6)
    if (Number(fraction) >= .2) edits.push({ start, end, text: '\\dimexpr' + fraction + '\\' + cap[2] + '-\\columnsep\\relax' })
  }

  // Longtable is page-breakable. Balance inter-column space without ever
  // putting the environment in a single unbreakable scaled box.
  for (const m of masked.matchAll(/\\begin\s*\{longtable\}\s*\{((?:\s*\|?\s*[pmb]\s*\{\s*0?\.\d+\s*\\linewidth\s*\}){2,12})\s*\|?\s*\}/g)) {
    if (masked.slice(Math.max(0, m.index - 80), m.index).includes('\\ArxivZhLongTable')) continue
    const fractions = [...m[1].matchAll(/0?\.\d+/g)].map(v => Number(v[0]))
    const total = fractions.reduce((a, b) => a + b, 0)
    if (total < .75 || total >= 1) continue
    const text = '\\AddToHookNext{env/longtable/begin}{\\ArxivZhLongTable{' + total.toFixed(6) + '}{' + fractions.length * 2 + '}}'
    edits.push({ start: m.index, end: m.index, text })
  }

  // A standalone arrow in a narrow diagram node is safe to fit as a unit.
  // Never touch an operator inside a larger expression or inline prose.
  for (const m of masked.matchAll(/\\begin\{([A-Za-z@]*box)\}\s*(?:\\centering\s*)?\{?\s*(\$(?:\\phantom\{)?\\long(?:left|right|leftright)arrow\}?\$)\s*\}?\s*\\end\{\1\}/g)) {
    const start = m.index + m[0].indexOf(m[2])
    edits.push({ start, end: start + m[2].length, text: '\\ArxivZhFitInline{symbol}{' + m[2] + '}' })
  }
  // A one-line diagram label and neighboring icon can fit independently
  // but still overlap the next column together. Match only a macro parameter
  // in a box plus neighboring zero-argument controls, never a paragraph.
  for (const m of masked.matchAll(/\\begin\{(flushleft|flushright)\}([^#]{0,180}#1[^#]{0,180}?)\\end\{\1\}/g)) {
    const content = m[2]
    const other = content.replace(/\\begin\{([a-zA-Z@]*box(?:wrap)?)\}\s*#1\s*\\end\{\1\}/, '')
    if (!/^\s*(?:\\[a-zA-Z]+\{\}\s*){1,4}$/.test(other)) continue
    const start = m.index + m[0].indexOf('}') + 1
    const end = start + content.length
    const inner = source.slice(start, end)
    edits.push({ start, end, text: '\\ArxivZhFitInline{box}{' + inner + '}' })
  }

  if (!edits.length) return source
  let result = '', cursor = 0
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    if (edit.start < cursor) continue
    result += source.slice(cursor, edit.start) + edit.text
    cursor = edit.end
  }
  return result + source.slice(cursor)
}
