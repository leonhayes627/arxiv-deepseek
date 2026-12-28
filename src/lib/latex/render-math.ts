import katex from 'katex'
import 'katex/contrib/mhchem'

/** The CLI and the reader should agree on which formulas can be displayed. */
export function renderFormula(tex: string, display = false) {
  // The server resolves unambiguous counters from .aux first. In a new
  // manuscript or an interrupted build retain the literal label instead
  // of losing the entire equation or guessing its number.
  const resolved = tex.replace(/(?<!\\)\\(eqref|ref)\*?\s*\{\s*([-A-Za-z0-9.:+*_/]{1,100})\s*\}/g,
    (_, command, key: string) => {
      const label = '[' + key.replace(/_/g, '\\_') + ']'
      return '\\text{' + (command === 'eqref' ? '(' + label + ')' : label) + '}'
    })
  return katex.renderToString(resolved, {
    throwOnError: true,
    maxSize: 40,
    displayMode: display,
    strict: 'ignore',
    output: 'html',
    trust: false,
  })
}
