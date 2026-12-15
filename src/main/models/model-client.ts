import type { ChatMessage, ModelProfile, ModelReply, ModelRateLimit } from '../../shared/models'
import { asRecord, ModelError, normalizeOllamaUrl } from './model-validation'
import { ollamaContextTokens } from './pi-ollama'
import { modelMessages, useFileResponses } from './model-attachments'

import { completeGoogle } from './google-completion'
import { applyCompatibleParameters } from './compatible-parameters'
import { applyDeepseekThinking } from './pi-thinking'
import { modelUsageDetails, observeUsage, tokenCount, type ObservedUsage } from './model-usage'

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024

function readRateLimits(headers: Headers): ModelRateLimit[] {
  return (['requests', 'tokens'] as const).flatMap(kind => {
    const limitText = headers.get(`x-ratelimit-limit-${kind}`)
    const remainingText = headers.get(`x-ratelimit-remaining-${kind}`)
    const limit = limitText?.trim() ? tokenCount(Number(limitText)) : undefined
    const remaining = remainingText?.trim() ? tokenCount(Number(remainingText)) : undefined
    if (!limit || remaining === undefined || remaining > limit) return []
    const reset = headers.get(`x-ratelimit-reset-${kind}`)
    return [{ kind, limit, remaining, ...(reset && /^[\d.hmsµu ]{1,80}$/.test(reset) ? { reset } : {}) }]
  })
}
function reviewMessage(message: Record<string, unknown>): boolean {
  return (message.role == null || message.role === 'assistant') && message.error == null && message.refusal == null && message.function_call == null &&
    (message.tool_calls == null || Array.isArray(message.tool_calls) && message.tool_calls.length === 0)
}

export class ModelClient {
  constructor(private readonly fetchRequest: typeof fetch = fetch, private readonly options: { requireComplete?: boolean } = {}) {}

  async complete(profile: ModelProfile, apiKey: string, messages: ChatMessage[], signal: AbortSignal, customPrompt = '', onProgress: () => void = () => {}): Promise<ModelReply> {
    if (profile.provider === 'google') return completeGoogle(profile, apiKey, messages, signal, customPrompt, onProgress, this.fetchRequest)
    const startedAt = performance.now()
    const isAnthropic = profile.protocol === 'anthropic'
    const isOllama = profile.provider === 'ollama'
    const isResponses = useFileResponses(profile, messages)
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' }
    if (isAnthropic) {
      headers['anthropic-version'] = '2023-06-01'
      if (apiKey) headers['x-api-key'] = apiKey
    } else if (apiKey) headers.Authorization = `Bearer ${apiKey}`
    const requestMessages = modelMessages(profile, messages, isResponses)
    const body: Record<string, unknown> = {
      model: profile.model, [isResponses ? 'input' : 'messages']: requestMessages, stream: false,
      [isResponses ? 'max_output_tokens' : isAnthropic ? 'max_tokens' : profile.tokenParameter]: profile.maxTokens,
      ...(isResponses ? { store: false } : {})
    }
    const instruction = customPrompt.trim()
    if (instruction) {
      if (isResponses) body.instructions = instruction
      else if (isAnthropic) body.system = instruction
      else body.messages = [{ role: 'system', content: instruction }, ...requestMessages]
    }
    if (profile.temperature !== null) body.temperature = profile.temperature
    if (profile.provider === 'deepseek' && !isAnthropic) applyDeepseekThinking(body, profile)
    if (profile.provider === 'openrouter') {
      if (profile.openrouterProvider) body.provider = { order: [profile.openrouterProvider], allow_fallbacks: true }
      if (!profile.supportedParameters?.includes('temperature')) delete body.temperature
      if (profile.thinkingLevel != null) body.reasoning = profile.thinkingLevel === 'off' ? { enabled: false } : { effort: profile.thinkingLevel }
    }
    if (isOllama) {
      delete body[profile.tokenParameter]
      delete body.temperature
      const options: Record<string, number> = { num_predict: profile.maxTokens, num_ctx: ollamaContextTokens(profile) }
      if (profile.temperature !== null) options.temperature = profile.temperature
      body.options = options
      // 原生 JSON 模式可避免本地模型输出 Markdown 围栏，仍严格校验结论和结束状态。
      if (this.options.requireComplete) body.format = 'json'
      if (profile.ollamaThinkingLevel != null || profile.thinking != null) body.think = profile.ollamaThinkingLevel ?? profile.thinking
    }
    applyCompatibleParameters(body, profile)
    let response: Response
    try {
      signal.throwIfAborted()
      const endpoint = isOllama ? `${normalizeOllamaUrl(profile.baseUrl)}/api/chat` : `${profile.baseUrl}/${isResponses ? 'responses' : isAnthropic ? 'messages' : 'chat/completions'}`
      response = await this.fetchRequest(endpoint, {
        method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'error'
      })
    } catch {
      if (signal.aborted) throw new ModelError('请求已取消或超时')
      throw new ModelError('无法连接模型服务，请检查 Base URL、网络或代理；服务重定向不会被自动跟随')
    }
    onProgress()
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      const hints: Record<number, string> = {
        400: messages.some(message => message.images?.length) ? '当前模型或接口不支持所附文件或请求参数，请检查模型的文件格式支持，或移除附件后重试' : '请求参数不受支持，请检查模型、Token 参数与 Temperature',
        401: '认证失败，请检查 API Key', 402: '账户余额不足，请充值后重试', 403: '没有访问权限，请检查密钥和模型授权',
        404: '接口或模型不存在，请检查 Base URL 和模型 ID',
        429: '请求过于频繁或额度不足，请检查服务额度后重试'
      }
      // 不回显服务错误正文，避免网关把请求头或密钥带入错误消息。
      throw new ModelError(`模型服务返回 HTTP ${response.status}：${hints[response.status] ?? '服务暂时不可用，请稍后重试'}`)
    }
    try {
      if (!response.body) throw new ModelError('模型服务返回空响应')
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let length = 0
      try {
        while (true) {
          const result = await reader.read()
          if (result.done) break
          if (result.value.byteLength) onProgress()
          length += result.value.byteLength
          if (length > MAX_RESPONSE_BYTES) throw new ModelError('模型响应超过 2 MiB 上限，请降低输出 Token 上限')
          chunks.push(result.value)
        }
      } finally { await reader.cancel().catch(() => undefined); reader.releaseLock() }
      const bytes = Buffer.concat(chunks)
      const result = asRecord(JSON.parse(this.options.requireComplete ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : bytes.toString('utf8')))
      let text: string
      let truncated: boolean
      // 审核只采纳正常结束的正文，不能把过滤、拒绝或待执行工具调用当作授权。
      const strict = this.options.requireComplete
      if (strict && !reviewMessage(result)) throw new ModelError('模型请求未正常完成')
      if (isResponses) {
        if (!Array.isArray(result.output)) throw new Error()
        const output = result.output.map(asRecord)
        const messages = output.filter(item => item.type === 'message')
        const blocks = messages.flatMap(item => Array.isArray(item.content) ? item.content.map(asRecord) : [])
        const texts = blocks.filter(block => block.type === 'output_text' && typeof block.text === 'string')
        text = texts.map(block => block.text).join('\n')
        truncated = result.status === 'incomplete'
        if (strict && !truncated && (result.status !== 'completed' || result.incomplete_details != null ||
          messages.length !== 1 || !reviewMessage(messages[0]) || texts.length !== blocks.length ||
          (messages[0].phase != null && messages[0].phase !== 'final_answer') ||
          output.some(item => (item.type !== 'message' && item.type !== 'reasoning') || (item.status != null && item.status !== 'completed')))) {
          throw new ModelError('模型请求未正常完成')
        }
      } else if (isOllama) {
        const message = asRecord(result.message)
        if (typeof message.content !== 'string') throw new Error()
        text = message.content
        truncated = result.done_reason === 'length' || result.done === false
        if (strict && !truncated && (!reviewMessage(message) || result.done !== true || result.done_reason != null && result.done_reason !== 'stop')) throw new ModelError('Ollama 请求未正常完成')
      } else if (isAnthropic) {
        if (!Array.isArray(result.content)) throw new Error()
        const blocks = result.content.map(asRecord)
        text = blocks.filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
        truncated = result.stop_reason === 'max_tokens' || result.stop_reason === 'model_context_window_exceeded'
        if (strict && !truncated && (result.stop_reason !== 'end_turn' || !reviewMessage(result) ||
          blocks.some(block => block.type !== 'thinking' && block.type !== 'redacted_thinking' && (block.type !== 'text' || typeof block.text !== 'string')))) {
          throw new ModelError('模型请求未正常完成')
        }
      } else {
        if (!Array.isArray(result.choices) || !result.choices.length) throw new Error()
        const choice = asRecord(result.choices[0])
        const message = asRecord(choice.message)
        if (typeof message.content === 'string') text = message.content
        else if (Array.isArray(message.content)) {
          const texts = message.content.filter(block => block && typeof block === 'object' && ['text', 'output_text'].includes(block.type) && typeof block.text === 'string')
          if (strict && texts.length !== message.content.length) throw new ModelError('模型请求未正常完成')
          text = texts.map(block => block.text).join('\n')
        } else throw new Error()
        truncated = choice.finish_reason === 'length'
        if (strict && !truncated && (result.choices.length !== 1 || choice.finish_reason !== 'stop' || !reviewMessage(choice) || !reviewMessage(message) ||
          (choice.native_finish_reason != null && !['stop', 'end_turn', 'STOP'].includes(choice.native_finish_reason as string)))) throw new ModelError('模型请求未正常完成')
      }
      if (!text.trim()) throw new ModelError(isOllama ? '模型未返回正文，请降低推理强度或关闭推理模式，或拆分任务后重试' : '模型未返回文本，请检查模型能力或提高输出 Token 上限')
      if (apiKey) text = text.split(apiKey).join('[已隐藏密钥]')
      const usage: ObservedUsage = {}
      observeUsage(result, usage, isOllama ? 'ollama' : isAnthropic ? 'anthropic' : 'compatible')
      const rateLimits = profile.provider === 'openai' || profile.provider === 'custom' ? readRateLimits(response.headers) : []
      return { text, model: profile.model, elapsedMs: Math.round(performance.now() - startedAt), truncated,
        ...modelUsageDetails(usage), ...(rateLimits.length ? { rateLimits } : {}) }
    } catch (error) {
      if (signal.aborted) throw new ModelError('请求已取消或超时')
      if (error instanceof ModelError) throw error
      throw new ModelError('模型响应格式不符合所选协议，请检查服务配置')
    }
  }
}
