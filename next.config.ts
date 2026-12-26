import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  ...(process.env.ARXIV_DESKTOP_BUILD === '1' ? { output: 'standalone' as const } : {}),
  outputFileTracingRoot: process.cwd(),
  // 这些目录只存放本机运行数据或发布副本，不属于服务端构建依赖。
  outputFileTracingExcludes: {
    '/*': ['.cache/**/*', 'papers/**/*', 'release/**/*', '.env', '.env.*'],
  },
  // 编译流水线依赖 Node 原生能力（child_process / fs），不能走 edge runtime
  serverExternalPackages: ['tar', 'undici'],
  devIndicators: false,
  poweredByHeader: false,
}

export default nextConfig
