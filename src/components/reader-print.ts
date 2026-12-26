// The print sheet is A4 with 16 mm side margins. KaTeX can wrap a sum at
// top-level operators, but an array, root or fraction is one indivisible box.
// Measure actual glyphs only when printing. Never resize the screen reader.
export function fitReaderMath() {
  const mm = 96 / 25.4
  const changes: Array<[HTMLElement, number]> = []
  for (const formula of document.querySelectorAll<HTMLElement>('.reader-cell .katex')) {
    const font = parseFloat(getComputedStyle(formula).fontSize)
    if (!font) continue
    const cell = formula.closest('.reader-cell')!
    // Match globals.css, including the larger type for headings.
    const printFont = (cell.classList.contains('h') ? 12 : cell.classList.contains('en') ? 10 : 10.5) * 96 / 72 * 1.08
    let width = 0, height = 0
    for (const atom of formula.querySelectorAll(':scope > .katex-html > :is(.katex-base, .base)')) {
      const box = atom.getBoundingClientRect()
      width = Math.max(width, box.width)
      height = Math.max(height, box.height)
    }
    if (!width || !height) continue
    const factor = Math.min(1, 174 * mm * font / (printFont * width), 245 * mm * font / (printFont * height))
    if (factor < 1 || formula.style.getPropertyValue('--reader-fit')) changes.push([formula, factor])
  }
  // Keep DOM reads separate from writes, particularly for long reviews
  // with several thousand mathematical expressions.
  for (const [element, factor] of changes) {
    if (factor === 1) element.style.removeProperty('--reader-fit')
    else element.style.setProperty('--reader-fit', factor.toFixed(5))
  }
}
