import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { compilerEnv, installedEngines, missingDependency, parseLog, resolveBin, runLatex, type TexEngine } from './compile'
import { injectChinese } from './preamble'
import { auditPdf } from './pdf-audit'
import type { LayoutSelfTest } from '../types'

// Only this fixed one-page document is compiled. No user input, paper,
// settings, key, external image or automatic package installation.
const fixture = String.raw`\documentclass{article}
\usepackage{amsmath,graphicx}
\begin{document}
\section*{中文排版自检}
这份样张用于核对中文字体、行间距和数学排版。
\begin{equation}
  \sum_{i=1}^{n} i = \frac{n(n+1)}{2}
\end{equation}
\begin{figure}[ht]
  \centering\fbox{\rule{0pt}{22pt}\rule{.38\linewidth}{2pt}}
  \caption{示例图形}
\end{figure}
\begin{table}[ht]
  \centering
  \caption{示例表格}
  \begin{tabular}{cc}
    项目 & 数量 \\
    样本 & 12 \\
  \end{tabular}
\end{table}
\end{document}`

const names = { xelatex: 'XeLaTeX', lualatex: 'LuaLaTeX' }
const error = (message: string): LayoutSelfTest => ({ status: 'error', message })

export function explainTestFailure(log: string, timedOut: boolean) {
  if (timedOut) return '试编译超时。请先完成 TeX 的首次初始化，再重新自检。'
  const errors = parseLog(log)
  if (errors[0]?.kind === 'font-map' || errors[0]?.kind === 'disk-full') return errors[0].message
  const missing = missingDependency(errors)
  if (missing) return '缺少或无法加载 ' + missing + '。请用 TeX 发行版的宏包管理器补齐依赖，更新后重新自检。'
  if (errors.some(e => e.kind === 'missing-font') || /fontspec error|ctex error|fontset .*unavailable/i.test(log)) {
    return '中文字体加载失败。请检查 ctex、fontspec 和 Fandol 字体包。Windows 也可安装简体中文补充字体后重新自检。'
  }
  return '中文样张编译失败。请更新 TeX 发行版及宏包，刷新格式文件后重试。'
}

async function verifyPage(engine: TexEngine, pdf: string, log: string): Promise<LayoutSelfTest> {
  const ready = names[engine] + ' 已生成中文样张。'
  const missing = ['pdftoppm', 'pdftotext'].filter(name => !existsSync(resolveBin(name)))
  if (missing.length) return { status: 'limited', message: ready + '未找到 ' + missing.join(' 和 ') + '，请补齐 Poppler 工具后重新自检。' }
  const report = await auditPdf(pdf, log)
  if (report.incomplete) return { status: 'limited', message: ready + report.incomplete }
  if (report.status !== 'pass' || report.pages !== 1 || report.boxes !== 2 ||
      report.rendered !== 1 || report.textPages !== 1) {
    const details = report.issues[0]?.kind === 'font' ? '请检查 ctex 和中文字体。' : '请检查 TeX 宏包与 Poppler 工具。'
    return { status: 'limited', message: ready + '样张未通过版面检查。' + details }
  }
  const bin = resolveBin('pdftotext')
  const result = await promisify(execFile)(bin, ['-enc', 'UTF-8', pdf, '-'], {
    cwd: path.dirname(pdf), windowsHide: true, env: compilerEnv(bin), timeout: 12000, maxBuffer: 65536,
  }).catch(() => null)
  const text = result?.stdout.replace(/\s+/g, '')
  if (!text || !['中文排版自检', '示例图形', '示例表格', '12'].every(part => text.includes(part))) {
    return { status: 'limited', message: ready + '未能完整读回中文和表格文字，请检查中文字体与 pdftotext。' }
  }
  return { status: 'pass', message: names[engine] + ' 已生成 1 页样张，中文、公式、图表和 PDF 读取检查通过。具体论文可再用“免费试排”检查。' }
}

async function probe(engine: TexEngine) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'arxiv-check-'))
  try {
    await fs.writeFile(path.join(dir, 'check.tex'), injectChinese(fixture).tex)
    const r = await runLatex(engine, dir, 'check.tex', { timeoutMs: 30000, enableInstaller: false })
    const log = await fs.readFile(path.join(dir, 'check.log'), 'utf8').catch(() => r.stdout)
    const pdf = path.join(dir, 'check.pdf')
    if (r.timedOut || r.code !== 0 || !existsSync(pdf)) return error(explainTestFailure(log + '\n' + r.stdout, r.timedOut))
    return await verifyPage(engine, pdf, log)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

async function testInstallation() {
  let first: LayoutSelfTest | undefined
  for (const engine of installedEngines()) {
    const result = await probe(engine).catch(() => error('试编译未完成。请检查临时目录的读写权限和磁盘空间。'))
    if (result.status !== 'error') return result
    first ??= result
  }
  return first ?? error('未找到 XeLaTeX 或 LuaLaTeX。请安装 MiKTeX 或 TeX Live 和中文宏包 ctex，然后重启软件。')
}

// Rapid clicks in multiple windows share the running check.
let running: Promise<LayoutSelfTest> | undefined
export function testLocalLayout() {
  running ??= testInstallation().finally(() => { running = undefined })
  return running
}
