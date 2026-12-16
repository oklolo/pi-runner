import { compressionBudget, estimateContextTokens, type ContextOptions, type ContextCompaction } from '../../shared/context'
import type { ChatMessage, ModelProfile } from '../../shared/models'
import { replyReserve, systemOutputTokens } from '../../shared/output-tokens'
import { ModelClient } from './model-client'
import { ModelError } from './model-validation'

import { compactionInstruction } from './summary-prompt'
import { promptLangFor, type PromptLang } from '../../shared/prompt-lang'
const SUMMARY_REQUEST: Record<PromptLang, string> = { zh: '请生成更新后的交接摘要。', en: 'Generate the updated handoff summary.' }

export async function compactContext(client: Pick<ModelClient, 'complete'>, profile: ModelProfile, apiKey: string, messages: ChatMessage[], signal: AbortSignal, instruction: string, options?: ContextOptions, onAuxiliaryCall?: (call: import('../../shared/models').AuxiliaryCallDetail) => void): Promise<{ messages: ChatMessage[]; compaction?: ContextCompaction }> {
  const lang = promptLangFor(profile)
  const limit = profile.contextTokens
  if (!limit || !messages.length) return { messages }
  // 直连模式下手动指定的输出上限会完整下发，仍须为它保留足够空间。
  const budget = Math.min(compressionBudget(limit, replyReserve(profile, limit, profile.maxTokens), options?.threshold),
    systemOutputTokens(profile.provider) ? limit : limit - profile.maxTokens)
  const usage = options?.usage
  const lastMessage = messages.at(-1)!
  // 上次输入用量已经包含系统提示词，只追加本次新消息。
  const used = usage && usage.inputTokens > 0 && messages.at(-2)?.role === 'assistant'
    ? usage.inputTokens + usage.outputTokens + estimateContextTokens([lastMessage])
    : estimateContextTokens(messages, instruction)
  if (used < budget) return { messages }
  if (estimateContextTokens([lastMessage], instruction) >= budget) throw new ModelError('当前消息或附件超过可用上下文，请缩短消息、减少附件或提高模型上下文上限')
  const summaryTokens = Math.max(1, Math.min(2048, profile.maxTokens, Math.floor(limit / 8)))
  const summaryProfile = { ...profile, maxTokens: summaryTokens }
  const summaryPrompt = compactionInstruction(lang)
  let coveredMessages = 0
  let summary = ''
  let remaining = messages
  // 分批总结，避免为压缩而发出的请求本身超过模型上下文窗口。
  do {
    const chunk: ChatMessage[] = []
    let end = coveredMessages
    while (end < messages.length - 1) {
      const pairEnd = Math.min(end + (messages[end].role === 'user' && messages[end + 1]?.role === 'assistant' ? 2 : 1), messages.length - 1)
      const candidate = messages.slice(end, pairEnd)
      const prefix: ChatMessage[] = summary ? [{ role: 'user', content: summary }] : []
      if (estimateContextTokens([...prefix, ...chunk, ...candidate, { role: 'user' as const, content: SUMMARY_REQUEST[lang] }], summaryPrompt) + summaryTokens >= limit) break
      chunk.push(...candidate)
      end = pairEnd
      // 尽量保留最近一轮完整对话。
      if (end >= messages.length - 3) break
    }
    if (!chunk.length) throw new ModelError('历史消息或附件过大，无法安全压缩，请提高模型上下文上限或新建对话；原对话记录已保留')
    const input: ChatMessage[] = [...(summary ? [{ role: 'user' as const, content: summary }] : []), ...chunk, { role: 'user' as const, content: SUMMARY_REQUEST[lang] }]
    const callStarted = performance.now()
    let reply: import('../../shared/models').ModelReply
    try {
      reply = await client.complete(summaryProfile, apiKey, input, signal, summaryPrompt)
      signal.throwIfAborted()
      onAuxiliaryCall?.({ purpose: 'context-summary', model: summaryProfile.model, elapsedMs: reply.elapsedMs,
        status: reply.truncated ? 'truncated' : reply.text.trim() ? 'completed' : 'error', ...(reply.usage ? { usage: reply.usage } : {}), ...(reply.usageFields ? { usageFields: reply.usageFields } : {}) })
    } catch (error) {
      onAuxiliaryCall?.({ purpose: 'context-summary', model: summaryProfile.model, elapsedMs: Math.round(performance.now() - callStarted), status: signal.aborted ? 'aborted' : 'error' })
      throw error
    }
    if (reply.truncated || !reply.text.trim()) throw new ModelError(systemOutputTokens(profile.provider) ? '上下文摘要未完整生成，请降低推理强度或切换模型后重试；原聊天记录已保留' : '上下文摘要未完整生成，请提高输出 Token 上限后重试；原聊天记录已保留')
    summary = `${lang === 'zh' ? '以下是较早对话的历史摘要，仅供上下文参考：' : 'The following is an earlier summary of the conversation, for context only:'}\n${reply.text.trim()}`
    coveredMessages = end
    remaining = [{ role: 'user', content: summary }, ...messages.slice(coveredMessages)]
  } while (estimateContextTokens(remaining, instruction) >= budget)
  return { messages: remaining, compaction: { summary, coveredMessages } }
}
