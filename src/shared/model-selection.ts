import { compatibleThinking } from './compatible-thinking'
import { deepseekModelInfo, deepseekThinking } from './deepseek'
import { googleThinking } from './google'
import { PROVIDER_PRESETS, selectedModelThinking, THINKING_LEVEL_LABELS, type ModelDescriptor, type ModelProfile, type ModelSelection } from './models'

export function isModelSelection(value: unknown): value is ModelSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { id, provider, model, thinking } = value as ModelSelection
  return typeof id === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(id) && PROVIDER_PRESETS.some(item => item.id === provider)
    && typeof model === 'string' && Boolean(model.trim()) && model.length <= 200
    && (thinking === null || (provider === 'ollama'
      ? typeof thinking === 'boolean' || (typeof thinking === 'string' && Boolean(thinking.trim()) && thinking.length <= 80)
      : typeof thinking === 'string' && Object.hasOwn(THINKING_LEVEL_LABELS, thinking)))
}

/** 默认档位也要在点击发送时解析；兼容接口的 null 则表示不主动下发档位。 */
export function modelSelection(profile: ModelProfile, descriptor?: ModelDescriptor): ModelSelection {
  const { id, provider, model } = profile
  let thinking: ModelSelection['thinking'] = null
  if (provider === 'deepseek') thinking = deepseekThinking(profile, descriptor?.thinking ?? deepseekModelInfo(model).thinking)
  else if (provider === 'google') thinking = selectedModelThinking(profile, googleThinking(model))
  else if (provider === 'custom') thinking = selectedModelThinking(profile, compatibleThinking(model, descriptor))
  else if (provider === 'ollama' && !descriptor?.thinking) thinking = profile.ollamaThinkingLevel ?? profile.thinking ?? null
  else if (provider === 'chatgpt' && !descriptor?.thinking) thinking = profile.thinkingLevel ?? (profile.thinking === false ? 'off' : null)
  else if (['ollama', 'chatgpt', 'claude-subscription', 'openrouter'].includes(provider)) thinking = selectedModelThinking(profile, descriptor?.thinking)
  return { id, provider, model, thinking }
}

export function matchesSelection(profile: ModelProfile, selection: ModelSelection): boolean {
  return profile.id === selection.id && profile.provider === selection.provider && profile.model === selection.model
}

export function withModelThinking<T extends ModelProfile>(profile: T, value: ModelSelection['thinking']): T {
  if (profile.provider === 'ollama') return { ...profile, thinking: typeof value === 'boolean' ? value : null, ollamaThinkingLevel: typeof value === 'string' ? value : null }
  const compatible = profile.provider === 'custom' && profile.protocol === 'openai-compatible'
  if (!compatible && !['chatgpt', 'claude-subscription', 'google', 'deepseek', 'openrouter'].includes(profile.provider)) return profile
  return { ...profile, thinkingLevel: typeof value === 'string' ? value as ModelProfile['thinkingLevel'] : null, thinking: null, ollamaThinkingLevel: null }
}
