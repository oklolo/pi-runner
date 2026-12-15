import type { ModelDescriptor, ModelProfile } from './models'

export const DEEPSEEK_BASE_URL = 'https://api.deepseek.com/v1'
export const DEEPSEEK_CONTEXT_TOKENS = 1_048_576
export const DEEPSEEK_MAX_OUTPUT_TOKENS = 393_216
export const DEEPSEEK_DEFAULT_OUTPUT_TOKENS = 65_536

// 官方定价页（2026-12-15）：版本号仅供展示，调用仍使用目录 ID。价格为高峰美元／百万 Token。
const flash = { version: 'DeepSeek-V4.1-Flash-1214', concurrency: 2500, vision: true, rates: { input: 0.3, output: 1.2, cacheRead: 0.006 } }
const pro = { version: 'DeepSeek-V4-Pro-0813', concurrency: 500, vision: false, rates: { input: 1.32, output: 3.96, cacheRead: 0.044 } }
export function deepseekSpec(id: string) {
  if (['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].includes(id)) return flash
  if (id === 'deepseek-v4-pro') return pro
  return undefined
}

/** 版本名与请求 ID 分离，保留旧别名以便区分同一版本的多个配置。 */
export function deepseekDisplayName(profile: ModelProfile, descriptor?: ModelDescriptor): string {
  if (profile.provider !== 'deepseek' || profile.baseUrl !== DEEPSEEK_BASE_URL) return profile.name
  const spec = deepseekSpec(profile.model)
  const version = descriptor?.name && descriptor.name !== profile.model ? descriptor.name : spec?.version
  if (spec === flash && profile.model !== 'deepseek-flash') return `${version} · ${profile.model}`
  return version ?? profile.name
}

/** 旧目录只有 ID 时，按官方 /models 示例补全已知型号。 */
export function deepseekModelInfo(id: string): Partial<ModelDescriptor> {
  const spec = deepseekSpec(id)
  if (!spec) return {}
  return { name: spec.version, capabilities: ['completion', 'tools', 'thinking', ...(spec.vision ? ['vision'] : [])],
    maxContextTokens: DEEPSEEK_CONTEXT_TOKENS, maxOutputTokens: DEEPSEEK_MAX_OUTPUT_TOKENS,
    thinking: { values: ['off', 'low', 'high', 'max'], default: 'high' } }
}

export function deepseekSupportsVision(profile: Pick<ModelProfile, 'model' | 'supportsVision'>): boolean {
  return profile.supportsVision ?? deepseekSpec(profile.model)?.vision ?? false
}

type ThinkingProfile = Pick<ModelProfile, 'thinkingLevel' | 'thinking'>
type DeepseekLevel = 'off' | 'low' | 'high' | 'max'

/** 旧版布尔推理开关保留原意；未设置时采用目录默认档位。 */
export function deepseekThinking(profile: ThinkingProfile, controls?: ModelDescriptor['thinking']): DeepseekLevel {
  const level = profile.thinkingLevel ?? (profile.thinking === false ? 'off' : null)
  if (level === 'off') return level
  if ((level === 'low' || level === 'high' || level === 'max') && (!controls || controls.values.includes(level))) return level
  const fallback = controls?.default
  return fallback === 'low' || fallback === 'max' ? fallback : 'high'
}

/** Chat Completions 的 max_tokens 默认值包含思考与正文，且不能超过用户设置的上下文。 */
export function deepseekDefaultOutput(profile: ThinkingProfile & Pick<ModelProfile, 'contextTokens'>, model?: ModelDescriptor | null): number {
  const level = deepseekThinking(profile, model?.thinking)
  const tokens = level === 'off' ? 8192 : level === 'max' ? 131072 : DEEPSEEK_DEFAULT_OUTPUT_TOKENS
  return Math.min(tokens, model?.maxOutputTokens ?? Infinity, model?.maxContextTokens ?? Infinity, profile.contextTokens ?? Infinity)
}
