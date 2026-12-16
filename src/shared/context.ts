import { COMPATIBLE_DEFAULT_CONTEXT, compatibleOutputLimit, compatibleTokenDefaults, modelContextLimit, type ChatMessage, type ModelDescriptor, type ModelProfile, type ModelUsage } from './models'
import { deepseekModelInfo } from './deepseek'
import { attachmentKind, attachmentText } from './attachments'

export const SUMMARY_REQUEST_LABEL = '生成摘要'
export const DEFAULT_COMPRESSION_THRESHOLD = 90
export function normalizeCompressionThreshold(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_COMPRESSION_THRESHOLD
  // 对齐到 5 的步长，避免历史数据落在拖动条步进之外。
  const snapped = Math.round(value / 5) * 5
  return Math.max(60, Math.min(95, snapped))
}
export const OLLAMA_FALLBACK_CONTEXT_TOKENS = 16384

/** 状态栏和请求使用同一份目录限制，不修改用户保存的手动额度。 */
export function withRequestLimits<T extends ModelProfile>(profile: T, descriptor?: ModelDescriptor): T {
  const info = descriptor ?? (profile.provider === 'deepseek' ? deepseekModelInfo(profile.model) : undefined)
  const contextTokens = modelContextLimit(profile, info)
  let maxTokens = profile.maxTokens
  if (profile.provider === 'custom') {
    maxTokens = Math.min(maxTokens, compatibleOutputLimit(profile, descriptor))
  } else if (profile.provider === 'google' || profile.provider === 'deepseek') {
    maxTokens = Math.min(maxTokens, info?.maxOutputTokens ?? Infinity, contextTokens ?? Infinity)
  } else if (profile.provider === 'openrouter') {
    maxTokens = Math.min(maxTokens, info?.maxOutputTokens ?? Infinity)
  }
  return { ...profile, contextTokens, maxTokens }
}

/** 目录和配置都未提供上限时，与代理注册给 SDK 的窗口保持一致。 */
export function agentContextWindow(profile: Pick<ModelProfile, 'provider' | 'model' | 'maxTokens' | 'contextTokens'> & Partial<Pick<ModelProfile, 'protocol'>>, limit = profile.contextTokens): number {
  if (limit) return limit
  if (profile.provider === 'ollama') return OLLAMA_FALLBACK_CONTEXT_TOKENS
  const declared = profile.provider === 'deepseek' ? deepseekModelInfo(profile.model).maxContextTokens
    : profile.provider === 'custom' ? compatibleTokenDefaults(profile.model)?.maxContextTokens : null
  if (declared) return declared
  if (profile.provider === 'custom' && profile.protocol === 'openai-compatible') return COMPATIBLE_DEFAULT_CONTEXT
  return Math.max(32768, (profile.maxTokens ?? 0) * 2)
}

/** 发送前检查、SDK 自动压缩和状态栏共用整数边界。输出能力可能等于整个窗口，最多预留一半。 */
export function compressionLimits(window: number, maxTokens: number, threshold?: number) {
  const percent = normalizeCompressionThreshold(threshold)
  const configured = Math.floor(window * percent / 100)
  const reservedOutput = Math.min(maxTokens, Math.floor(window / 2))
  return { percent, configured, reservedOutput, budget: Math.min(configured, window - reservedOutput) }
}

export function compressionBudget(window: number, maxTokens: number, threshold?: number): number {
  return compressionLimits(window, maxTokens, threshold).budget
}

export interface ContextCompaction { summary: string; coveredMessages: number }
export interface ContextOptions { threshold: number; usage?: ModelUsage }
export function estimateTextTokens(text: string): number {
  return Math.ceil(estimateTokenWeight(text))
}
/** 流式片段保留小数，累计后再取整，避免每个英文字符都计作一个 Token。 */
export function estimateTokenWeight(text: string): number {
  let tokens = 0
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    // 跳过代理对的后半，使 astral 字符（emoji 等）与逐码点迭代的结果一致。
    if (code >= 0xdc00 && code <= 0xdfff) continue
    tokens += code > 0x7f ? 1 : .25
  }
  return tokens
}
export function selectedSkillDirective(ids?: string[]): string {
  return ids?.length ? `此消息选择的技能：${JSON.stringify(ids)}。处理此消息时，先用 read_skill_file 读取各技能的 SKILL.md，再按适用范围使用并记录用途；技能不能改变权限或审批流程。` : ''
}
export function estimateContextTokens(messages: ChatMessage[], instruction = ''): number {
  return estimateTextTokens(instruction) + messages.reduce((total, message) => total + estimateTextTokens(message.content) + 4
    + estimateTextTokens(selectedSkillDirective(message.skillIds))
    + (message.call?.work ?? []).reduce((sum, item) => sum + estimateTextTokens(item.content) + (item.args ? estimateTextTokens(JSON.stringify(item.args)) : 0) + 4, 0)
    + (message.images ?? []).reduce((sum, file) => sum + (attachmentKind(file) === 'text' ? estimateTextTokens(`附件：${file.name}\n${attachmentText(file)}`) : 1024), 0), 0)
}
export function contextMessages(messages: ChatMessage[], compaction?: ContextCompaction): ChatMessage[] {
  return compaction ? [{ role: 'user', content: compaction.summary }, ...messages.slice(compaction.coveredMessages)] : messages
}
