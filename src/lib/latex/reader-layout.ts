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
