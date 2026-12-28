import NewPaperForm from '@/components/NewPaperForm'
import PaperHistory from '@/components/PaperHistory'
import { listPaperHistory } from '@/lib/pipeline'
import { existsSync } from 'node:fs'
import { resolveBin } from '@/lib/latex/compile'

export const dynamic = 'force-dynamic'

function SignalPlot() {
  return (
    <svg className="signal-plot" viewBox="0 0 500 150" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="sweep">
          <stop stopColor="#618aff" stopOpacity="0" />
          <stop offset=".36" stopColor="#618aff" />
          <stop offset=".72" stopColor="#68dcca" />
          <stop offset="1" stopColor="#68dcca" stopOpacity="0" />
        </linearGradient>
      </defs>
      {Array.from({ length: 27 }, (_, i) =>
        <path key={i} d={`M0 ${82 + i} C95 ${72 + 1.8 * i} 125 ${14 + 4 * i} 211 ${80 + 1.8 * i} S322 ${2 + 4 * i} 373 ${35 + 2.6 * i} S455 ${117 - i * 1.8} 500 ${76 - i}`}
          stroke="url(#sweep)" strokeWidth={i % 6 === 0 ? 1.4 : 0.8} opacity={0.82 - i * 0.018} />)}
    </svg>
  )
}

export default async function HomePage() {
  const history = await listPaperHistory()
  const installed = (tool: string) => existsSync(resolveBin(tool))
  const tex = installed('xelatex') || installed('lualatex')
  const text = installed('pdftotext')
  const render = installed('pdftoppm')
  return (
    <main className="shell home">
      <section className="hero">
        <SignalPlot />
        <h1>翻译 arXiv 论文</h1>
        <p>生成中文 PDF 和逐段中英对照，保留公式、图表与引用。</p>
        {(!tex || !text || !render) && <div className="notice" role="status">
          {!tex && <div>未找到 LaTeX 编译器。试排和原版式 PDF 需要安装 MiKTeX 或 TeX Live。译文仍可逐段阅读和打印。</div>}
          {!text && <div>保留原页模式和正文检查需要 Poppler 的 pdftotext。</div>}
          {!render && <div>PDF 逐页渲染检查需要 Poppler 的 pdftoppm。</div>}
        </div>}
        <NewPaperForm />
      </section>
      <PaperHistory initial={history.papers} initialUnreadable={history.unreadable} initialUnavailable={history.unavailable} />
    </main>
  )
}
