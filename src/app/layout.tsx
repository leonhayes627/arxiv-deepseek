import type { Metadata } from 'next'
import Link from 'next/link'
import { getSettings } from '@/lib/settings'
import { SettingsButton, SettingsProvider } from '@/components/TranslationSettings'
import Icon from '@/components/Icon'
import 'katex/dist/katex.min.css'
import './globals.css'

export const dynamic = 'force-dynamic'
export const metadata: Metadata = {
  title: 'arXiv 译读 · 论文翻译',
  description: '翻译 arXiv 论文的 LaTeX 源码，生成中文 PDF 和逐段中英对照。',
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>
        <SettingsProvider initial={await getSettings()}>
          <header className="topbar">
            <div className="shell topbar-inner">
              <Link href="/" className="brand">
                <span className="brand-mark"><Icon name="book" size={21} /></span>
                <span>arXiv 译读</span>
              </Link>
              <SettingsButton />
            </div>
          </header>
          {children}
        </SettingsProvider>
      </body>
    </html>
  )
}
