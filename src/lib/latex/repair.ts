import type { CompileResult, Segment } from '../types'

/** Find individual failing translations by probing prefixes. Always retry the full suffix. */
export async function repairTranslations(rows: Segment[], compile: (probeOnly: boolean) => Promise<CompileResult>) {
  const unavailable = (result: CompileResult) =>
    !result.ok && (result.errors[0]?.kind === 'font-map' || result.errors[0]?.kind === 'disk-full')
  const candidates = rows.filter(s => s.status === 'done' && s.zhPayload && s.zhLatex !== s.origLatex)
  const backups = new Map(candidates.map(s => [s, s.zhLatex]))
  const excluded = new Set<Segment>()
  const finish = (result: CompileResult) => {
    for (const s of excluded) {
      s.status = 'fallback'
      s.error = '该段译文无法排版，PDF 中保留原文'
    }
    return result
  }
  const select = (rows: Segment[], count: number) => {
    rows.forEach((s, idx) => { s.zhLatex = idx < count ? backups.get(s) : s.origLatex })
  }
  try {
    select(candidates, 0)
    let result = await compile(true)
    if (!result.ok || !candidates.length) return { ...result, ok: false }
    while (excluded.size < 3) {
      const active = candidates.filter(s => !excluded.has(s))
      if (!active.length) break
      let good = 0
      let bad = active.length
      while (bad - good > 1) {
        const mid = Math.floor((good + bad) / 2)
        select(active, mid)
        const probe = await compile(true)
        if (unavailable(probe)) return probe
        if (probe.ok) good = mid
        else bad = mid
      }
      select(active, active.length)
      // When every tested prefix passed, the alleged failing final row
      // has never been tested. A missing font may now be available.
      if (bad === active.length) {
        result = await compile(false)
        if (unavailable(result)) return result
        if (result.ok) return finish(result)
      }
      const broken = active[bad - 1]
      excluded.add(broken)
      broken.zhLatex = broken.origLatex
      if (excluded.size === candidates.length) break
      result = await compile(false)
      if (unavailable(result)) return result
      if (result.ok) return finish(result)
    }
    return { ...result, ok: false, pdfPath: undefined }
  } finally {
    for (const [s, latex] of backups) if (s.status === 'done') s.zhLatex = latex
  }
}
