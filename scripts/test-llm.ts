// 默认只查询模型列表。显式传入 --translate 时才调用模型翻译一小段。
import { existsSync } from 'node:fs'

async function main() {
  if (existsSync('.env.local')) process.loadEnvFile('.env.local')
  const { getDeepSeekKey, getSettings } = await import('../src/lib/settings')
  const { testDeepSeek, deepSeekCompletion } = await import('../src/lib/deepseek')
  const { DEFAULT_DEEPSEEK_MODEL } = await import('../src/lib/models')
  const { translateOne } = await import('../src/lib/translate')
  const settings = await getSettings()
  const model = settings.provider === 'deepseek' ? settings.model : DEFAULT_DEEPSEEK_MODEL
  const key = await getDeepSeekKey()
  const signal = new AbortController().signal
  await testDeepSeek(key, model, signal)
  console.log('连接成功，账户可用模型', model)
  if (!process.argv.includes('--translate')) return
  const result = await translateOne({
    id: 1, start: 0, end: 0, file: 'test.tex', kind: 'para', line: 1, status: 'pending', attempts: 0,
    payload: 'We evaluate the method on 12 samples using the metric ⟦0⟧.',
    tokens: [{ kind: 'math', raw: '$x$', display: '$x$' }],
  }, {}, deepSeekCompletion(key, model), signal)
  if (!result.ok) throw new Error(result.reason)
  console.log(result.text)
}
void main().catch(error => { console.error(error.message); process.exitCode = 1 })
