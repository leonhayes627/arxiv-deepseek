// Only a table recovered from the generated PDF reader has consecutive
// paragraphs with this protected separator. Keep those same paragraphs and
// source line numbers for the reader and for offline compiler recovery.
const divider = '\\(\\vert\\)'
function alignTextTables(paras: string[]) {
  for (let i = 1; i < paras.length;) {
    if (!paras[i].includes(divider)) { i++; continue }
    const start = i, rows: string[][] = []
    while (i < paras.length && paras[i].includes(divider)) {
      rows.push(paras[i++].split(divider).map(cell => cell.trim()))
    }
    const n = rows[0].length
    if (n < 2 || n > 4 || rows.length < 3 || rows.length > 161) continue
    const widths = n === 2 ? [.29, .677] : n === 3 ? [.274, .332, .332] : [.205, .234, .234, .234]
    // A long identifier or a complex cell is safer on a full-width line.
    // Never force an arbitrarily tall paragraph into an unbreakable box.
    const safe = rows.every(row => row.length === n && row.every((cell, k) => {
      const text = cell.replace(/\\\(\\(?:left|right|leftright)arrow\\\)/g, '→').replace(/\\([&%])/g, '$1')
      if (!text || /[\\\n{}$^_#]/.test(text) || text.length > 620 * widths[k]) return false
      return ![...text.matchAll(/[A-Za-z0-9./'+&-]+/g)].some(m =>
        m[0].replace(/[A-Zmw]/g, 'xx').length > 76 * widths[k])
    }))
    if (!safe) continue
    for (const [r, row] of rows.entries()) {
      const cells = row.map((cell, k) =>
        '\\parbox[t]{' + widths[k] + '\\linewidth}{\\raggedright\\strut ' + cell + '\\strut}')
      const intro = r === 0 ? '\\par\\begingroup\\small\\setlength{\\parskip}{0pt}\\nobreak\\vskip4pt' : ''
      const rule = r === 0 ? '.65' : r === 1 ? '.4' : '.15'
      const line = '\\noindent\\hbox to\\linewidth{' + cells.join('\\hfill') + '}\\par'
      const last = r === rows.length - 1
      paras[start + r] = intro + '{\\color{readerBlue!50}\\hrule height ' + rule + 'pt}\\nobreak\\vskip3pt' +
        (r === 0 ? '{\\bfseries\\color{readerBlue}' + line + '}' : line) +
        '\\nobreak\\vskip3pt' + (last ? '{\\color{readerBlue!50}\\hrule height .45pt}\\endgroup' :
          r === 0 ? '\\nobreak' : '\\penalty0')
    }
  }
}

/** Run once, after assembling and normalizing the generated PDF reader.
 * This never changes the scanner's source or the embedded paper pages. */
export function balanceReaderPages(tex: string) {
  const tune = '\\widowpenalties 3 10000 10000 0\\relax\\displaywidowpenalties 3 10000 10000 0\\relax'
  if (!tex.startsWith('% arxiv-reader-pdf-v1\n') || !tex.includes('{original.pdf}') ||
      tex.includes('\\widowpenalties') || tex.includes('\\begin{samepage}')) return tex
  const pieces = tex.split('\n\\clearpage\n')
  if (pieces.length < 2 || !pieces[0].includes('\\begin{document}')) return tex
  pieces[0] = pieces[0].replace('\\begin{document}', tune + '\\begin{document}')
  for (let p = 1; p < pieces.length; p++) {
    const s = pieces[p]
    if (!/^\\markright\{\\normalfont\\color\{readerBlue\}\\bfseries 原文第 \d+ 页\\quad 正文译读\}\n\n/.test(s)) continue
    const paras = s.split('\n\n')
    if (s.includes(divider)) {
      alignTextTables(paras)
      pieces[p] = paras.join('\n\n')
    }
    let j = paras.length - 1
    while (j > 0 && (!paras[j].trim() || paras[j].trim() === '\\end{document}')) j--
    if (j < 2 || paras[j].trim().length >= 150) continue
    const i = paras[j - 1].startsWith('\\subsection*{') ? j - 1 : j
    if (i < 2 || paras[i].length > 210 || paras[i - 1].startsWith('\\subsection*{') ||
        /\\(?:begin|end|par|clearpage|markright|includegraphics)\b/.test(paras[i] + paras[j])) continue
    paras[i] = '\\nopagebreak[4]\\begin{samepage}' + paras[i]
    paras[j] = paras[j].replace(/\n?$/, '\\par\\end{samepage}$&')
    pieces[p] = paras.join('\n\n')
  }
  return pieces.join('\n\\clearpage\n')
}
