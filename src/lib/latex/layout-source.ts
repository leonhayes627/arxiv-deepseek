import { readBraceGroup, visibleSource } from './lex'
import { tiedPanelEdits } from './panel-row'
import { fitLongTables } from './longtable'
import { groupedTable } from './grouped-table'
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
  const figures = /^[ \t]*\\begin\s*\{(figure\*?)\}\s*(?:\[[!htbpH ]{1,16}\]\s*)?/gm
  const centered = /^(?:\\(?:small|footnotesize|scriptsize|normalsize)\b\s*)?(?:\\begin\s*\{center\}|\\centering\b)\s*/
  const shift = /^\\hspace\*?\s*\{\s*(-\s*(?:\d{1,4}(?:\.\d{0,6})?|\.\d{1,6})\s*(?:bp|pt|mm|cm|in|em|ex|\\(?:line|column|text)width))\s*\}/
  for (const m of masked.matchAll(figures)) {
    const from = m.index + m[0].length
    const parts = tiedPanelEdits(source.slice(from, from + 16384), m[1] === 'figure*')
    if (parts) {
      for (const part of parts) edits.push({ start: from + part.start, end: from + part.end, text: part.text })
      continue
    }
    const align = centered.exec(masked.slice(from, from + 512))
    if (!align) continue
    const start = from + align[0].length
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

/** Use only actual environments, outside inactive branches and definitions. */
function* environmentStarts(code: string) {
  const declaration = declarationReader(code)
  const command = /\\([A-Za-z@]+|.)/g
  for (let token; (token = command.exec(code));) {
    const end = declaration(token[1], command.lastIndex)
    if (end !== undefined) { command.lastIndex = end; continue }
    if (token[1] === 'begin') yield command.lastIndex
  }
}

/** The framed package can split off the glue surrounding an unbreakable
 * minipage, creating an empty frame on the next sheet. Count FrameSep as
 * padding and put only the missing space inside that same minipage. */
function keepFramePadding(source: string, edits: Edit[]) {
  if (!source.includes('framed') || !source.includes('minipage')) return
  const code = activeSource(source)
  if (/\\(?:(?:re)?newenvironment\s*\{framed\}|FrameCommand\b|FrameSep\b)/.test(code)) return
  const head = /^\s*\{framed\}\s*\\centering\b\s*(\\vspace\{(0?\.\d{1,3})em\})\s*\\begin\s*\{minipage\}\s*\{(1|0?\.\d{1,3})\\(?:line|text|column)width\}/
  const tail = /^\\end\s*\{minipage\}\s*(\\vspace\{0?\.\d{1,3}em\})\s*\\end\s*\{framed\}/
  for (const at of environmentStarts(code)) {
    const prefix = head.exec(source.slice(at, at + 384))
    if (!prefix || Number(prefix[2]) <= 0 || Number(prefix[2]) > .6 || Number(prefix[3]) < .75) continue
    const start = at + prefix[0].length
    const body = code.slice(start, start + 32768)
    const next = /\\(?:begin|end)\s*\{(?:framed|minipage)\}/.exec(body)
    if (!next || !next.index || /#\d/.test(body.slice(0, next.index))) continue
    const end = start + next.index
    const suffix = tail.exec(source.slice(end, end + 192))
    if (!suffix || suffix[1] !== prefix[1]) continue
    const before = at + prefix[0].indexOf(prefix[1])
    const after = end + suffix[0].indexOf(suffix[1])
    const dim = prefix[2] + 'em'
    const padding = '\\ifdefined\\FrameSep\\ifdim\\FrameSep<' + dim +
      '\\relax\\vspace{\\dimexpr' + dim + '-\\FrameSep\\relax}\\fi\\else' + prefix[1] + '\\fi'
    for (const pos of [before, after]) edits.push({ start: pos, end: pos + prefix[1].length, text: '\\relax' })
    edits.push({ start, end: start, text: padding }, { start: end, end, text: '\\par' + padding })
  }
}

/** Some templates expand both sides of a wide table past the paper itself.
 * Give the usual tabular measurement the real column width. Reclaim excess
 * cell padding first so dense columns need less downscaling. Avoid custom
 * column spacing, positioned content and intentionally tiny data grids. */
function fitExpandedTables(source: string, edits: Edit[]) {
  if (!source.includes('adjustwidth')) return
  const code = activeSource(source)
  const header = /^\s*\{(table\*?)\}\s*(?:\[[!htbpH ]{1,16}\]\s*)?(\{?)\s*(?:\\(?:small|footnotesize|normalsize|centering)\b\s*){0,4}\\begin\s*\{adjustwidth\}/
  const margins = /^(\s*\{[ \t]*)-(\d{1,3}(?:\.\d{1,5})?|\.\d{1,5})[ \t]*(pt|bp|mm|cm|in)([ \t]*\}\s*\{[ \t]*)-\2[ \t]*\3([ \t]*\})/
  const grid = /^\s*(\{?)\s*(?:\\(?:tiny|small|footnotesize|normalsize|centering)\b\s*){0,4}\\begin\s*\{center\}\s*\\begin\s*\{tabular\}\s*\{([lcr| \t]{6,70})\}/
  const points = { pt: 1, bp: 1.00375, mm: 72.27 / 25.4, cm: 72.27 / 2.54, in: 72.27 }
  for (const at of environmentStarts(code)) {
    if (/^\s*\{table\}/.test(code.slice(at, at + 32))) {
      const groups = groupedTable(source, at)
      if (groups) { edits.push(...groups); continue }
    }
    const head = header.exec(code.slice(at, at + 512))
    if (!head) continue
    const start = at + head[0].length
    const widths = margins.exec(source.slice(start, start + 128))
    if (!widths || Number(widths[2]) * points[widths[3] as keyof typeof points] < 24) continue
    const after = start + widths[0].length
    const match = grid.exec(code.slice(after, after + 512))
    if (!match || match[0].match(/\\(?:tiny|small|footnotesize|normalsize)\b/g)?.at(-1) === '\\tiny') continue
    const cols = match[2].replace(/[^lcr]/g, '').length
    if (cols < 6 || cols > 16) continue
    const body = code.slice(after + match[0].length, after + 65536)
    const tail = /\\(begin|end)\s*\{([^}]{1,64})\}/.exec(body)
    if (!tail || tail[1] !== 'end' || tail[2] !== 'tabular') continue
    const cells = body.slice(0, tail.index)
    if (!cells.includes('&') || /#\d|\\(?:tabcolsep|hspace|hskip|kern|llap|rlap|smash|put|makebox|includegraphics|rotatebox|resizebox|scalebox)\b/.test(cells)) continue
    const rest = /^\s*\\end\s*\{center\}\s*(\}?)\s*\\end\s*\{adjustwidth\}\s*(\}?)\s*\\(?:caption\b|label\b|end\s*\{table\*?\})/.exec(body.slice(tail.index + tail[0].length))
    if (!rest || !!rest[1] !== !!match[1] || !!rest[2] !== !!head[2]) continue
    const text = widths[1] + '0pt' + widths[4] + '0pt' + widths[5] +
      '\\ifdim\\tabcolsep>2pt\\relax\\setlength{\\tabcolsep}{2pt}\\fi'
    edits.push({ start, end: after, text })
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
  const tied: Panel[] = []
  const standardSpace = /\\end\s*\{subfigure\}\s*~/.test(text) &&
    !/\\(?:spaceskip\b|(?:def|let)\s*~|catcode\s*`\\?~|renewcommand\s*\{?~)/.test(text)
  const starts = standardSpace ? new Set(environmentStarts(activeSource(source))) : undefined
  // A single explicit tie and any unsuppressed newline beside it each
  // occupy an interword space. Keep the original separators and size each
  // panel as a fraction of the remaining line, using the active font.
  function tiedPictures(panel: Panel, local: boolean) {
    if (!starts?.has(panel.start + '\\begin'.length) || panel.name !== 'subfigure' || panel.ratio < .2 ||
        floats.length !== 1 || !/^figure\*?$/.test(floats[0]) ||
        (panel.basis === 'columnwidth' && floats[0].endsWith('*'))) return
    const previous = tied.at(-1)
    const gap = (a: Panel, b: Panel) => {
      if (a.basis !== b.basis || b.start - a.end > 128) return 0
      const tie = /^(%?\r?\n[ \t]*)?~(?:[ \t]*(%?\r?\n[ \t]*))?$/.exec(source.slice(a.end, b.start))
      return tie ? 1 + Number(/^\r?\n/.test(tie[1] ?? '')) + Number(/^\r?\n/.test(tie[2] ?? '')) : 0
    }
    if (previous && !gap(previous, panel)) tied.length = 0
    tied.push(panel)
    const total = tied.reduce((sum, p) => sum + p.ratio, 0)
    if (total < .99) return
    const parts = tied.splice(0)
    if (parts.length < 2 || total > 1.000001) return
    const before = text.slice(Math.max(0, parts[0].start - 160), parts[0].start)
    if (!/(?:\\centering\b|\\begin\s*\{figure\*?\}(?:\s*\[[^\]]*\])?|\\vspace\*?\s*\{[^{}]+\}|\\par\b|\\\\)\s*$/.test(before) ||
        !/^\s*\\(?:caption\b|label\b|vspace\b|par\b|end\s*\{figure\*?\}|\\)/.test(text.slice(panel.end, panel.end + 160))) return
    for (const part of parts) {
      const body = text.slice(part.start, part.end)
      const options = /\\includegraphics\*?\s*\[([^\]#]{1,1024})\]/.exec(body)?.[1]
      // Fixed-height pictures are also capped to the local line width
      // by the graphics hook. Preserve the height and the aspect ratio.
      const fixedHeight = options && /^\s*height\s*=\s*[\d.]+(?:mm|cm|pt|in)\s*$/.test(options)
      if (part.widthAt < 0 || !options || body.split('\\includegraphics').length !== 2 ||
          !fixedHeight && (!/(?:^|,)\s*width\s*=\s*(?:1(?:\.0+)?|0?\.\d+)?\s*\\(?:line|column|text)width\s*(?:,|$)/.test(options) ||
          /(?:^|,)\s*(?:scale|angle|height|totalheight)\s*=/.test(options)) ||
          /#\d|\\(?:hspace|hskip|llap|rlap|put|smash|makebox|kern)\b/.test(body)) return
    }
    const spaces = parts.slice(1).reduce((n, p, i) => n + gap(parts[i], p), 0)
    const basis = local ? 'linewidth' : panel.basis
    const width = '\\dimexpr\\' + basis + '-' + spaces + '\\fontdimen2\\font\\relax'
    for (const p of parts) edits.push({ start: p.widthAt, end: p.widthAt + p.basis.length + 1, text: width })
  }
  const tokens = /\\(begin|end)\s*\{(minipage|subfigure|subtable|figure\*?|table\*?)\}/g
  for (const m of text.matchAll(tokens)) {
    if (/^(?:figure|table)/.test(m[2])) {
      tied.length = 0
      if (m[1] === 'begin') floats.push(m[2])
      else floats.pop()
      rows[stack.length] = []
      continue
    }
    if (m[1] === 'begin') {
      const width = /^(?:\s*\[[^\]]{0,80}\]){0,3}\s*\{\s*(0?\.\d+)\s*\\(textwidth|linewidth|columnwidth)\s*\}/.exec(
        text.slice(m.index + m[0].length, m.index + m[0].length + 320))
      const widthAt = width ? m.index + m[0].length + width[0].lastIndexOf('\\' + width[2]) : -1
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
    if (!stack.length) tiedPictures(panel, local)
    // An explicit fractional gap may itself refer to the page instead
    // of the column. Keep its value, including the original spacing,
    // and prevent TeX rounding three fractions onto two separate rows.
    if (last && row.length === 1 && floats.length === 1 && !stack.length &&
        panel.name === last.name && panel.basis === last.basis && panel.start - last.end < 100) {
      const gap = /^\\hspace\s*\{\s*(0?\.\d{1,7})\s*\\(textwidth|linewidth|columnwidth)\s*\}$/.exec(source.slice(last.end, panel.start))
      if (gap && gap[2] === panel.basis && Number(gap[1]) > 0 && Number(gap[1]) <= .1 &&
          Math.abs(last.ratio + panel.ratio + Number(gap[1]) - 1) < 1e-6) {
        edits.push({ start: last.end, end: last.end, text: '\\nobreak' })
        if (local) {
          for (const start of [last.widthAt, last.end + gap[0].lastIndexOf('\\textwidth'), panel.widthAt]) {
            edits.push({ start, end: start + '\\textwidth'.length, text: '\\linewidth' })
          }
        }
        rows[stack.length] = []
        continue
      }
    }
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
    // Two full-width subtables sometimes use a phantom word as a
    // spacer plus a compensating negative offset. Both are font-dependent.
    if (last && row.length === 1 && panel.name === 'subtable' && last.name === panel.name &&
        !stack.length && floats.length === 1 && last.basis === 'linewidth' && panel.basis === last.basis &&
        Math.abs(last.ratio + panel.ratio - 1) < 1e-6 && panel.start - last.end < 128) {
      const gap = source.slice(last.end, panel.start)
      const left = /\\begin\{table\*?\}(?:\[[!htbp ]*\])?\s*(\\hspace\{-\d+(?:\.\d+)?em\})\s*$/.exec(
        source.slice(Math.max(0, last.start - 160), last.start))
      if (left && /^\s*\\phantom\{([a-zA-Z])\1{1,19}\}\s*$/.test(gap)) {
        const start = last.start - left[0].length + left[0].indexOf(left[1])
        edits.push({ start, end: start + left[1].length, text: '\\centering' },
          { start: last.end, end: panel.start, text: '\\ignorespaces' + gap.replace(/\\phantom\{[a-zA-Z]+\}/, '\\hfill') })
        rows[stack.length] = []
        continue
      }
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
    // A near-full row of minipages starting a new paragraph inherits
    // \parindent. Remove that indent only for an explicitly joined row.
    if (last && !stack.length && !floats.length && panel.name === 'minipage' && panel.basis === 'linewidth' &&
        last.name === panel.name && last.basis === panel.basis && panel.start - last.end < 80 &&
        /^%\r?\n[ \t]*$/.test(source.slice(last.end, panel.start)) &&
        /\n[ \t]*\r?\n[ \t]*$/.test(source.slice(Math.max(0, row[0].start - 80), row[0].start))) {
      const total = row.reduce((n, p) => n + p.ratio, panel.ratio)
      if (total >= .98 && total <= 1.000001 &&
          /^[ \t]*\r?\n[ \t]*\r?\n/.test(source.slice(panel.end, panel.end + 80))) {
        // parskip[parfill] can reserve three em even on an otherwise
        // exact-fit row. Reset it inside this paragraph only.
        edits.push({ start: row[0].start, end: row[0].start, text: '\\begingroup\\parfillskip=0pt plus 1fil\\relax\\noindent' },
          { start: panel.end, end: panel.end, text: '\\par\\endgroup' })
        rows[stack.length] = []
        continue
      }
      if (total < .98 && row.length < 15) { row.push(panel); continue }
    }
    const plain = /^[ \t]*(?:\r?\n[ \t]*)?$/
    const join = /^[ \t]*(?:\r?\n[ \t]*)?(?:\\hfill\b[ \t]*(?:\r?\n[ \t]*)?)*$/
    if (last && (last.name !== panel.name || last.basis !== panel.basis || panel.start - last.end > 200 ||
      !(local || (floats.length === 1 && panel.name === 'subtable') ? join.test(text.slice(last.end, panel.start)) : plain.test(source.slice(last.end, panel.start))))) row = []
    row.push(panel)
    rows[stack.length] = row
    const total = row.reduce((sum, p) => sum + p.ratio, 0)
    // A single-column float in a two-column class still inherits the full
    // textwidth. Two nominal half-page panels would occupy *two* columns.
    // Preserve each fraction and only rebase a row of neighboring panels.
    if (local && row.length >= 2 && total >= .85 && total <= 1.000001 &&
        (total >= .995 || row.slice(1).every((p, i) =>
          p.start === row[i].end || /\\hfill\b|%/.test(source.slice(row[i].end, p.start))))) {
      const before = source.slice(Math.max(0, row[0].start - 96), row[0].start)
      const box = /\\makebox\s*\[\s*\\textwidth\s*\]\s*(?:\[c\]\s*)?\{\s*$/.exec(before)
      if (box && /^\s*\}/.test(source.slice(panel.end, panel.end + 96))) {
        const start = row[0].start - box[0].length + box[0].indexOf('\\textwidth')
        edits.push({ start, end: start + '\\textwidth'.length, text: '\\linewidth' })
      }
      for (const sibling of row) {
        if (sibling.widthAt < 0) continue
        edits.push({ start: sibling.widthAt, end: sibling.widthAt + '\\textwidth'.length, text: '\\linewidth' })
        sibling.widthAt = -1
      }
    }
    if (row.length >= 2 && total >= .995 && total <= 1.000001) {
      for (let i = 1; i < row.length; i++) {
        const end = row[i - 1].end
        const gap = source.slice(end, row[i].start)
        if (gap && (plain.test(gap) || /^\s+\\hfill\b/.test(gap))) edits.push({ start: end, end, text: '\\ignorespaces' })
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

function fitFixedPanels(masked: string, source: string, edits: Edit[]) {
  // A full-width parbox plus its frame is wider than its parent by
  // twice the padding and rule. Use the current dimensions, not constants.
  for (const m of masked.matchAll(/\\noindent\s*\\fbox\s*\{\s*\\parbox\s*\{\s*(\\(?:text|column|line)width)\s*\}/g)) {
    const start = m.index + m[0].lastIndexOf(m[1])
    if (source.startsWith(m[1], start)) edits.push({ start, end: start + m[1].length,
      text: '\\dimexpr\\linewidth-2\\fboxsep-2\\fboxrule\\relax' })
  }
  // One centered grid in a single-column float can still specify half
  // the two-column text width, which includes half the column separator.
  for (const m of masked.matchAll(/\\begin\s*\{figure\}(?:\s*\[[!htbp]+\])?\s*\\centering\s*\\parbox(?:\[[btc]\])?\s*\{\s*(0?\.5\\textwidth)\s*\}\s*(?=\{)/g)) {
    const body = readBraceGroup(source, m.index + m[0].length)
    if (!body || body.end - body.cs > 32768 || !/^\s*\\caption\b/.test(masked.slice(body.end, body.end + 96))) continue
    const grid = masked.slice(body.cs, body.ce)
    if (!/\\begin\{tabular\}/.test(grid) || !grid.includes('\\includegraphics')) continue
    const start = m.index + m[0].lastIndexOf(m[1])
    edits.push({ start, end: start + m[1].length, text: '\\ifdim\\linewidth<\\textwidth\\linewidth\\else ' + m[1] + '\\fi' })
  }
  // tabularx distributes inter-column padding only when it has X columns.
  // Use its own allocator for uniform paragraph grids with no other columns.
  const grid = /\\begin\s*\{tabularx\}\s*\{\s*\\(?:text|line|column)width\s*\}\s*\{((?:\s*p\{\s*0?\.\d{1,5}\\(?:text|line|column)width\s*\}){2,16})\}/g
  for (const m of masked.matchAll(grid)) {
    const cols = m[1].match(/p\{[^{}]+\}/g)!
    const ratio = parseFloat(cols[0].slice(2))
    if (new Set(cols).size !== 1 || cols.length * ratio < .89 || cols.length * ratio > 1.001) continue
    const start = m.index + m[0].lastIndexOf(m[1])
    if (!source.startsWith(m[1], start) || /\\(?:renewcommand|def)\s*\{?\\tabularxcolumn\b/.test(masked)) continue
    edits.push({ start, end: start + m[1].length, text: m[1].replace(/p\{[^{}]+\}/g, 'X') })
  }
  // Multirow measures its cell against the nominal row struts, ignoring
  // the extra height of an embedded amsmath cases block.
  for (const m of masked.matchAll(/\\begin\{adjustbox\}\s*\{max width=[^{}]{1,48}\}\s*(?=\\begin\{tabular\})/g)) {
    const start = m.index + m[0].length
    const end = masked.indexOf('\\end{tabular}', start)
    if (end < 0 || end - start > 8192) continue
    const body = masked.slice(start, end)
    if (/\\multirow\{3\}\{\*\}\{\s*\$[^$\n]{0,48}\\begin\{cases\*?\}/.test(body) &&
        !/\\arraystretch\b/.test(masked.slice(Math.max(m.index - 144, 0), end))) {
      edits.push({ start, end: start, text: '\\renewcommand{\\arraystretch}{1.32}' })
    }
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
  // A long translated caption can otherwise leave just the footnote on
  // a separate sheet. Keep the standard figure width on shorter captions.
  const long = (caption.match(/\p{Script=Han}/gu) ?? []).length >= 96
  edits.push({ start, end: start, text: long ? '0.80' : '0.90' })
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

// The natural line height in multirow can be smaller than two rows of
// shortstack. Reserve a little more height inside the affected table only.
function fitStackedHeaders(masked: string, edits: Edit[]) {
  if (!masked.includes('\\multirow') || !masked.includes('\\shortstack')) return
  for (const match of masked.matchAll(/\\begin\s*\{table\*?\}(?:\s*\[[^\]]*\])?\s*(?:\\centering\s*)?(?=\\begin\s*\{tabular\})/g)) {
    const start = match.index + match[0].length
    const head = masked.slice(start, start + 1200).split(/\\(?:midrule|end\s*\{tabular\})/, 1)[0]
    if ((head.match(/\\multirow\s*\{2\}\s*\{\*\}\s*\{\\shortstack\b/g)?.length ?? 0) < 2) continue
    edits.push({ start, end: start, text: '\\ifdim\\arraystretch pt<1.16pt\\relax\\renewcommand{\\arraystretch}{1.16}\\fi' })
  }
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
  // Side labels leave just 80% for the transcript. Use one smaller
  // standard size when long literal lines cannot wrap. Hooks also cover
  // aliases for these environments, including output cells.
  if (/\\begin\s*\{minipage\}(?:\[t\])?\s*\{0?\.8\\textwidth\}/.test(setup) &&
      /\\newenvironment\s*\{joutput\}/.test(masked) &&
      /\\begin\{verbatim\}(?:(?!\\end\{verbatim\})[^\n]*\n){1,250}[^\n]{68}/.test(source)) {
    const begin = masked.search(/\\begin\s*\{document\}/)
    if (begin >= 0) edits.push({ start: begin, end: begin, text:
      '\\AddToHook{env/jinput/begin}{\\small}\\AddToHook{env/joutput/begin}{\\small}' })
  }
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

// Between two long tables a parent heading may already be forced to the
// next page. A second forced break immediately after it strands the heading
// on its own sheet. Keep both headings with the following table.
function keepTableHeadings(source: string, edits: Edit[]) {
  if (!source.includes('\\newpage') || !source.includes('longtable')) return
  const code = activeSource(source)
  const declaration = declarationReader(code)
  const token = /\\([A-Za-z@]+|.)/g
  for (let m; (m = token.exec(code));) {
    const end = declaration(m[1], token.lastIndex)
    if (end !== undefined) { token.lastIndex = end; continue }
    if (m[1] !== 'end') continue
    const start = token.lastIndex
    const span = code.slice(start, start + 4096)
    const prior = /^\s*\{longtable\}\s*(?:\\end\s*\{center\}\s*)?/.exec(span)
    if (!prior) continue
    const at = prior[0].length
    const parent = /^\\((?:sub)?section)\*?\s*(?=\{)/.exec(span.slice(at))
    let cursor = at
    if (parent) {
      const title = readBraceGroup(span, at + parent[0].length)
      if (!title || span[title.ce] !== '}') continue
      cursor = title.end
    }
    const child = /^\s*(?:\\label\s*\{[^{}]*\}\s*)?\\newpage\s*\\(sub(?:sub)?section)\*?\s*(?=\{)/.exec(span.slice(cursor))
    if (!child || (parent && child[1] !== 'sub' + parent[1])) continue
    const subtitle = readBraceGroup(span, cursor + child[0].length)
    if (!subtitle || span[subtitle.ce] !== '}') continue
    const table = /^\s*(?:\\label\s*\{[^{}]*\}\s*)?(?:\\begin\s*\{center\}\s*)?\\begin\s*\{longtable\}/.exec(span.slice(subtitle.end))
    if (!table) continue
    const length = subtitle.end + table[0].length
    // Comments are fine. Other masked blocks can contain visible material.
    if (source.slice(start, start + length).replace(/%[^\r\n]*/g, c => ' '.repeat(c.length)) !== span.slice(0, length)) continue
    // A split longtable can leave a page containing only the height of
    // the closing strut and the centre environment's vertical glue.
    const guarded = '\\ifdim\\pagetotal>2\\baselineskip\\relax\\newpage\\fi'
    const br = start + cursor + child[0].lastIndexOf('\\newpage')
    if (parent) edits.push({ start: start + at, end: start + at, text: guarded })
    edits.push({ start: br, end: br + '\\newpage'.length, text: parent ? '' : guarded })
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

/** Two wide floats can share a page even when separated by paragraphs
 * in the source. Negative skips at opposite edges then add together.
 * A white PDF background can completely hide the previous caption while
 * leaving it extractable. Remove large outer skips on plain single-image
 * spreads only. Do not change cropping or the internal caption gap. */
function wideImageMargins(source: string, code: string, start: number, edits: Edit[]) {
  const row = code.slice(start, start + 8192)
  const prefix = /^\s*(?:\[[!htbp ]{1,16}\]\s*)?(?:\\centering\b|(\\begin\s*\{center\}))\s*/.exec(row)
  if (!prefix) return
  const skip = /^\\vspace\*?[ \t]*\{[ \t]*-[ \t]*((?:\d{1,4}(?:\.\d{0,6})?|\.\d{1,6}))[ \t]*(pt|bp|mm|cm|in)[ \t]*\}/
  const head = prefix[0].length
  const top = skip.exec(row.slice(head))
  let cursor = head + (top?.[0].length ?? 0)
  const graphic = /^\s*\\includegraphics\s*\[([^\[\]\r\n#%]{1,512})\]\s*\{[^\\#{}%\r\n]{1,512}\}\s*/.exec(row.slice(cursor))
  if (!graphic || /(?:^|,)\s*(?:angle|origin|viewport)\s*=/.test(graphic[1])) return
  cursor += graphic[0].length
  if (prefix[1]) {
    const center = /^\\end\s*\{center\}\s*/.exec(row.slice(cursor))
    if (!center) return
    cursor += center[0].length
  }
  cursor += skip.exec(row.slice(cursor))?.[0].length ?? 0
  const caption = /^\s*\\caption\s*\{/.exec(row.slice(cursor))
  if (!caption) return
  const body = readBraceGroup(row, cursor + caption[0].length - 1)
  if (!body || row[body.ce] !== '}' ||
      /\\(?:begin|includegraphics|raisebox|put|tikz|vspace|colorbox|scalebox)\b/.test(row.slice(body.cs, body.ce))) return
  const label = /^\s*(?:\\label\s*\{[^{}\r\n]{1,512}\}\s*)?/
  const foot = body.end + label.exec(row.slice(body.end))![0].length
  const bottom = skip.exec(row.slice(foot))
  if (!bottom && !top?.[0].startsWith('\\vspace*')) return
  const end = row.slice(foot + (bottom?.[0].length ?? 0))
  if (!/^\\end\s*\{figure\*\}/.test(end.slice(label.exec(end)![0].length))) return
  const pt: Record<string, number> = { pt: 1, bp: 72.27 / 72, mm: 72.27 / 25.4, cm: 72.27 / 2.54, in: 72.27 }
  for (const [pos, match] of [[head, top], [foot, bottom]] as const) {
    if (!match || Number(match[1]) * pt[match[2]] < 12 || !source.startsWith(match[0], start + pos)) continue
    edits.push({ start: start + pos, end: start + pos + match[0].length, text: '\\relax' })
  }
}

/** A large negative skip can paint a float over the preceding paragraph,
 * or its image over its own caption. Only guard a single near-full-width
 * image. Leave panel offsets, crops, overlays and font-relative skips alone. */
function singleImageGap(source: string, code: string, start: number, env: string, edits: Edit[]) {
  const row = code.slice(start, start + 8192)
  const prefix = /^\s*(?:\[[!htbp ]{1,16}\]\s*)?\\centering\s*/.exec(row)
  if (!prefix) return
  const skip = /^\\vspace[ \t]*\{[ \t]*-[ \t]*((\d{1,4}(?:\.\d{0,6})?|\.\d{1,6})[ \t]*(pt|bp|mm|cm|in))[ \t]*\}/
  const at = prefix[0].length
  const before = skip.exec(row.slice(at))
  const image = /^\s*\\includegraphics\s*\[\s*width\s*=\s*(?:0?\.9\d{0,5}|1(?:\.0{1,6})?)?\s*\\(?:line|column|text)width\s*\]\s*\{[^\\#{}%\r\n]{1,512}\}/.exec(
    row.slice(at + (before?.[0].length ?? 0)))
  if (!image) return
  const gap = before ?? skip.exec(row.slice(at + image[0].length))
  if (!gap) return
  // Ignore small optical adjustments entirely. TeX checks the actual
  // separator and baseline again before changing a larger skip.
  const pt: Record<string, number> = { pt: 1, bp: 72.27 / 72, mm: 72.27 / 25.4, cm: 72.27 / 2.54, in: 72.27 }
  if (Number(gap[2]) * pt[gap[3]] < 12) return
  const tail = row.slice(at + gap[0].length + image[0].length)
  const caption = /^\s*\\caption\s*\{/.exec(tail)
  if (!caption) return
  const body = readBraceGroup(tail, caption[0].length - 1)
  if (!body || tail[body.ce] !== '}' ||
      /\\(?:begin|includegraphics|raisebox|put|tikz|vspace|colorbox|scalebox)\b/.test(tail.slice(body.cs, body.ce))) return
  const end = /^\s*(?:\\label\s*\{[^{}\r\n]{1,512}\}\s*)?\\end\s*\{(figure\*?)\}/.exec(tail.slice(body.end))
  const pos = start + at + (before ? 0 : image[0].length)
  if (end?.[1] !== env || !source.startsWith(gap[0], pos)) return
  edits.push({ start: pos, end: pos + gap[0].length,
    text: '\\ArxivZhFloatGap{' + (before ? '\\intextsep' : '\\abovecaptionskip') + '}{' + gap[1] + '}' })
}

/** Vertical skips placed *outside* a movable float stay in the text
 * when the float moves. Two such skips can pull a footnote rule up over
 * the final lines of text. Keep rigid [H] placements and macro definitions
 * intact. Only the separate single-image check handles interior gaps. */
function floatMargins(source: string, edits: Edit[]) {
  if (!source.includes('\\vspace') && !source.includes('\\vskip')) return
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
  if (!before.size && !code.includes('\\includegraphics')) return
  const used = new Set<Edit>()
  let active: string | undefined
  let opening = -1
  for (let m; (m = token.exec(code));) {
    const end = declaration(m[1], token.lastIndex)
    if (end !== undefined) { token.lastIndex = end; continue }
    if (m[1] !== 'begin' && m[1] !== 'end') continue
    env.lastIndex = token.lastIndex
    const match = env.exec(code)
    if (!match) continue
    if (m[1] === 'begin') {
      active = /^\s*\[[^\]]{0,16}H/.test(code.slice(env.lastIndex, env.lastIndex + 64)) ? undefined : match[1]
      opening = env.lastIndex
      // A large negative skip tuned for an English page can lift the
      // image over paragraphs above the float after translation.
      if (active?.startsWith('figure')) {
        const top = /^(?:\s*\[[!htbp]+\])?\s*(\\vskip[ \t]*-[ \t]*(\d{1,4}(?:\.\d+)?)[ \t]*(em|pt|mm|cm|in))\s*\\(?:centering|includegraphics)\b/.exec(code.slice(opening, opening + 448))
        if (top && Number(top[2]) * ({ em: 10, pt: 1, mm: 2.84, cm: 28.4, in: 72 }[top[3]] ?? 0) >= 12) {
          const start = opening + top[0].indexOf(top[1])
          if (source.startsWith(top[1], start)) edits.push({ start, end: start + top[1].length, text: '\\relax' })
        }
      }
      if (active === 'figure*') wideImageMargins(source, code, env.lastIndex, edits)
      if (active?.startsWith('figure')) singleImageGap(source, code, env.lastIndex, active, edits)
      const edit = before.get(m.index)
      if (active && edit) used.add(edit)
    } else if (active === match[1]) {
      // Space removed below the caption also shrinks the measured float,
      // letting the next table cover its last line.
      const tail = before.get(m.index)
      if (tail && active.startsWith('table') && opening >= 0 &&
          /\\caption\b/.test(code.slice(opening, tail.start)) &&
          /\\vspace\*?\s*\{\s*-\s*(?:0?\.[2-9]\d*in|[1-9]\d*in|[1-9]\d+pt|[1-9]\d*em)\s*\}/.test(source.slice(tail.start, tail.end))) {
        used.add(tail)
      }
      const edit = after.get(env.lastIndex)
      if (edit) used.add(edit)
      active = undefined
    }
  }
  for (const edit of used) edits.push(edit)
}

const boxDimension = /^(?:(?:\d+(?:\.\d*)?|\.\d+)?\s*\\(?:textwidth|linewidth|columnwidth)|(?:\d+(?:\.\d*)?|\.\d+)\s*(?:bp|pt|mm|cm|in|em))$/
const positiveBox = (value: string) => boxDimension.test(value) && parseFloat(value) !== 0
type BoxAlias = { at: number; body: string; argument: boolean }

/** Only accept a single, unambiguous local definition. In particular,
 * a wrapper accepting options, a changing length or an arbitrary TeX
 * program is not a reliable description of a graphic. */
function boxAliases(source: string) {
  const aliases = new Map<string, BoxAlias | null>()
  if (!/\\(?:newcommand|def)\b/.test(source) || !/\\(?:includegraphics\b|begin\s*\{tabular)/.test(source)) return aliases
  const code = activeSource(source)
  const declaration = declarationReader(code)
  const commands = /\\([a-zA-Z@]+|.)|[{}]/g
  let scope = 0
  for (let m; (m = commands.exec(code));) {
    if (m[0] === '{' || m[1] === 'begingroup' || m[1] === 'bgroup') { scope++; continue }
    if (m[0] === '}' || m[1] === 'endgroup' || m[1] === 'egroup') { scope = Math.max(0, scope - 1); continue }
    const at = commands.lastIndex
    if (m[1] === 'begin' || m[1] === 'end') {
      if (!/^\s*\{document\}/.test(code.slice(at, at + 64))) {
        scope = Math.max(0, scope + (m[1] === 'begin' ? 1 : -1))
      }
      continue
    }
    const end = declaration(m[1], at)
    if (end) commands.lastIndex = end
    if (!end && m[1] !== 'let' && !/^(?:New|Renew|Declare|Provide)DocumentCommand$/.test(m[1])) continue
    const head = /^\*?\s*(?:\{\s*(\\[a-zA-Z@]+)\s*\}|(\\[a-zA-Z@]+))/.exec(code.slice(at, at + 160))
    if (!head) continue
    const name = head[1] || head[2]
    const duplicate = aliases.has(name)
    aliases.set(name, null)
    if (scope || duplicate || !end || end - at > 2048 || !/^(?:newcommand|def)$/.test(m[1])) continue
    const value = /^\s*(\[1\]|#1)?\s*\{([\s\S]*)\}$/.exec(code.slice(at + head[0].length, end))
    if (!value) continue
    const body = value[2].trim()
    if (value[1] ? !/^\\[a-zA-Z@]+\*?\s*(?:\[[^\]#]*\]\s*)?\{#1\}$/.test(body) : body.includes('#')) continue
    aliases.set(name, { at: end, body, argument: !!value[1] })
  }
  return aliases
}

/** Recognize an entire image or table behind a font switch, a frame,
 * a harmless extra group or a filename-forwarding macro. Never expand
 * the filename, remove the wrapper, or infer a zero-width overlay. */
function boxedArtwork(value: string, aliases: ReturnType<typeof boxAliases>, at: number) {
  for (let depth = 0; depth < 6; depth++) {
    const body = value.trim().replace(/^(?:\\(?:tiny|scriptsize|footnotesize|small|normalsize)\b\s*){1,3}/, '')
    if (/^\\includegraphics\*?\s*(?:\[[^\]]{1,640}\]\s*)?\{[^{}]{1,512}\}$/.test(body)) return true
    const table = /^\\begin\{(tabular\*?)\}/.exec(body)
    if (table) {
      const end = '\\end{' + table[1] + '}'
      return body.endsWith(end) && body.indexOf(end) === body.length - end.length &&
        !/\\(?:put|smash|rlap|llap|hss|vspace)\b/.test(body)
    }
    const wrap = /^(?:\\(?:fbox|textcolor\s*\{[a-zA-Z]+\}|raisebox\s*\{0pt\})\s*)?(?=\{)/.exec(body)
    if (wrap) {
      const g = readBraceGroup(body, wrap[0].length)
      if (!g || g.end !== body.length || body[g.ce] !== '}') return false
      value = body.slice(g.cs, g.ce)
      continue
    }
    const call = /^(\\[a-zA-Z@]+)\s*(\{[^{}]{1,512}\})?$/.exec(body)
    const alias = call && aliases.get(call[1])
    if (!alias || alias.at > at || alias.argument !== !!call[2]) return false
    value = alias.body
    at = alias.at - 1
  }
  return false
}

/** Only simple fixed-column tabu tables can be expressed as ordinary
 * tabular. The obsolete package's rowfont cleanup fails with new array.
 * Keep every cell, the column grammar and a uniform per-row font. */
function fixedTabu(source: string, masked: string, edits: Edit[]) {
  const opening = /\\begin\s*\{tabu\}\s*(?:\[([htbc]+)\]\s*)?(?=\{)/g
  for (const m of masked.matchAll(opening)) {
    const columns = readBraceGroup(masked, m.index + m[0].length)
    if (!columns || masked[columns.ce] !== '}' ||
        !/^(?:\s|[clr|]|@\{\}|\*\{\d{1,3}\}\{[clr]+\})+$/.test(masked.slice(columns.cs, columns.ce))) continue
    const body = masked.slice(columns.end, columns.end + 65536)
    const end = body.indexOf('\\end{tabu}')
    if (end < 0) continue
    const rows = body.slice(0, end)
    if (/\\(?:begin|end|tabu(?!larnewline)|multicolumn|newcommand|def|verb|noalign|rowcolor)/.test(rows)) continue
    const style = /\\rowfont\s*\{(\\(?:tiny|scriptsize|footnotesize|small|normalsize|large))\}/g
    const patterns = Array.from(rows.matchAll(style))
    const parts = rows.split(/\\tabularnewline\b/).filter(row => row.trim())
    if (parts.length < 2 || parts.length !== patterns.length ||
        parts.some(row => !row.trimStart().startsWith(patterns[0][0])) ||
        patterns.some(p => p[1] !== patterns[0][1]) || source.slice(columns.end, columns.end + end) !== rows) continue
    const placement = /^[tb]$/.test(m[1]) ? '[' + m[1] + ']' : ''
    edits.push({ start: m.index, end: columns.end + end + '\\end{tabu}'.length,
      text: '{' + patterns[0][1] + '\\begin{tabular}' + placement +
        source.slice(columns.cs - 1, columns.end) + rows.replace(style, '') + '\\end{tabular}}' })
  }
}

function fitRigidArtwork(masked: string, source: string, edits: Edit[]) {
  // A centered, standalone primitive hbox around one image hides its
  // width from the ordinary fitting hook. Never touch a saved TeX box.
  for (const m of masked.matchAll(/\\centering\s*(\\hbox\s*\{\s*\\includegraphics\*?\s*(?:\[[^\]#%]{1,512}\]\s*)?\{[^\\#{}%\r\n]{1,512}\}\s*\})/g)) {
    const start = m.index + m[0].indexOf('\\hbox')
    if (!source.startsWith(m[1], start)) continue
    edits.push({ start, end: start + 5, text: '\\ArxivZhGraphicBox' })
  }
  // Reserve the natural width of a rotated label in an otherwise
  // zero-width multirow. Keep the rotation origin and row count.
  for (const m of masked.matchAll(/\\multirow\s*\{[1-9]\d?\}\s*\{0(?:em|pt)\}(?=\s*\{\s*\\rotatebox(?:\[[^\]\n]{1,100}\])?\{(?:-?90|270)\}\{)/g)) {
    const end = m.index + m[0].length - 1, start = m.index + m[0].lastIndexOf('{') + 1
    if (source.startsWith(m[0], m.index)) edits.push({ start, end, text: '*' })
  }
}

/** Fix only recognized structures in the build copy. Leave examples, source
 * comments, literal commands and the original mathematical tokens intact.
 */
export function layoutSource(source: string, amsInMain = false) {
  if (!/\$\$|\\(?:newenvironment\s*\{jinput\}|abstract\b|subfigure|subfloat|parbox|centerline|makebox|mbox|hbox|multirow|floatbox|halign|startlongtable|begin\s*\{(?:figure|table|tabularx|tabu\b|algorithm|eqnarray|array|longtable|deluxetable|widetext|flushleft|flushright|minipage|subfigure|subtable)|long(?:left|right))/.test(source)) return source
  const masked = visibleSource(source)
  const edits: Edit[] = []
  floatMargins(source, edits)
  keepFramePadding(source, edits)
  fitExpandedTables(source, edits)
  protectArrayLines(masked, source, edits)
  drainClosingFigures(masked, edits)
  closeArticleAbstract(masked, edits)
  fixedTabu(source, masked, edits)
  fitRigidArtwork(masked, source, edits)
  fitStackedHeaders(masked, edits)
  compactNotebook(masked, source, edits)
  keepHeadingWithFigure(source, edits)
  keepTableHeadings(source, edits)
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
  fitFixedPanels(masked, source, edits)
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
  let aliases: ReturnType<typeof boxAliases> | undefined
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
    } else if (!/^\\(?:includegraphics\b|resizebox\b|scalebox\b|rotatebox\b|begin\s*\{tabular\*?\})/.test(head)) {
      if (!/^[{\\]/.test(head)) continue
      const row = masked.slice(m.index + m[0].lastIndexOf('{'), start + 8192)
      const g = readBraceGroup(row, 0)
      if (!g || row[g.ce] !== '}' || !boxedArtwork(row.slice(g.cs, g.ce), aliases ??= boxAliases(source), m.index)) continue
    }
    if (m[2]) {
      const width = m[2].trim()
      if (m[1] !== 'makebox') continue
      if (!positiveBox(width)) {
        if (/^\\(?:width|height|depth|totalheight)$/.test(width)) continue
        const alias = (aliases ??= boxAliases(source)).get(width)
        if (!alias || alias.at > m.index || alias.argument || !positiveBox(alias.body)) continue
      }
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

  fitLongTables(masked, source, edits)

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
