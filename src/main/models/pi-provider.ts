import { claudeSubscription } from './claude-subscription-service'
import { InMemoryCredentialStore, type Api, type Model, type SimpleStreamOptions, type TranscriptContext } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'
import { googleGenerativeAIApi } from '@earendil-works/pi-ai/api/google-generative-ai.lazy'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { ModelProfile, ModelRateLimit } from '../../shared/models'
import type { PiAttachments } from './pi-attachments'
import { ollamaFetch, type OllamaCallInfo } from './pi-ollama'
import { agentContextWindow } from '../../shared/context'
import { modelStream, type ModelRetry } from './model-retry'
import type { ChatgptService } from './chatgpt-service'
import { ModelError } from './model-validation'
import { applyCompatibleParameters } from './compatible-parameters'
import { googleTransport } from './google-transport'
import { googleFetchInjectionWorks } from './google-fetch-support'
import { googleThinking } from '../../shared/google'
import { deepseekSupportsVision, deepseekThinking } from '../../shared/deepseek'
import { applyDeepseekThinking } from './pi-thinking'
import { AnthropicCacheBoundary, cacheFingerprint, normalizeResponsesCacheUsage } from './pi-cache'
import { observeUsage, type ObservedUsage } from './model-usage'

export async function createPiProvider(profile: ModelProfile, apiKey: string, attachments: PiAttachments, responses: boolean, onLimits: (limits: ModelRateLimit[]) => void, fetchRequest: typeof fetch = fetch, chatgpt?: ChatgptService, onModelRequestActive: (active: boolean) => void = () => {}, retry?: ModelRetry, onCacheInfo: (info: { usage?: ObservedUsage; fingerprint?: ReturnType<typeof cacheFingerprint>; upstream?: string; boundary?: { signature: string; index: number } }) => void = () => {}, previousBoundary?: { signature: string; index: number }, cwd?: string) {
  if (profile.provider === 'claude-subscription') return claudeSubscription.createProvider(profile, attachments, onModelRequestActive, cwd, usage => onCacheInfo({ usage }), retry)
  if (profile.provider === 'custom') responses = profile.protocol === 'openai-compatible' && profile.compatibleApi === 'responses'
  if (profile.provider === 'chatgpt') {
    if (!chatgpt) throw new ModelError('ChatGPT 订阅服务尚未初始化，请重启应用')
    return chatgpt.createProvider(profile, attachments, onModelRequestActive, onCacheInfo, retry)
  }
  if (profile.provider === 'google' && !googleFetchInjectionWorks()) throw new ModelError('Google SDK 的网络注入未生效（@google/genai 补丁丢失）。请在项目目录重新运行 pnpm install 后重启应用')
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false })
  const provider = `pi-runner-${profile.id}`
  const googleControls = profile.provider === 'google' ? googleThinking(profile.model) : undefined
  const compatibleLevel = profile.provider === 'custom' && profile.protocol === 'openai-compatible' ? profile.thinkingLevel : undefined
  const thinkingLevel = profile.provider === 'google' ? (profile.thinkingLevel != null && googleControls?.values.includes(profile.thinkingLevel) ? profile.thinkingLevel : googleControls?.default as ModelProfile['thinkingLevel']) ?? 'off' : compatibleLevel
  const deepseek = profile.provider === 'deepseek'
  const reasoning = profile.provider === 'google' ? Boolean(googleControls)
    : profile.provider === 'openrouter' ? profile.supportedParameters?.includes('reasoning') === true || (profile.thinkingLevel != null && profile.thinkingLevel !== 'off')
    : compatibleLevel != null ? compatibleLevel !== 'off' : deepseek || profile.thinking === true
  const api = profile.provider === 'google' ? 'google-generative-ai' : profile.protocol === 'anthropic' ? 'anthropic-messages' : responses ? 'openai-responses' : 'openai-completions'
  const implementation = api === 'google-generative-ai' ? googleGenerativeAIApi() : api === 'anthropic-messages' ? anthropicMessagesApi() : responses ? openAIResponsesApi() : openAICompletionsApi()
  const securedFetch: typeof fetch = (url, init) => {
    const headers = new Headers(init?.headers)
    if (!apiKey) { headers.delete('authorization'); headers.delete('x-api-key') }
    return (profile.provider === 'google' ? googleTransport(fetchRequest, undefined, !retry) : fetchRequest)(url, { ...init, headers, redirect: 'error' })
  }
  // 本地窗口与下发的 num_ctx 保持一致，避免应用按 32K 估算而 Ollama 只给了默认的 4K。
  let ollamaCall: OllamaCallInfo | undefined
  const contextWindow = agentContextWindow(profile)
  runtime.registerProvider(provider, {
    api, baseUrl: profile.baseUrl, apiKey: apiKey || 'pi-runner-local',
    models: [{ id: profile.model, name: profile.name, input: deepseek && !deepseekSupportsVision(profile) ? ['text'] : ['text', 'image'], reasoning,
      contextWindow, maxTokens: profile.maxTokens,
      ...(googleControls ? { thinkingLevelMap: Object.fromEntries(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map(level => [level, googleControls.values.includes(level) ? level : null])) } : {}),
      ...(compatibleLevel ? { thinkingLevelMap: { [compatibleLevel]: compatibleLevel === 'off' ? 'none' : compatibleLevel } } : {}),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      ...(api === 'openai-completions' ? { compat: { maxTokensField: deepseek ? 'max_tokens' as const : profile.tokenParameter, supportsDeveloperRole: profile.provider === 'openai', supportsStore: false, supportsReasoningEffort: deepseek || profile.provider === 'openai' || profile.provider === 'openrouter' || compatibleLevel != null, ...(deepseek ? { thinkingFormat: 'deepseek' as const, requiresReasoningContentOnAssistantMessages: true } : {}), ...(profile.provider === 'openrouter' ? { thinkingFormat: 'openrouter' as const, ...(profile.model.startsWith('anthropic/') ? { cacheControlFormat: 'anthropic' as const } : {}) } : {}) } } : {}) }],
    streamSimple: (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => modelStream(model, apiKey, options?.signal, onModelRequestActive, retry, attempt => {
      const usage: ObservedUsage = {}
      // 失败尝试不能推进缓存断点，否则重发同一请求时会丢失历史断点。
      const boundary = new AnthropicCacheBoundary(previousBoundary)
      attempt.onSuccess = () => { previousBoundary = boundary.snapshot() }
      ollamaCall = undefined
      return implementation.streamSimple(model, context, {
      ...options, ...(options?.cacheRetention !== 'none' && profile.cacheRetention === 'long' && ((profile.provider === 'anthropic' && profile.protocol === 'anthropic' && new URL(profile.baseUrl).hostname === 'api.anthropic.com') || (profile.provider === 'openai' && new URL(profile.baseUrl).hostname === 'api.openai.com')) ? { cacheRetention: 'long' as const } : {}), apiKey: apiKey || 'pi-runner-local', maxTokens: Math.min(options?.maxTokens ?? profile.maxTokens, profile.maxTokens),
      signal: attempt.signal,
      ...(profile.temperature !== null ? { temperature: profile.temperature } : {}),
      // SDK 将 0 视为立即超时；对话空闲超时和重试统一由 modelStream 控制。
      timeoutMs: 2_147_483_647,
      maxRetries: 0,
      fetch: async (url, init) => {
        attempt.signal.throwIfAborted()
        const send = profile.provider === 'ollama' ? ollamaFetch(profile, securedFetch, info => { if (!attempt.signal.aborted) ollamaCall = info }) : securedFetch
        const response = await send(url, { ...init, signal: attempt.fetchSignal(init?.signal) })
        await attempt.response(response)
        return response
      },
      onPayload: async (payload, target) => {
        const modified = await options?.onPayload?.(payload, target) ?? payload
        attempt.signal.throwIfAborted()
        const body = attachments.replacePayload(modified, profile.provider === 'ollama' ? { ...profile, provider: 'custom' } : profile, responses) as Record<string, unknown>
        if (profile.provider === 'google') {
          // 目录里存在但官方未声明思考能力的型号：不发送任何 thinkingConfig，让服务端用默认行为。
          if (!googleControls) delete (body.config as Record<string, unknown> | undefined)?.thinkingConfig
          const config = body.config as { thinkingConfig?: { thinkingBudget?: number } } | undefined
          const budget = config?.thinkingConfig?.thinkingBudget
          // Gemini 2.5 的思考预算包含在输出总额度中，为正文保留空间。
          if (config?.thinkingConfig && budget != null && budget > 0) config.thinkingConfig.thinkingBudget = Math.min(budget, Math.max(128, profile.maxTokens - 256))
          if (Buffer.byteLength(JSON.stringify(body)) > 19_000_000) throw new ModelError('Google 内联请求接近 20 MB 上限，请减少附件或压缩文件后重试')
        }
        if (profile.protocol === 'anthropic' && options?.cacheRetention !== 'none') boundary.apply(body)
        if (options?.cacheRetention !== 'none') onCacheInfo({ fingerprint: cacheFingerprint(body), ...(profile.protocol === 'anthropic' && boundary.snapshot() ? { boundary: boundary.snapshot() } : {}) })
        if (responses) body.store = false
        if (profile.temperature === null) delete body.temperature
        if (deepseek && api === 'openai-completions') applyDeepseekThinking(body, profile)
        if (profile.provider === 'openrouter') {
          if (profile.openrouterProvider) body.provider = { order: [profile.openrouterProvider], allow_fallbacks: true }
          if (!profile.supportedParameters?.includes('temperature')) delete body.temperature
          delete body.reasoning_effort
          if (profile.thinkingLevel != null) body.reasoning = profile.thinkingLevel === 'off' ? { enabled: false } : { effort: profile.thinkingLevel, exclude: false }
          else if (body.reasoning && typeof body.reasoning === 'object') body.reasoning = { ...body.reasoning, exclude: false }
        }
        applyCompatibleParameters(body, profile)
        return body
      },
      onProviderStreamEvent: async (event, target) => {
        attempt.signal.throwIfAborted()
        attempt.progress(event)
        if (api === 'openai-responses') normalizeResponsesCacheUsage(event)
        observeUsage(event, usage, api === 'anthropic-messages' ? 'anthropic' : api === 'google-generative-ai' ? 'google' : 'compatible')
        const upstream = profile.provider === 'openrouter' && event && typeof event === 'object' && typeof (event as Record<string, unknown>).provider === 'string' ? (event as Record<string, string>).provider : undefined
        onCacheInfo({ usage: { ...usage }, ...(upstream && upstream.length <= 128 ? { upstream } : {}) })
        await options?.onProviderStreamEvent?.(event, target)
      },
      onResponse: async (response, target) => {
        await options?.onResponse?.(response, target)
        attempt.signal.throwIfAborted()
        if (profile.provider !== 'openai' && profile.provider !== 'custom') return
        const headers = new Headers(response.headers)
        const limits: ModelRateLimit[] = []
        for (const kind of ['requests', 'tokens'] as const) {
          const limit = Number(headers.get(`x-ratelimit-limit-${kind}`))
          const remainingText = headers.get(`x-ratelimit-remaining-${kind}`)
          const remaining = Number(remainingText)
          if (Number.isSafeInteger(limit) && limit > 0 && remainingText && Number.isSafeInteger(remaining) && remaining >= 0 && remaining <= limit) limits.push({ kind, limit, remaining, reset: headers.get(`x-ratelimit-reset-${kind}`) ?? undefined })
        }
        onLimits(limits)
      }
      })
    })
  })
  return { runtime, model: runtime.getModel(provider, profile.model)!, thinkingLevel: thinkingLevel ?? (deepseek ? deepseekThinking(profile) : profile.provider === 'openrouter' ? profile.thinkingLevel ?? 'off' : profile.thinking === true || profile.ollamaThinkingLevel != null ? 'medium' as const : 'off' as const),
    ollamaCall: (): OllamaCallInfo | undefined => ollamaCall }
}
