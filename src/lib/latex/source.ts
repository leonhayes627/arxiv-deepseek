import { isUtf8 } from 'node:buffer'

/**
 * The compiler, scanner and reader must agree on character offsets.
 * Keep UTF-8 and BOMs, except for double-encoded punctuation with C1 control bytes.
 * For legacy TeX prefer an explicit input encoding and recognize a common GBK quote
 * in otherwise ASCII IEEE biographies. Never edit the original file.
 */
export function decodeTex(bytes: Buffer): string {
  if (isUtf8(bytes)) {
    // Some submissions contain UTF-8 typographical quotes read once as
    // Latin-1 and then saved again as UTF-8. Only repair the exact C1
    // control sequences for dashes and quotes, never guess an encoding
    // for the surrounding prose, author names or graphics paths.
    return bytes.toString('utf8').replace(/\u00e2\u0080[\u0090-\u0095\u0098-\u009f]/g,
      s => Buffer.from(s, 'latin1').toString('utf8'))
  }
  const raw = bytes.toString('latin1')
  const head = raw.slice(0, 65536).replace(/%[^\r\n]*/g, '')
  const encoding = /\\(?:usepackage|RequirePackage)\s*\[\s*([\w-]+)\s*\]\s*\{inputenc\}/i.exec(head)?.[1].toLowerCase()
  const aliases = new Map([
    ['latin1', 'windows-1252'], ['ansinew', 'windows-1252'], ['cp1252', 'windows-1252'],
    ['latin9', 'iso-8859-15'], ['latin2', 'iso-8859-2'], ['cp1251', 'windows-1251'],
    ['gbk', 'gb18030'], ['gb18030', 'gb18030'], ['gb2312', 'gb18030'], ['big5', 'big5'],
  ])
  const gbk = /\\begin\s*\{CJK\*?\}\s*\{(?:GBK|GB|GB18030)\}/i.test(raw) || /[A-Z]\xA1\xAF\d\d/.test(raw)
  const label = aliases.get(encoding ?? '') ?? (gbk ? 'gb18030' : 'windows-1252')
  try {
    return new TextDecoder(label, { fatal: true }).decode(bytes)
  } catch {
    // Incomplete or mixed legacy input. Keep the bytes recoverable.
    return raw
  }
}
