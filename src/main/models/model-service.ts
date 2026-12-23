import { type AgentRequestOptions, type ModelDescriptor, type ModelProfile, type ModelReply, type ModelResult, type ModelSettings } from '../../shared/models'
import { googleThinking } from '../../shared/google'
import { PiAgentService } from './pi-agent-service'
import { OllamaClient } from './ollama-client'
import { ModelClient } from './model-client'
import { ModelSettingsStore } from './model-settings-store'
import { asRecord, normalizeBaseUrl, ModelError, parseMessages, profileId } from './model-validation'
import { compactContext } from './context-compaction'
import { compactionInstruction } from './summary-prompt'
import { promptLangFor } from '../../shared/prompt-lang'
import type { ContextOptions } from '../../shared/context'
import { PERMISSION_MODES, type PermissionMode } from '../../shared/models'
import { MAX_COMBINED_PROMPT_LENGTH } from '../../shared/prompts'
import { OpenrouterClient } from './openrouter-client'
import { requiredString } from './model-validation'
import path from 'node:path'
import { GoogleClient } from './google-client'
import { DeepseekClient } from './deepseek-client'
import { listCompatibleModels } from './compatible-client'

export async function modelResult<T>(action: () => Promise<T>): Promise<ModelResult<T>> {
  try { return { ok: true, value: await action() } }
  catch (error) { return { ok: false, error: error instanceof ModelError ? error.message : '模型操作失败，请检查配置后重试' } }
}

const cancellationMessages = {
  user: '模型请求已取消',
  timeout: '模型响应长时间无进展，请检查服务或增加超时秒数',
  'page-reload': '应用页面已重新加载，当前任务已中断',
  'renderer-exit': '应用页面进程已退出，当前任务已中断',
  'window-close': '应用窗口已关闭，当前任务已中断',
  'app-exit': '应用正在退出，当前任务已中断',
  update: '应用正在安装更新，当前任务已中断'
} as const

type CancellationSource = keyof typeof cancellationMessages
type LifecycleCancellation = Exclude<CancellationSource, 'user' | 'timeout'>

class RequestCancellation extends DOMException {
  constructor(source: CancellationSource) { super(cancellationMessages[source], 'AbortError') }
}

export class ModelService {
  private pending = new Map<string, { conversationId?: string; project?: string; controller: AbortController }>()
  private permissionPrompts = new Map<string, AbortController>()
  private removingHistory = new Set<string>()
  constructor(private readonly store: ModelSettingsStore, private readonly client: PiAgentService | ModelClient, private readonly ollama = new OllamaClient(), private readonly openrouter = new OpenrouterClient(), private readonly google = new GoogleClient(), private readonly deepseek = new DeepseekClient(), private readonly compatibleFetch: typeof fetch = fetch) {}
  async connectOpenrouter(value?: unknown): Promise<ModelSettings> {
    const key = value === undefined ? await this.store.openrouterKey() : requiredString(value, 'API Key', 8192)
    if (/[^\x21-\x7e]/.test(key)) throw new ModelError('API Key 不能包含空白或非 ASCII 字符')
    if (!(await this.store.list()).encryptionAvailable) throw new ModelError('系统安全存储不可用，无法保存或读取 API Key')
    const models = await this.openrouter.list(key)
    return this.store.syncOpenrouter(models, value === undefined ? undefined : key)
  }
  async connectGoogle(value?: unknown): Promise<ModelSettings> {
    const key = value === undefined ? await this.store.googleKey() : requiredString(value, 'API Key', 8192)
    if (/[^\x21-\x7e]/.test(key)) throw new ModelError('API Key 不能包含空白或非 ASCII 字符')
    if (!(await this.store.list()).encryptionAvailable) throw new ModelError('系统安全存储不可用，无法保存或读取 API Key')
    return this.store.syncGoogle(await this.google.list(key), value === undefined ? undefined : key)
  }
  async manageCompatibleConnection(value: unknown): Promise<ModelSettings> {
    const input = asRecord(value)
    if (input.action === 'refresh') {
      const { source, apiKey } = await this.store.compatibleKey(input.id)
      const models = await listCompatibleModels({ baseUrl: source.baseUrl, apiKey }, this.compatibleFetch)
      return this.store.manageCompatible(input, models, source)
    }
    return this.store.manageCompatible(input)
  }
  async listCompatibleModels(value: unknown) {
    const input = asRecord(value)
    if (input.profileId !== undefined && (input.apiKey === undefined || typeof input.apiKey === 'string' && !input.apiKey.trim())) {
      const saved = await this.store.getForRequest(input.profileId, true)
      if (saved.profile.provider !== 'custom' || saved.profile.baseUrl !== normalizeBaseUrl(input.baseUrl, true)) throw new ModelError('服务地址已更改，请输入该地址的密钥；不会向新地址发送已存密钥')
      return listCompatibleModels({ ...input, apiKey: saved.apiKey }, this.compatibleFetch)
    }
    return listCompatibleModels(input, this.compatibleFetch)
  }
  async connectDeepseek(value?: unknown): Promise<ModelSettings> {
    const key = value === undefined ? await this.store.deepseekKey() : requiredString(value, 'API Key', 8192)
    if (/[^\x21-\x7e]/.test(key)) throw new ModelError('API Key 不能包含空白或非 ASCII 字符')
    if (!(await this.store.list()).encryptionAvailable) throw new ModelError('系统安全存储不可用，无法保存或读取 API Key')
    return this.store.syncDeepseek(await this.deepseek.list(key), value === undefined ? undefined : key)
  }
  async deepseekBalance() {
    return this.deepseek.balance(await this.store.deepseekKey())
  }
  async openrouterUsage() {
    return this.openrouter.usage(await this.store.openrouterKey())
  }
  history(id: unknown) { return this.client instanceof PiAgentService ? this.client.history(profileId(id)) : Promise.resolve(null) }
  async deleteRound(id: unknown, index: unknown, expectedHistoryId?: unknown) {
    const conversationId = profileId(id)
    if (!Number.isSafeInteger(index) || (index as number) < 0) throw new ModelError('对话轮次无效')
    if (expectedHistoryId !== undefined && (typeof expectedHistoryId !== 'string' || !/^[\w-]{1,128}$/.test(expectedHistoryId))) throw new ModelError('对话消息标识无效')
    if (this.isBusy(conversationId)) throw new ModelError('请先停止当前对话，再删除记录')
    this.permissionPrompts.set(conversationId, new AbortController())
    try { return this.client instanceof PiAgentService ? await this.client.deleteRound(conversationId, index as number, expectedHistoryId as string | undefined) : null }
    finally { this.permissionPrompts.delete(conversationId) }
  }
  async removeHistory(id: string, historyOnly = false): Promise<void> {
    if (this.isBusy(id)) throw new ModelError('请先停止当前对话，再删除记录')
    if (!(this.client instanceof PiAgentService)) return
    this.removingHistory.add(id)
    try { await this.client.remove(id, historyOnly) }
    finally { this.removingHistory.delete(id) }
  }
  isBusy(conversationId?: string): boolean {
    return conversationId === undefined
      ? this.pending.size > 0 || this.permissionPrompts.size > 0 || this.removingHistory.size > 0
      : this.removingHistory.has(conversationId) || this.permissionPrompts.has(conversationId) || [...this.pending.values()].some(request => request.conversationId === conversationId)
  }

  /** 判断指定项目是否有会话正在执行；其他项目的执行不影响该项目。 */
  isProjectBusy(project: string): boolean {
    const target = path.resolve(project)
    return [...this.pending.values()].some(request => request.project && path.resolve(request.project) === target)
  }
  async confirmFullPermission(id: unknown): Promise<boolean> {
    const conversationId = profileId(id)
    if (this.permissionPrompts.has(conversationId)) throw new ModelError('请先完成当前权限确认')
    if (!(this.client instanceof PiAgentService)) throw new ModelError('当前执行引擎不支持工具权限')
    const controller = new AbortController()
    this.permissionPrompts.set(conversationId, controller)
    try { return await this.client.confirmFullPermission(conversationId, controller.signal) }
    finally { this.permissionPrompts.delete(conversationId) }
  }
  permission(id: string): PermissionMode { return this.client instanceof PiAgentService ? this.client.permission(id) : 'default' }
  /** 初始化新会话时不影响其他会话中正在执行的任务。 */
  initializePermission(id: string, mode: 'default' | 'auto'): void {
    if (!(this.client instanceof PiAgentService)) throw new ModelError('当前执行引擎不支持工具权限')
    this.client.setPermission(profileId(id), mode)
  }
  setPermission(id: unknown, mode: unknown): PermissionMode {
    const conversationId = profileId(id)
    if (!PERMISSION_MODES.includes(mode as PermissionMode)) throw new ModelError('权限模式无效')
    if (!(this.client instanceof PiAgentService)) throw new ModelError('当前执行引擎不支持工具权限')
    if (mode !== 'full') this.permissionPrompts.get(conversationId)?.abort()
    this.client.setPermission(conversationId, mode as PermissionMode)
    return mode as PermissionMode
  }
  respondApproval(requestId: unknown, conversationId: unknown, approvalId: unknown, allow: unknown, fullForRound: unknown = false): void {
    if (typeof allow !== 'boolean' || typeof fullForRound !== 'boolean' || !(this.client instanceof PiAgentService)) throw new ModelError('审批参数无效')
    this.client.respondApproval(profileId(requestId), profileId(conversationId), profileId(approvalId), allow, fullForRound)
  }
  revokeRoundAccess(requestId: unknown, conversationId: unknown): void {
    if (!(this.client instanceof PiAgentService)) throw new ModelError('当前执行引擎不支持工具权限')
    this.client.revokeRoundAccess(profileId(requestId), profileId(conversationId))
  }
  pendingPlanInteraction(requestId: unknown, conversationId: unknown, knownId: unknown) {
    if (!(this.client instanceof PiAgentService)) return null
    return this.client.pendingPlanInteraction(profileId(requestId), profileId(conversationId), knownId === undefined ? undefined : profileId(knownId))
  }
  respondPlanInteraction(requestId: unknown, conversationId: unknown, interactionId: unknown, response: unknown): void {
    if (!(this.client instanceof PiAgentService)) throw new ModelError('当前执行引擎不支持计划交互')
    this.client.respondPlanInteraction(profileId(requestId), profileId(conversationId), profileId(interactionId), response)
  }
  approvalPreview(requestId: unknown, conversationId: unknown, approvalId: unknown) {
    if (!(this.client instanceof PiAgentService)) throw new ModelError('当前执行引擎不支持工具预览')
    return this.client.approvalPreview(profileId(requestId), profileId(conversationId), profileId(approvalId))
  }
  async connectOllama(baseUrl: unknown): Promise<ModelSettings> {
    const models = await this.ollama.list(baseUrl)
    return this.store.syncOllama(baseUrl, models)
  }
  setReviewModel(id: unknown): Promise<ModelSettings> { return this.store.setReviewModel(id) }
  async getOllamaModelInfo(baseUrl: unknown, model: unknown): Promise<ModelDescriptor> {
    const descriptor = await this.ollama.info(baseUrl, model)
    await this.store.rememberOllamaInfo(baseUrl, descriptor)
    return descriptor
  }

  async request(id: unknown, requestId: unknown, messages: unknown, isTest: boolean, customPrompt?: unknown, context?: unknown, agent?: unknown, promptFiles?: Pick<import('../prompt-files').PromptFiles, 'forRequest'>, selection?: unknown): Promise<ModelReply> {
    const operationId = profileId(requestId)
    let agentOptions: AgentRequestOptions | undefined
    if (agent !== undefined) {
      const value = agent as AgentRequestOptions
      if (!value || typeof value !== 'object' || (value.project != null && (typeof value.project !== 'string' || value.project.length > 4096))) throw new ModelError('对话参数无效')
      if (value.intentMode !== undefined && !['plan', 'execute', 'summary'].includes(value.intentMode)) throw new ModelError('目的模式无效')
      agentOptions = { conversationId: profileId(value.conversationId), project: value.project, intentMode: value.intentMode }
    }
    if (!isTest && agentOptions?.intentMode === 'plan' && !(this.client instanceof PiAgentService)) throw new ModelError('当前执行引擎不支持计划模式')
    const conversationId = agentOptions?.conversationId
    // 没有会话标识的连接测试和旧调用共用一个执行槽；具名会话各自顺序执行。
    if (this.pending.has(operationId) || (conversationId === undefined
      ? [...this.pending.values()].some(request => request.conversationId === undefined)
      : this.isBusy(conversationId))) throw new ModelError('已有模型请求运行，请等待完成或取消')
    const controller = new AbortController()
    this.pending.set(operationId, { conversationId, project: agentOptions?.project ?? undefined, controller })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const config = await this.store.getForRequest(id, isTest, selection)
      // 连接测试只验证连通性与凭据；Google 高推理档会在思考阶段长时间不产出内容，
      // 看起来就像“卡在正在测试连接”，因此测试时使用该模型的最低合法档位。
      if (isTest && config.profile.provider === 'google') {
        const lowest = googleThinking(config.profile.model)?.values.find(value => value !== 'off')
        if (typeof lowest === 'string') config.profile.thinkingLevel = lowest as ModelProfile['thinkingLevel']
      }
      // 连通性测试不需要推理；避免耗尽思考额度或长时间等待，且不改变保存的模型设置。
      if (isTest && config.profile.provider === 'deepseek') {
        config.profile.thinkingLevel = 'off'
        config.profile.thinking = false
        config.profile.maxTokens = Math.min(config.profile.maxTokens, 8192)
      }
      const conversation = isTest ? [{ role: 'user' as const, content: 'Reply with OK.' }] : parseMessages(messages)
      controller.signal.throwIfAborted()
      // 交接摘要只依赖已有对话，不应用或写入尚未保存的项目/全局提示词。
      if (agentOptions?.intentMode === 'summary') customPrompt = undefined
      if (!isTest && agentOptions && promptFiles && typeof customPrompt === 'object' && customPrompt !== null) {
        customPrompt = await promptFiles.forRequest(agentOptions.project ?? null, customPrompt, controller.signal)
      }
      if (!isTest && customPrompt !== undefined && (typeof customPrompt !== 'string' || customPrompt.length > MAX_COMBINED_PROMPT_LENGTH)) throw new ModelError(`自定义提示词必须为文本且合并后不能超过 ${MAX_COMBINED_PROMPT_LENGTH} 个字符`)
      const instruction = !isTest && typeof customPrompt === 'string' ? customPrompt.trim() : ''
      if (context !== undefined) {
        const value = context as ContextOptions
        if (!value || typeof value !== 'object' || !Number.isInteger(value.threshold) || value.threshold < 60 || value.threshold > 95 || (value.usage !== undefined && (!value.usage || ![value.usage.inputTokens, value.usage.outputTokens].every(count => Number.isSafeInteger(count) && count >= 0)))) throw new ModelError('上下文压缩参数无效，阈值须为 60%–95%')
      }
      controller.signal.throwIfAborted()
      // 流式模型调用在收到事件时重置空闲计时；工具执行和用户交互不占模型时间。
      const modelRequestActive = (active: boolean, timeoutSeconds = config.profile.timeoutSeconds): void => {
        if (timer) clearTimeout(timer)
        timer = undefined
        if (active && !controller.signal.aborted) timer = setTimeout(() => {
          controller.abort(new RequestCancellation('timeout'))
        }, timeoutSeconds * 1000)
      }
      if (this.client instanceof PiAgentService) return await this.client.run(config.profile, config.apiKey, conversation, controller.signal, instruction, context as ContextOptions | undefined, agentOptions, operationId, isTest, modelRequestActive)
      const client = this.client
      const timedClient = { complete: async (...args: Parameters<ModelClient['complete']>): Promise<ModelReply> => {
        modelRequestActive(true)
        try { return await client.complete(args[0], args[1], args[2], args[3], args[4], () => { modelRequestActive(true); args[5]?.() }) }
        finally { modelRequestActive(false) }
      } }
      const auxiliaryCalls: import('../../shared/models').AuxiliaryCallDetail[] = []
      const summarizing = !isTest && agentOptions?.intentMode === 'summary'
      if (summarizing && conversation.length <= 1) throw new ModelError('未找到可生成摘要的对话历史，请重新打开对话')
      const prompt = summarizing ? compactionInstruction(promptLangFor(config.profile)) : instruction
      // 直连模式没有 Agent 的请求投影；更换系统提示词后不能沿用上一轮的输入用量。
      const limits = context as ContextOptions | undefined
      const prepared = isTest ? { messages: conversation } : await compactContext(timedClient, config.profile, config.apiKey, conversation, controller.signal, prompt,
        summarizing && limits ? { threshold: limits.threshold } : limits, call => auxiliaryCalls.push(call))
      const result = await timedClient.complete(config.profile, config.apiKey, prepared.messages, controller.signal, prompt)
      controller.signal.throwIfAborted()
      return { ...result, ...(auxiliaryCalls.length ? { auxiliaryCalls } : {}), ...('compaction' in prepared && prepared.compaction ? { compaction: prepared.compaction } : {}) }
    } catch (error) {
      if (controller.signal.aborted) {
        const reason: unknown = controller.signal.reason
        throw new ModelError(reason instanceof RequestCancellation ? reason.message : cancellationMessages.user)
      }
      throw error
    } finally { if (timer) clearTimeout(timer); this.pending.delete(operationId) }
  }

  cancel(requestId: unknown): Promise<void> {
    const operationId = profileId(requestId)
    this.pending.get(operationId)?.controller.abort(new RequestCancellation('user'))
    return Promise.resolve()
  }
  cancelAll(reason: LifecycleCancellation): void {
    for (const request of this.pending.values()) request.controller.abort(new RequestCancellation(reason))
    for (const controller of this.permissionPrompts.values()) controller.abort()
  }
}
