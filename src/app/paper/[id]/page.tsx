import Link from 'next/link'
import PaperView from '@/components/PaperView'
import { getState } from '@/lib/pipeline'

export const dynamic = 'force-dynamic'

export default async function PaperPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  let initial
  try { initial = await getState(id) }
  catch {
    return <main className="shell"><p className="empty">本地论文记录损坏或与编号不符。已保留原文件。<Link href="/">返回翻译记录</Link></p></main>
  }
  if (!initial) return <main className="shell"><p className="empty">没有找到这篇论文。<Link href="/">返回翻译记录</Link></p></main>
  return <PaperView key={id} initial={initial} />
}
