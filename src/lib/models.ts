import type { TranslationSettings } from './types'

export const DEEPSEEK_MODELS = [
  { id: 'deepseek-flash', name: 'DeepSeek Flash' },
  { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
]
export const DEFAULT_DEEPSEEK_MODEL = DEEPSEEK_MODELS[0].id
export const DEFAULT_CONCURRENCY = 8

export function modelLabel(settings?: TranslationSettings) {
  if (!settings) return ''
  if (settings.provider !== 'deepseek') return '历史译本'
  return DEEPSEEK_MODELS.find(item => item.id === settings.model)?.name ?? settings.model
}
