const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const arxivPage = /^(?:https?:\/\/)?(?:www\.|export\.|browse\.|ar5iv\.labs\.)?arxiv\.org\/(?:abs|pdf|html|src|e-print)\/([^?#\s]+)(?:[?#]\S*)?$/i
const arxivDoi = /^(?:(?:https?:\/\/)?(?:dx\.)?doi\.org\/|doi\s*[:：]\s*)?10\.48550\/arxiv\.([^?#\s]+)(?:[?#]\S*)?$/i

/** 现代编号、旧分类编号、版本号以及 arXiv 的常用链接。 */
export function parseArxivId(input: string): { id: string; version?: string } | null {
  if (typeof input !== 'string' || input.length > 1024) return null
  let value = input.trim().replace(/[。．，,;；.]$/, '').trim().replace(/^arxiv\s*[:：]\s*/i, '')
  // PDF margin text can include an archive tag and the submission date.
  // Match the entire form, then apply the same ID and version checks below.
  const sidebar = /^(\S+)\s+\[([a-z][a-z.-]{0,39})\](?:\s+(\d{1,2})\s+([a-z]{3})\s+(\d{4}))?$/i.exec(value)
  if (sidebar) {
    if (!/^[a-z]+(?:[.-][a-z]+)*$/i.test(sidebar[2])) return null
    if (sidebar[3]) {
      const day = Number(sidebar[3]), month = months.indexOf(sidebar[4].toLowerCase()), year = Number(sidebar[5])
      if (year < 1991 || month < 0 || day < 1 || day > new Date(Date.UTC(year, month + 1, 0)).getUTCDate()) return null
    }
    value = sidebar[1]
  } else {
    const url = arxivPage.exec(value) ?? arxivDoi.exec(value)
    if (url) {
      // Two pasted links can run together after a page anchor or query.
      // Keep ordinary URL-valued parameters (e.g. ?ref=https://...).
      const suffix = value.search(/[?#]/)
      const extra = suffix < 0 ? undefined : /[^=?#&](https?:\/\/.+)$/i.exec(value.slice(suffix))?.[1]
      if (extra && (arxivPage.test(extra) || arxivDoi.test(extra))) return null
      value = url[1].replace(/\/$/, '').replace(/%2f/i, '/')
    }
    value = value.replace(/\.pdf$/i, '')
  }
  const match = /^([a-z][a-z.-]{0,39}\/\d{7}|\d{4}\.\d{4,5})(?:v([1-9]\d{0,4}))?$/i.exec(value)
  if (!match) return null
  const base = match[1]
  // These are record flags, never arXiv archives. parseRecordId strips
  // them before parsing the stored ID, including old subject/number IDs.
  if (/^(?:pdf|preview)-/i.test(base)) return null
  const month = Number(base.includes('/') ? base.split('/')[1].slice(2, 4) : base.slice(2, 4))
  if (month < 1 || month > 12) return null
  return { id: base.toLowerCase(), version: match[2] }
}

export function paperId(id: string, version?: string) {
  return version && !/v\d+$/i.test(id) ? id + 'v' + version : id
}

export function paperUrl(id: string) {
  return '/paper/' + encodeURIComponent(id)
}

export function parseRecordId(value: string) {
  const preview = value.startsWith('preview-')
  const format = preview ? value.slice(8) : value
  const preservePages = format.startsWith('pdf-')
  const index = preservePages ? format.slice(4) : format
  const parsed = parseArxivId(index)
  return parsed && paperId(parsed.id, parsed.version) === index ? { ...parsed, preview, preservePages } : null
}

export function recordId(arxiv: string, preview: boolean, preservePages: boolean) {
  return (preview ? 'preview-' : '') + (preservePages ? 'pdf-' : '') + arxiv
}
