import type { LayoutReport } from '@/lib/types'
import Icon from './Icon'

export default function LayoutCheck({ report, pdf }: { report: LayoutReport; pdf: string }) {
  // A legacy summary without its issue list must not hide a usable PDF.
  const issues = Array.isArray(report.issues) ? report.issues.filter(row => typeof row?.message === 'string') : []
  const missing = !Array.isArray(report.issues) || issues.length !== report.issues.length
  const clean = report.status === 'pass' && !missing
  const validPage = (page: number) => Number.isInteger(page) && page > 0 && page <= report.pages
  const pages = (list?: number[]) => Array.isArray(list) ? [...new Set(list.filter(validPage))] : []
  const labels = pages(report.labelOverlapPages)
  const figures = pages(report.figurePages)
  const heading = clean ? '自动排版检查通过' :
    report.status === 'partial' || missing ? '排版检查未完成' : '排版需要复核'
  return <details className={'layout-check' + (clean ? ' clear' : '')} open={!clean || labels.length > 0}>
    <summary>
      <span className="layout-status">
        <Icon name={clean ? 'check' : 'search'} size={16} />
        {heading}
      </span>
      <span>
        {report.rendered === report.pages && report.pages > 0 ? '已检查 ' + report.pages + ' 页' :
          '已渲染 ' + (report.rendered ?? 0) + (report.pages ? ' / ' + report.pages : '') + ' 页'}
        {report.boxes > 0 && ' · 已定位 ' + report.boxes + ' 个图表区域'}
        {report.issueCount > 0 && ' · ' + report.issueCount + ' 项待复核'}
        {labels.length > 0 && ' · ' + labels.length + ' 页图内文字建议核对'}
      </span>
    </summary>
    {report.incomplete && <p>{report.incomplete}</p>}
    {missing && <p>旧版排版记录不完整。可免费重新编译以更新检查结果。</p>}
    {issues.length > 0 && <ul>
      {issues.map((row, i) => <li key={i}>
        {row.page !== undefined && validPage(row.page) && <a href={pdf + '#page=' + row.page + '&view=FitH'} target="_blank" rel="noreferrer">
          第 {row.page} 页 <Icon name="external" size={13} />
        </a>}
        {!row.page && row.line && <span>编译源文件第 {row.line} 行</span>}
        {row.message}
      </li>)}
    </ul>}
    {report.issueCount > issues.length && issues.length > 0 && <p>已列出前 {issues.length} 项。</p>}
    {labels.length > 0 && <div className="artwork-note">
      <nav className="layout-pages" aria-label="图内文字核对">
        <span>图内英文标签可能重叠</span>
        {labels.map(page => <a key={page} href={pdf + '#page=' + page + '&view=FitH'}
          title={'查看第 ' + page + ' 页'} target="_blank" rel="noreferrer"
          aria-label={'核对第 ' + page + ' 页的图内文字'}>{page}</a>)}
      </nav>
      <p>点击页码可放大查看。图内标签由作者绘制，程序保留原图，建议与英文原版核对。</p>
    </div>}
    {figures.length > 0 && <nav className="layout-pages" aria-label="图表所在页">
      <span>图表所在页</span>
      {figures.map(page => <a key={page} href={pdf + '#page=' + page + '&view=FitH'}
        title={'在新标签页打开第 ' + page + ' 页'} target="_blank" rel="noreferrer"
        aria-label={'查看第 ' + page + ' 页的图表'}>{page}</a>)}
    </nav>}
    <p>检查范围包括页边裁切、空白页、图表越界和重叠，以及编译器报告的溢出与缺字。{report.textPages ? `已检查 ${report.textPages} 页的中文行间距。` : ''}图内细节、公式含义和阅读顺序仍需人工核对。</p>
  </details>
}
