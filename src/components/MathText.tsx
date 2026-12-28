'use client'

import { memo, useMemo } from 'react'
import { splitMath } from '../lib/latex/math-delimiters'
import { renderFormula } from '../lib/latex/render-math'
import { rememberDisplay } from './reader-print'

function renderMath(tex: string, display: boolean): string {
  try {
    return renderFormula(tex, display)
  } catch {
    return ''
  }
}

function MathText({ text }: { text: string }) {
  const pieces = useMemo(() => splitMath(text), [text])

  return (
    <>
      {pieces.map((p, idx) => {
        if (p.type === 'text') return <span key={idx}>{p.value}</span>
        const html = renderMath(p.value, p.display ?? false)
        if (!html) {
          return (
            <span key={idx} className="math-fail" title="阅读器无法解析此公式，请对照 PDF 查看。">
              <span>公式源码</span> <code>{p.value}</code>
            </span>
          )
        }
        return <span key={idx} ref={p.display ? node => rememberDisplay(node, p.value) : undefined}
          dangerouslySetInnerHTML={{ __html: html }} />
      })}
    </>
  )
}

export default memo(MathText)
