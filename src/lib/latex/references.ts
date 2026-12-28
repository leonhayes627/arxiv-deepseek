import type { ProtectedToken } from '../types'
import { readBraceGroup } from './scan'

function groups(text: string): string[] {
  const values: string[] = []
  let i = 0
  while (text[i] === '{') {
    const g = readBraceGroup(text, i)!
    values.push(text.slice(g.cs, g.ce))
    i = g.end
  }
  return values
}

export function readReferences(aux: string, parentheticalCite = false, language: 'en' | 'zh' = 'en') {
  const authorYear = /^%\s*arxiv-zh-cites:author-year\s*$/m.test(aux)
  const cites = new Map<string, { number: string; year: string; author: string }>()
  const labels = new Map<string, { number: string; page: string; title: string }>()
  const conflicting = new Set<string>()
  for (const line of aux.split(/\r?\n/)) {
    const m = /^\\(bibcite|newlabel)\{([^}]+)\}/.exec(line)
    if (!m) continue
    const data = groups(line.slice(m[0].length))[0]
    if (!data) continue
    const [number = data, second = '', third = ''] = groups(data)
    const plain = (s: string) => s.replace(/[{}]/g, '').replace(/~/g, ' ')
    if (m[1] === 'bibcite') cites.set(m[2], { number: plain(number), year: plain(second), author: plain(third) })
    else {
      if (labels.has(m[2]) && labels.get(m[2])?.number !== plain(number)) conflicting.add(m[2])
      labels.set(m[2], { number: plain(number), page: second, title: plain(third) })
    }
  }
  const resolve = (token: ProtectedToken): string | undefined => {
    const m = /^\\([A-Za-z]+)\*?\s*((?:\[[^\]]*\]\s*)*)\{([^}]+)\}/.exec(token.raw)
    if (!m) return
    const [, name, opts, list] = m
    const cmd = name === 'cite' && parentheticalCite ? 'citep' : name
    const keys = list.split(',').map((k) => k.trim())
    if (token.kind === 'cite') {
      if (cmd === 'nocite') return ''
      const values = keys.map((key) => {
        const c = cites.get(key)
        if (!c) return key
        if (cmd === 'citeyear') return c.year || key
        if (cmd === 'citeauthor') return c.author || key
        if (authorYear && c.author && c.year && cmd !== 'citenum') {
          return cmd === 'citet' || cmd === 'cite' ? c.author + ' (' + c.year + ')' : c.author + ', ' + c.year
        }
        if (cmd === 'citet' && c.author) return c.author + ' [' + c.number + ']'
        return c.number
      }).join(authorYear ? '; ' : ', ')
      // A single optional argument is a postnote. With two arguments,
      // authors often supply the separator themselves, e.g. [e.g.,][].
      const notes = [...opts.matchAll(/\[([^\]]*)\]/g)].map(v => {
        const note = v[1].trim()
        return /[\\${}]|:\/\//.test(note) ? note : note.replace(/~/g, ' ')
      })
      const prefix = notes.length > 1 ? notes.shift() : undefined
      let citation = ''
      for (const part of [prefix, values, ...notes]) {
        if (!part) continue
        if (citation && !/^[,;:，；：]/.test(part)) citation += /[,;:，；：]$/.test(citation) ? ' ' : ', '
        citation += part
      }
      if (['citeauthor', 'citeyear', 'citenum', 'citet', 'citealp', 'citealt'].includes(cmd) || (authorYear && cmd === 'cite')) return citation
      return (authorYear ? '(' : '[') + citation + (authorYear ? ')' : ']')
    }
    if (token.kind === 'ref') {
      const value = keys.map((k) => {
        const label = labels.get(k)
        if (!label) return k
        if (cmd === 'pageref') return label.page || k
        if (cmd === 'nameref' && label.title && !label.title.includes('\\')) return label.title
        if (['cref','Cref','autoref'].includes(cmd)) {
          const kind = labels.get(k + '@cref')?.number.match(/^\[([a-z]+)\]/i)?.[1]
          const titles: Record<string, [string, string]> = {
            figure: ['Figure', '图'], table: ['Table', '表'], equation: ['Equation', '式'],
            section: ['Section', '节'], subsection: ['Section', '节'], appendix: ['Appendix', '附录'],
            algorithm: ['Algorithm', '算法'], theorem: ['Theorem', '定理'],
          }
          const title = kind && titles[kind]
          if (title && label.number) return title[language === 'zh' ? 1 : 0] + ' ' + label.number
        }
        return label.number || k
      }).join(', ')
      return cmd === 'eqref' ? '(' + value + ')' : value
    }
  }
  // Only unambiguous plain counters are safe to add to mathematics.
  // The prose fallback for an unknown label is the raw key, never a number.
  function numberOf(key: string) {
    const number = labels.get(key)?.number
    return !conflicting.has(key) && number && /^[-A-Za-z0-9.:+*]{1,30}$/.test(number) ? number : undefined
  }
  return Object.assign(resolve, { numberOf })
}
