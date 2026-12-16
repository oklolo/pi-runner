import { compatibleReferencePricing } from './model-pricing'
import { compatibleThinking } from './compatible-thinking'
import { compatibleOutputCeiling, compatibleTokenDefaults } from './model-specs'
export { compatibleTokenDefaults } from './model-specs'

export type ModelProtocol = 'openai-compatible' | 'anthropic' | 'google-generative-ai'
export type ProviderId = 'claude-subscription' | 'google' | 'chatgpt' | 'openai' | 'openrouter' | 'anthropic' | 'deepseek' | 'ollama' | 'vllm' | 'custom'
export interface ClaudeSubscriptionStatus {
  proxy?: string
  available: boolean
  loggedIn: boolean
  subscription: boolean
  bound: boolean
  busy?: 'login' | 'install' | 'logout'
  plan?: string
  version?: string
  rateLimit?: { status?: string; resetsAt?: number; type?: string }
  url?: string
  error?: string
}
export interface DeepseekBalance {
  fetchedAt: number
  available?: boolean
  balances?: { currency: string; total: string; granted: string; toppedUp: string }[]
  error?: string
}
export interface OpenrouterUsage {
  fetchedAt: number
  limit?: number | null
  remaining?: number | null
  dailySpend?: number
  freeDaily?: { used: number; limit: number; remaining: number }
  error?: string
}
export interface ModelProfile {
  id: string
  name: string
  provider: ProviderId
  protocol: ModelProtocol
  baseUrl: string
  model: string
  temperature: number | null
  maxTokens: number
  replyReserveTokens?: number
  /** 自动输出额度；DeepSeek 可手动覆盖，其他托管供应商始终自动。 */
  autoMaxTokens?: boolean
  /** 自定义兼容接口的调用端点。 */
  compatibleConnectionId?: string
  /** 由用户手动填写模型 ID 添加。 */
  manuallyAdded?: boolean
  compatibleApi?: 'chat-completions' | 'responses'
  /** 兼容服务扩展参数，不允许覆盖认证、模型、消息和流式控制。 */
  compatibleParameters?: Record<string, unknown>
  tokenParameter: 'max_tokens' | 'max_completion_tokens'
  timeoutSeconds: number
  /** 模型独立的上下文上限；留空时使用服务默认值。 */
  contextTokens?: number | null
  enabled?: boolean
  thinking?: boolean | null
  thinkingLevel?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null
  ollamaThinkingLevel?: string | null
  /** 仅官方 Anthropic 或 OpenAI 接口可选延长缓存，默认使用供应商短缓存。 */
  cacheRetention?: 'short' | 'long'
  /** OpenRouter 首选上游；为空时由服务自动路由。 */
  openrouterProvider?: string
  /** 目录提供的请求能力，仅由主进程在调用时填充。 */
  supportedParameters?: string[]
  supportsVision?: boolean
}
/** 每条消息只保存模型标识和有效档位，不携带地址、凭据或扩展请求参数。 */
export interface ModelSelection {
  id: string
  provider: ProviderId
  model: string
  thinking: boolean | string | null
}
export interface ModelDescriptor {
  id: string
  name?: string
  created?: number
  maxOutputTokens?: number
  supportedParameters?: string[]
  sizeBytes?: number
  parameterSize?: string
  quantization?: string
  capabilities: string[]
  maxContextTokens: number | null
  contextSource?: 'account' | 'sdk' | 'builtin'
  outputSource?: 'builtin'
  thinking?: { values: (boolean | string)[]; default?: boolean | string; manualOnly?: boolean }
  pricing?: import('./model-pricing').ModelPricing
  /** OpenRouter 目录已读取缓存定价；无价格也保留标记，避免重复刷新。 */
  cachePricingChecked?: boolean
}
export function parseThinkingControls(value: unknown): ModelDescriptor['thinking'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const controls = value as Record<string, unknown>
  if (!Array.isArray(controls.values)) return undefined
  const values = [...new Set(controls.values.filter((item): item is boolean | string => typeof item === 'boolean' || (typeof item === 'string' && item.length > 0 && item.length <= 80)))].slice(0, 20)
  const defaultValue = controls.default
  return { values, ...(values.includes(defaultValue as boolean | string) ? { default: defaultValue as boolean | string } : {}) }
}
export const THINKING_LEVEL_LABELS: Record<string, string> = { off: '关闭', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' }
/** 把推理档位转成界面短标签，模型列表概览与配置面板共用。 */
export function thinkingLabel(value: boolean | string | null | undefined): string | null {
  if (value == null) return null
  if (typeof value === 'boolean') return value ? '开启' : '关闭'
  return THINKING_LEVEL_LABELS[value] ?? value
}
export function selectedModelThinking(profile: ModelProfile, controls: ModelDescriptor['thinking']): boolean | string | null {
  const values = controls?.values ?? []
  // 兼容服务不强制发送默认档位，避免改变既有请求或覆盖 JSON 扩展参数。
  if (profile.provider === 'custom') return profile.protocol === 'openai-compatible' && profile.thinkingLevel != null && values.includes(profile.thinkingLevel) ? profile.thinkingLevel : null
  const selected = profile.provider === 'claude-subscription' || profile.provider === 'chatgpt' || profile.provider === 'openrouter' || profile.provider === 'google' || profile.provider === 'deepseek' ? profile.thinkingLevel ?? (profile.thinking === false ? 'off' : null) : profile.ollamaThinkingLevel ?? profile.thinking
  if (selected != null && values.includes(selected)) return selected
  // 保留用户选择；未配置时优先模型声明的默认值，再回退到中档或开启。
  if (controls?.default != null && values.includes(controls.default)) return controls.default
  if (values.includes('medium')) return 'medium'
  if (values.includes(true)) return true
  return values.find(value => value !== false && value !== 'off') ?? values[0] ?? null
}
export const COMPATIBLE_CATALOG_LIMIT = 10000
export interface CompatibleConnection { id: string; name: string; baseUrl: string; compatibleApi: 'chat-completions' | 'responses'; models: ModelDescriptor[]; hasApiKey?: boolean }
export interface CompatibleConnectionCommand { action: 'save' | 'refresh' | 'remove' | 'add-model' | 'remove-model'; id: string; name?: string; baseUrl?: string; compatibleApi?: 'chat-completions' | 'responses'; apiKey?: string; model?: string; manuallyAdded?: boolean; thinkingLevel?: ModelProfile['thinkingLevel'] }
export interface ModelProviderConnection { provider: ProviderId; baseUrl: string; models: ModelDescriptor[]; hasApiKey?: boolean; compatibleConnectionId?: string; name?: string }
export interface ModelProfileView extends ModelProfile { hasApiKey: boolean; available?: boolean }
/** 仅供选择器使用，不把兼容连接重复写入供应商目录。 */
export function pickerProviders(settings: ModelSettings | null): ModelProviderConnection[] {
  return [...(settings?.providers ?? []), ...(settings?.compatibleConnections ?? []).map(({ id, name, baseUrl, models }) => ({
    provider: 'custom' as const, compatibleConnectionId: id, name, baseUrl, models
  }))]
}

/** 同一地址可配置不同账号，兼容接口按连接 ID 隔离；仅 Ollama 忽略 /v1 后缀。 */
function profileConnection(providers: ModelProviderConnection[] | undefined, profile: Pick<ModelProfile, 'provider' | 'baseUrl' | 'compatibleConnectionId'>): ModelProviderConnection | undefined {
  const normalize = (url: string): string => url.replace(/\/v1\/?$/, '').replace(/\/+$/, '')
  return providers?.find(item => item.provider === profile.provider && item.compatibleConnectionId === profile.compatibleConnectionId &&
    (item.baseUrl === profile.baseUrl || (profile.provider === 'ollama' && normalize(item.baseUrl) === normalize(profile.baseUrl))))
}

/** 目录、手动添加和选择器统一使用参考价；SiliconFlow 只展示对应区域实际报价。 */
export function compatibleModelDescriptor(baseUrl: string, id: string, model?: ModelDescriptor): ModelDescriptor | undefined {
  const pricing = model?.pricing ?? (/^https:\/\/api\.siliconflow\.(?:cn|com)\/v1\/?$/.test(baseUrl) ? undefined : compatibleReferencePricing(id))
  const thinking = compatibleThinking(id, model)
  const defaults = compatibleTokenDefaults(id)
  if (!thinking && !pricing && !defaults) return model
  const capabilities = new Set(model?.capabilities)
  if (thinking?.values.length && !thinking.manualOnly) capabilities.add('thinking')
  return { id, ...model, capabilities: [...capabilities], pricing, thinking,
    maxContextTokens: model?.maxContextTokens ?? defaults?.maxContextTokens ?? null,
    ...(defaults && model?.maxContextTokens == null && { contextSource: 'builtin' as const }),
    ...(defaults?.maxOutputTokens != null && model?.maxOutputTokens == null && { maxOutputTokens: defaults.maxOutputTokens, outputSource: 'builtin' as const }),
  }
}
export function findModelDescriptor(providers: ModelProviderConnection[] | undefined, profile: Pick<ModelProfile, 'provider' | 'baseUrl' | 'model' | 'compatibleConnectionId'>): ModelDescriptor | undefined {
  const connection = profileConnection(providers, profile)
  const model = connection?.models.find(item => item.id === profile.model)
  return profile.provider === 'custom' ? compatibleModelDescriptor(profile.baseUrl, profile.model, model) : model
}
export function pickerModelName(providers: ModelProviderConnection[] | undefined, profile: ModelProfile, name = profile.name): string {
  const connection = profile.compatibleConnectionId && profileConnection(providers, profile)?.name
  return connection ? `${name} · ${connection}` : name
}
// 仅作为自动值，不写入目录，以便手动设置更大的窗口。
export const COMPATIBLE_DEFAULT_CONTEXT = 128_000

/** 已声明的输出规格优先，仅在规格缺失时使用应用保守值。保存与界面共用同一上限。 */
export function compatibleOutputLimit(profile: ModelProfile, descriptor?: ModelDescriptor | null): number {
  const maxOutput = descriptor?.maxOutputTokens ?? compatibleTokenDefaults(profile.model)?.maxOutputTokens ?? compatibleOutputCeiling(profile.model)
  return Math.min(maxOutput, modelContextLimit(profile, descriptor) ?? 2097152, 2097152)
}

export function compatibleContextSource(profile: ModelProfile, descriptor?: ModelDescriptor | null): string {
  const declared = descriptor?.maxContextTokens
  if (profile.contextTokens != null && profile.contextTokens <= (declared ?? Infinity)) return '手动设置'
  return declared != null && descriptor?.contextSource !== 'builtin' ? '供应商提供' : '内置默认'
}

export function modelContextLimit(profile: ModelProfile, descriptor?: Pick<Partial<ModelDescriptor>, 'maxContextTokens'> | null): number | null {
  const declared = descriptor?.maxContextTokens ?? (profile.provider === 'custom' ? compatibleTokenDefaults(profile.model)?.maxContextTokens : undefined)
  const limit = Math.min(profile.contextTokens ?? Infinity, declared ?? Infinity)
  if (Number.isFinite(limit)) return Math.min(limit, 2097152)
  return profile.provider === 'custom' && profile.protocol === 'openai-compatible' ? COMPATIBLE_DEFAULT_CONTEXT : null
}
/** 把 Token 数压成界面短标签，例如 128K、1.05M；无数据时返回 null。 */
export function tokenCountLabel(value: number | null | undefined): string | null {
  if (!value || value <= 0) return null
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(2))}M`
  if (value >= 1000) return `${Math.floor(value / 1000)}K`
  return String(value)
}
/** 审核模型下拉框中“关闭”选项的取值，表示不使用 AI 审核。 */
export const REVIEW_MODEL_OFF = 'off'
export interface ModelSettings {
  profiles: ModelProfileView[]
  activeProfileId: string | null
  /** 审核模型：空表示使用默认模型；用于工具权限第二层自动审核。 */
  reviewProfileId?: string | null
  /** 为 true 时关闭 AI 审核，工具权限直接回退到逐次询问。 */
  reviewDisabled?: boolean
  encryptionAvailable: boolean
  providers?: ModelProviderConnection[]
  compatibleConnections?: CompatibleConnection[]
}
export interface SaveModelProfile {
  profile: ModelProfile
  credential: { action: 'keep' | 'replace' | 'remove'; value?: string }
}
export const MAX_MESSAGE_IMAGES = 8
export const MAX_CUSTOM_PROMPT_LENGTH = 32000
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_CONVERSATION_IMAGE_BYTES = 32 * 1024 * 1024
export const MAX_MESSAGE_ATTACHMENTS = 8
export const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024
export const MAX_CONVERSATION_ATTACHMENT_BYTES = 128 * 1024 * 1024
export interface ChatAttachment { id: string; name: string; dataUrl: string }
/** 沿用图片附件的类型与存储字段，兼容已有会话；现在可包含任意文件。 */
export type ChatImage = ChatAttachment
export interface ChatExecution { model: string; thinking?: ModelSelection['thinking']; provider?: ProviderId; profileId?: string; elapsedMs?: number; roundId?: string; isSummary?: boolean; roundStatistics?: { outputSpeed?: OutputSpeed; usage: ModelUsage; usageFields?: { input: boolean; output: boolean; cacheRead: boolean; cacheWrite: boolean }; roundUsage: ModelUsage; calls: ModelCallDetail[]; truncated: boolean }; auxiliaryCalls?: AuxiliaryCallDetail[] }
export interface AuxiliaryCallDetail { purpose: 'context-summary' | 'permission-review'; model: string; elapsedMs: number; status: ModelCallDetail['status']; usage?: ModelUsage; usageFields?: { input: boolean; output: boolean; cacheRead: boolean; cacheWrite: boolean } }
export interface AiReviewDetail { decision: ReviewDecision; reason?: string; target?: string; model?: string; provider?: ProviderId }
export interface ChatWorkItem { id: string; kind: 'thinking' | 'tool'; name?: string; skillName?: string; args?: Record<string, unknown>; content: string; isError?: boolean; completed?: boolean; state?: 'queued' | 'running' | 'waiting' | 'interrupted'; stateText?: string; aiReview?: ReviewDecision; aiReviewDetails?: AiReviewDetail[] }
export interface ChatCall {
  elapsedMs?: number
  /** 本次调用开始时，本轮已执行的毫秒数（不含用户等待）。旧记录可能没有此字段。 */
  roundOffsetMs?: number
  usage?: ModelUsage
  work: ChatWorkItem[]
}
export interface ChatMessage {
  role: 'user' | 'assistant'; content: string; images?: ChatImage[]; skillIds?: string[]
  execution?: ChatExecution; call?: ChatCall; snapshotHash?: string; codeSnapshotId?: string; historyId?: string
  /** 原生会话当前叶节点的上下文，不等于界面展示的完整历史。 */
  nativeContext?: { tokens: number; estimated: boolean }
}
export interface ModelUsage { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }
export interface ModelCallDetail { model?: string; provider?: ProviderId; profileId?: string; profileName?: string; cacheNotes?: string[]; elapsedMs: number; status: 'completed' | 'error' | 'aborted' | 'truncated'; usage?: ModelUsage; usageFields?: { input: boolean; output: boolean; cacheRead: boolean; cacheWrite: boolean } }
export interface ModelRateLimit { kind: 'requests' | 'tokens'; limit: number; remaining: number; reset?: string }
export interface ChatgptAuthStatus { state: 'signed-out' | 'authorizing' | 'signed-in'; url?: string; manualInput?: boolean; error?: string; catalogSource?: 'account' | 'sdk' }
export interface SubscriptionWindow { seconds: number; usedPercent: number; resetsAt?: number }
export interface ResetCredits { availableCount: number; earliestExpiresAt?: number | null }
export interface ChatgptUsage { windows: SubscriptionWindow[]; fetchedAt: number; plan?: string; error?: string; resetCredits?: ResetCredits; resetCreditsError?: string }
export interface ModelReply { text: string; elapsedMs: number; outputSpeed?: OutputSpeed; model: string; profileId?: string; truncated: boolean; usageFields?: { input: boolean; output: boolean; cacheRead: boolean; cacheWrite: boolean }; usage?: ModelUsage; roundUsage?: ModelUsage; calls?: ModelCallDetail[]; auxiliaryCalls?: AuxiliaryCallDetail[]; rateLimits?: ModelRateLimit[]; compaction?: import('./context').ContextCompaction; messages?: ChatMessage[]; warnings?: string[] }
export type PermissionMode = 'default' | 'auto' | 'full'
export const PERMISSION_MODES: PermissionMode[] = ['default', 'auto', 'full']
/** 工具权限第二层自动审核的结论：放行 / 交给用户 / 拒绝。 */
export type ReviewDecision = 'allow' | 'ask' | 'deny'
export interface ToolReviewResult { decision: ReviewDecision; source: 'ai' | 'rule' | 'fallback'; reason?: string; model?: string; provider?: ProviderId }
export interface ToolReviewRequest {
  tool: string
  args: Record<string, unknown>
  cwd: string
  mode: PermissionMode
  project?: string
  reason?: string
  userPrompt: string
  signal: AbortSignal
  onAuxiliaryCall?: (call: AuxiliaryCallDetail) => void
}
export interface ToolApproval {
  id: string
  toolCallId: string
  tool: string
  args: Record<string, unknown>
  cwd: string
  reason: string
  mustConfirm?: boolean
  /** 仅在 AI 有效返回 ask 时为 true；回退或强制人工确认不标记。 */
  aiReviewed?: boolean
  aiReviewReason?: string
  aiReviewModel?: string
  aiReviewProvider?: ProviderId
}
/** “每次询问”模式下命令审批的默认说明；命令弹窗不重复展示这条模式说明，只保留真正的扩权原因。 */
export const DEFAULT_COMMAND_APPROVAL_REASON = '“每次询问”模式下，终端命令需要逐次确认。命令获准后可能读写项目外文件或访问网络'
export interface ToolApprovalPreview { before: string; after: string; path: string }
export type IntentMode = 'plan' | 'execute'
export interface PlanQuestion { id: string; header: string; question: string; options: { label: string; description?: string; recommended?: boolean }[] }
/** 自定义回答入口由界面统一提供，避免与模型生成的兜底选项重复。 */
export function isCustomPlanOption(label: string): boolean {
  return /^(?:其他|其它|other|其他选项|自定义(?:回答)?|(?:填写|输入)自己的回答)(?:\s*[（(].*[）)])?$/i.test(label.trim())
}
export type PlanDelivery = 'project' | 'text'
export interface PlanInteraction { id: string; kind: 'questions' | 'review'; questions?: PlanQuestion[]; title?: string; content?: string; delivery?: PlanDelivery }
export interface PlanResponse { answers?: Record<string, string>; decision?: 'approve' | 'revise'; feedback?: string; executionModelId?: string; executionSelection?: ModelSelection }
export interface AgentRequestOptions {
  conversationId: string
  project?: string | null
  /** 摘要只作用于单次请求，不改变会话模式，也不进入发送队列。 */
  intentMode?: IntentMode | 'summary'
}
export interface AgentSnapshot { project: string; before: import('./api').Checkpoint; after: import('./api').Checkpoint; messageIndex?: number; undone?: boolean }
export interface AgentEvent {
  requestId: string
  conversationId: string
  type: 'text' | 'status' | 'transcript' | 'snapshot' | 'speed' | 'approval' | 'approval-end' | 'plan-interaction' | 'plan-interaction-end' | 'intent-mode' | 'execution-model'
  executionModel?: { id: string; model: string; provider: ProviderId }
  interaction?: PlanInteraction
  interactionId?: string
  intentMode?: IntentMode
  approval?: ToolApproval
  approvalId?: string
  text?: string
  resetText?: boolean
  messages?: ChatMessage[]
  transcriptPatch?: import('./transcript-updates').TranscriptPatch
  snapshot?: AgentSnapshot
  speed?: OutputSpeed
}
/** 流式回复期间的输出速度统计，节流后随 AgentEvent 下发。 */
export interface OutputSpeed {
  phase: 'preparing' | 'connecting' | 'streaming' | 'idle' | 'tool' | 'waiting' | 'retrying' | 'compacting' | 'stopping' | 'finishing' | 'finished'
  /** 本轮累计输出（含思考及工具参数），按调用用实际用量校准。 */
  outputTokens: number
  estimated: boolean
  /** 最近 3 秒的流式速度；没有有效样本时为 0。 */
  recentTokensPerSecond: number
  /** 仅按连续生成时段加权的平均速度。 */
  averageTokensPerSecond: number
  /** 本轮速度峰值。 */
  peakTokensPerSecond: number
  /** 从请求发出到首个输出 Token 的耗时；尚无输出时为 null。 */
  firstResponseMs: number | null
  /** 本轮执行耗时，不含等待用户回应的时间，与测速窗口无关。 */
  elapsedMs: number
  /** 滑动窗口的采样，用于速度曲线。 */
  samples: { at: number; tokensPerSecond: number }[]
}
export type ModelResult<T> = { ok: true; value: T } | { ok: false; error: string }
export interface ProviderPreset { id: ProviderId; label: string; protocol: ModelProtocol; baseUrl: string }
export const PROVIDER_PRESETS: ProviderPreset[] = [
  { id: 'claude-subscription', label: 'Claude 订阅', protocol: 'anthropic', baseUrl: 'https://claude-code.local' },
  { id: 'google', label: 'Google AI Studio', protocol: 'google-generative-ai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
  { id: 'chatgpt', label: 'ChatGPT 订阅', protocol: 'openai-compatible', baseUrl: 'https://chatgpt.com/backend-api' },
  { id: 'openai', label: 'OpenAI', protocol: 'openai-compatible', baseUrl: 'https://api.openai.com/v1' },
  { id: 'openrouter', label: 'OpenRouter', protocol: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1' },
  { id: 'anthropic', label: 'Claude', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' },
  { id: 'deepseek', label: 'DeepSeek', protocol: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1' },
  { id: 'ollama', label: 'Ollama', protocol: 'openai-compatible', baseUrl: 'http://localhost:11434/v1' },
  { id: 'vllm', label: 'vLLM', protocol: 'openai-compatible', baseUrl: 'http://localhost:8000/v1' },
  { id: 'custom', label: 'OpenAI 兼容接口', protocol: 'openai-compatible', baseUrl: '' }
]
