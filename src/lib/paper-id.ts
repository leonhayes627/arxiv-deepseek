/** 现代编号、旧分类编号、版本号以及 arXiv 的常用链接。 */
export function parseArxivId(input: string): { id: string; version?: string } | null {
  if (typeof input !== 'string' || input.length > 1024) return null
  let value = input.trim().replace(/[。．，,;；.]$/, '').trim()
  if (/^arxiv\s*[:：]/i.test(value)) {
    value = value.replace(/^arxiv\s*[:：]\s*/i, '').replace(/\s+\[[a-z][a-z.-]{0,39}\]$/i, '')
  }
  const url = /^(?:https?:\/\/)?(?:www\.|export\.|browse\.|ar5iv\.labs\.)?arxiv\.org\/(?:abs|pdf|html|src|e-print)\/([^?#\s]+)(?:[?#]\S*)?$/i.exec(value)
  const doi = /^(?:(?:https?:\/\/)?(?:dx\.)?doi\.org\/|doi\s*[:：]\s*)?10\.48550\/arxiv\.([^?#\s]+)(?:[?#]\S*)?$/i.exec(value)
  if (url || doi) value = (url ?? doi)![1].replace(/\/$/, '').replace(/%2f/i, '/')
  value = value.replace(/\.pdf$/i, '')
  const match = /^([a-z][a-z.-]{0,39}\/\d{7}|\d{4}\.\d{4,5})(?:v([1-9]\d{0,4}))?$/i.exec(value)
  if (!match) return null
  const base = match[1]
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
