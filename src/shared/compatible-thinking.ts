import type { ModelDescriptor, ModelProfile } from './models'

type Level = NonNullable<ModelProfile['thinkingLevel']>
const levels: Level[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const standard: Level[] = ['low', 'medium', 'high']
const extended: Level[] = [...standard, 'xhigh', 'max']

function levelOf(value: unknown): Level | undefined {
  const level = value === 'none' ? 'off' : value
  return levels.find(item => item === level)
}

/** 只接收可以保存、下发的档位；明确返回空列表时不按型号补齐。 */
export function parseCompatibleThinking(item: Record<string, unknown>): ModelDescriptor['thinking'] {
  const reasoning = item.reasoning as Record<string, unknown> | undefined
  const thinking = item.thinking as Record<string, unknown> | undefined
  const raw = item.supported_reasoning_levels ?? item.supported_reasoning_efforts ?? reasoning?.supported_efforts ?? thinking?.values
  if (!Array.isArray(raw)) return undefined
  const declared = new Set(raw.map(value => levelOf(typeof value === 'string' ? value : value?.effort)))
  if (reasoning?.mandatory === false) declared.add('off')
  const values = levels.filter(level => declared.has(level))
  const preferred = levelOf(item.default_reasoning_level ?? item.default_reasoning_effort ?? reasoning?.default_effort ?? thinking?.default)
  return { values, ...(preferred && values.includes(preferred) ? { default: preferred } : {}) }
}

/** 兼容目录通常只有 ID。手填、旧目录与新目录共用同一组精确型号兜底。 */
export function compatibleThinking(id: string, model?: ModelDescriptor): ModelDescriptor['thinking'] {
  if (model?.thinking) return model.thinking
  const name = id.toLowerCase().replace(/^openai\//, '')
  if (['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.6-cyber'].includes(name)) return { values: [...extended] }
  if (['gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'].includes(name)) return { values: ['off', ...extended] }
  if (['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.3-codex', 'gpt-5.2'].includes(name)) return { values: ['off', ...standard, 'xhigh'] }
  if (['gpt-5.5-pro', 'gpt-5.4-pro', 'gpt-5.2-pro'].includes(name)) return { values: ['medium', 'high', 'xhigh'] }
  if (name === 'gpt-5.1') return { values: ['off', ...standard] }
  if (['gpt-5', 'gpt-5-mini', 'gpt-5-nano'].includes(name)) return { values: ['minimal', ...standard] }
  if (['o1', 'o1-pro', 'o3', 'o3-mini', 'o3-pro', 'o4-mini'].includes(name) || model?.supportedParameters?.some(key => ['reasoning_effort', 'reasoning.effort', 'reasoning'].includes(key))) return { values: [...standard] }
  // 自定义别名可能没有任何目录信息。允许手动指定，但不把可选项当作已确认的模型能力。
  return id.trim() ? { values: [...levels], manualOnly: true } : undefined
}
