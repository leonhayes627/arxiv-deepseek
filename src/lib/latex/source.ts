import { isUtf8 } from 'node:buffer'
import { activeSource } from './inputs'

// In a classic Mac file starting with a comment, looking only for LF
// hides the entire file. Change only this previously invisible case and
// keep the exact character count. Never normalize mixed or CRLF input.
function recoverLineBreaks(text: string) {
  return !text.includes('\n') && text.includes('\r') && /^[\ufeff \t\r]*%/.test(text)
    ? text.replace(/\r/g, '\n') : text
}

/** Only a file expected to contain previously saved paragraphs is checked.
 * A blank template elsewhere in the project is valid. Keep all commands,
 * including a literal \% after a comment, as evidence of remaining content. */
export function missingChapter(text?: string) {
  const first = text?.trimStart()
  return !first || (first.startsWith('%') && !first.replace(/%[^\r\n]*/g, '').trim())
}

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
    return recoverLineBreaks(bytes.toString('utf8').replace(/\u00e2\u0080[\u0090-\u0095\u0098-\u009f]/g,
      s => Buffer.from(s, 'latin1').toString('utf8')))
  }
  // Only a complete BOM selects UTF-16. Preserve the leading U+FEFF just
  // as for UTF-8, and never guess from alternating NULs or consume UTF-32.
  if (bytes.length >= 2 && bytes.length % 2 === 0) {
    const bom = bytes.readUInt16BE()
    if (bom === 0xfeff || bom === 0xfffe) {
      try {
        const text = new TextDecoder(bom === 0xfeff ? 'utf-16be' : 'utf-16le',
          { fatal: true, ignoreBOM: true }).decode(bytes)
        if (!text.includes('\0')) return recoverLineBreaks(text)
      } catch { /* Invalid surrogates: retain the original byte sequence below. */ }
    }
  }
  const raw = recoverLineBreaks(bytes.toString('latin1'))
  // A commented encoding declaration or a code example is not an
  // instruction to reinterpret every author name in the submission.
  const head = activeSource(raw.slice(0, 65536))
  const encoding = /\\(?:usepackage|RequirePackage)\s*\[\s*([\w-]+)\s*\]\s*\{\s*inputenc\s*\}/i.exec(head)?.[1].toLowerCase()
  const aliases = new Map([
    ['latin1', 'windows-1252'], ['ansinew', 'windows-1252'], ['cp1252', 'windows-1252'],
    ['latin9', 'iso-8859-15'], ['latin2', 'iso-8859-2'], ['cp1251', 'windows-1251'],
    ['cp1250', 'windows-1250'], ['latin5', 'windows-1254'], ['koi8-r', 'koi8-r'], ['applemac', 'macintosh'],
    ['gbk', 'gb18030'], ['gb18030', 'gb18030'], ['gb2312', 'gb18030'], ['big5', 'big5'],
  ])
  const suggestsGbk = (s: string) => /\\begin\s*\{CJK\*?\}\s*\{(?:GBK|GB|GB18030)\}/i.test(s) || /[A-Z]\xA1\xAF\d\d/.test(s)
  const gbk = suggestsGbk(raw) && suggestsGbk(raw.length <= head.length ? head : activeSource(raw))
  const label = aliases.get(encoding ?? '') ?? (gbk ? 'gb18030' : 'windows-1252')
  try {
    return recoverLineBreaks(new TextDecoder(label, { fatal: true }).decode(bytes))
  } catch {
    // Incomplete or mixed legacy input. Keep the bytes recoverable.
    return raw
  }
}
