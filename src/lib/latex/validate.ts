/**
 * 全文结构校验：替代完整语法树的最低成本方案。
 *
 * 检查两类常见的结构问题：
 *   1. 花括号配对
 *   2. \begin{X} / \end{X} 配对
 * 校验时正确跳过注释、verbatim 族与转义字符 —— 否则会大量误报。
 */

import { activeSource, declarationReader } from './inputs'

export interface DocIssue {
  kind: 'brace' | 'env' | 'math'
  message: string
  line: number
}

export function validateDocument(source: string): DocIssue[] {
  const src = activeSource(source.replace(/\r\n/g, '\n'))
  const readDeclaration = declarationReader(src)
  const issues: DocIssue[] = []

  const lineOf = (idx: number) => {
    let n = 1
    for (let i = 0; i < idx && i < src.length; i++) if (src.charCodeAt(i) === 10) n++
    return n
  }

  let braceDepth = 0
  let braceAt = -1
  const envStack: Array<{ name: string; at: number }> = []

  let i = 0
  while (i < src.length && issues.length < 10) {
    const c = src[i]

    if (c === '\\') {
      // 转义字符（\$ \% \& \# \_ \{ \} \\）直接跳过两个字符
      const next = src[i + 1]
      if (next && /[\\$%&#_{}]/.test(next)) {
        i += 2
        continue
      }

      const m = /^\\([A-Za-z@]+)\*?/.exec(src.slice(i, i + 40))
      const name = m?.[1]
      if (!name) {
        i += 2
        continue
      }

      const end = readDeclaration(name, i + 1 + name.length)
      if (end !== undefined) {
        i = end
        continue
      }

      if (name === 'begin' || name === 'end') {
        // A literal control sequence (e.g. \in@{\begin}{#1}) has no argument here.
        // Searching forward for the next brace would eat unrelated groups.
        let open = i + 1 + name.length
        while (open < src.length && /\s/.test(src[open])) open++
        const close = src[open] === '{' ? src.indexOf('}', open) : -1
        if (open >= 0 && close > open) {
          const env = src.slice(open + 1, close).trim()
          if (name === 'begin') {
            envStack.push({ name: env, at: i })
          } else {
            const top = envStack[envStack.length - 1]
            if (!top) {
              issues.push({ kind: 'env', message: `多余的 \\end{${env}}`, line: lineOf(i) })
            } else if (top.name !== env) {
              issues.push({
                kind: 'env',
                message: `环境不匹配：\\begin{${top.name}} 被 \\end{${env}} 关闭`,
                line: lineOf(i),
              })
              envStack.pop()
            } else {
              envStack.pop()
            }
          }
          i = close + 1
          continue
        }
      }

      i += name.length + 1
      continue
    }

    if (c === '{') {
      braceDepth++
      if (braceDepth === 1) braceAt = i
    } else if (c === '}') {
      braceDepth--
      if (braceDepth < 0) {
        issues.push({ kind: 'brace', message: '多余的右花括号', line: lineOf(i) })
        braceDepth = 0
      }
    }
    i++
  }

  if (braceDepth > 0) {
    issues.push({ kind: 'brace', message: `有 ${braceDepth} 个左花括号未闭合`, line: lineOf(braceAt) })
  }
  for (const e of envStack) {
    issues.push({ kind: 'env', message: `\\begin{${e.name}} 未闭合`, line: lineOf(e.at) })
  }

  // 注：不做 $ 配对检查。数学环境的定界方式太多（\(\) \[\] $$ 与 \\$ 混用），
  // 静态统计误报率高，而真有问题时编译器一定会报，交给编译器判断更准。

  return issues.slice(0, 10)
}
