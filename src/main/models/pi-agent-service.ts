import { mkdir, readdir, rm, writeFile, rename } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { convertToLlm, createAgentSession, createExtensionRuntime, serializeConversation, SessionManager, SettingsManager, type AgentSession, type ResourceLoader, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { contentText, getCurrentTools, type AssistantMessage, type Usage } from '@earendil-works/pi-ai'
import { modelSelection } from '../../shared/model-selection'
import type { ChatExecution, ChatMessage, ChatWorkItem, ModelProfile, ModelReply, ModelRateLimit, ModelSelection, AgentRequestOptions, AgentEvent, PlanDelivery, ToolReviewResult, ToolReviewRequest } from '../../shared/models'
import { replyReserve, systemOutputTokens } from '../../shared/output-tokens'
import { estimateContextTokens, type ContextOptions } from '../../shared/context'
import { OutputSpeedTracker } from './output-speed'
import { agentBudget, compactBeforeInput, installTurnCompaction } from './pi-compaction'
import { compactionExtension, type CompactionFailure } from './pi-compaction-extension'
import { ShadowGitManager, type PendingCheckpoint } from '../snapshot/shadow-git-manager'
import { withTimeout } from '../operation-timeout'
import { PiAttachments } from './pi-attachments'
import { createPiProvider } from './pi-provider'
import { discardedModelUpdate } from './model-retry'
import { modelUsageDetails, type ObservedUsage } from './model-usage'
import { thinkingText } from './pi-thinking'
import { CONTEXT_RESET, sessionTranscript, summaryContext } from './session-transcript'
import { restoreSessionHistory } from './session-history'
import { assertSessionTree } from './session-tree'
import { piProjectTools } from './pi-tools'
import { emptyReplyMessage } from './model-empty-reply'
import { ModelError, profileId } from './model-validation'
import { safeModelErrorDetail } from './model-request-error'
import { useFileResponses } from './model-attachments'
import type { ChatgptService } from './chatgpt-service'
import os from 'node:os'
import { ToolApprovalManager } from './tool-permissions'
import { PERMISSION_MODES, type PermissionMode } from '../../shared/models'
import { PlanInteractionManager } from './plan-interactions'
import { PLAN_READ_TOOLS, planTools } from './plan-tools'
import { SkillStore } from '../skill-store'
import { saveCodePreviewSnapshot } from '../code-preview-snapshots'
import { TranscriptUpdates } from '../../shared/transcript-updates'
import { collectCodeReferences } from '../../shared/code-preview'
import { agentSystemPrompt } from './pi-system-prompt'
import { ConversationWorkspace } from './conversation-workspace'
import { conversationArtifactKey, conversationArtifactRoots, removeConversationArtifact } from './conversation-artifacts'
import { compactionInstruction } from './summary-prompt'
import { pick, promptLangFor } from '../../shared/prompt-lang'

const toolActions: Record<string, string> = {
  bash: '运行命令',
  powershell: '运行命令',
  read: '读取文件',
  read_many: '批量读取文件',
  download_many: '批量下载文件',
  write_many: '批量写入文件',
  edit_many: '批量编辑文件',
  write: '写入文件',
  download: '下载文件',
  edit: '编辑文件',
  delete: '删除文件',
  mkdir: '创建目录',
  rmdir: '删除目录',
  move: '移动或重命名',
  copy: '复制',
  stat: '查看文件或目录信息',
  ls: '查看目录',
  find: '查找',
  grep: '搜索',
  read_skill_file: '读取技能文件',
  report_skill_usage: '说明技能用途',
  ask_user_question: '确认需求',
  submit_plan: '提交计划'
}

const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } })
// 请求配置已按供应商目录校验过，不能在无目录时重新推导 OpenRouter、Claude 等模型的档位。
function executionThinking(profile: ModelProfile): ModelSelection['thinking'] {
  if (profile.provider === 'openrouter' || profile.provider === 'claude-subscription' || profile.provider === 'custom' && profile.protocol === 'openai-compatible') {
    return profile.thinkingLevel ?? null
  }
  return modelSelection(profile).thinking
}

export interface PiAgentDependencies {
  dataDirectory: string
  resolveExecutionModel?(id: string, selection?: ModelSelection): Promise<{ profile: ModelProfile; apiKey: string }>
  getProject(): string | undefined
  emit(event: AgentEvent): void
  fetchRequest?: typeof fetch
  chatgpt?: ChatgptService
  protectedDirectories?: string[]
  /** 工具权限第二层自动审核；未提供时回退到逐次询问。 */
  review?(request: ToolReviewRequest): Promise<ToolReviewResult>
}

export class PiAgentService {
  private modes = new Map<string, PermissionMode>()
  private approvals: ToolApprovalManager
  private interactions: PlanInteractionManager
  private workspaces: ConversationWorkspace
  constructor(private readonly dependencies: PiAgentDependencies) {
    this.approvals = new ToolApprovalManager(dependencies.emit)
    this.interactions = new PlanInteractionManager(dependencies.emit)
    this.workspaces = new ConversationWorkspace(dependencies.dataDirectory)
  }
  pendingPlanInteraction(requestId: string, conversationId: string, knownId?: string) { return this.interactions.getPending(requestId, conversationId, knownId) }
  respondPlanInteraction(requestId: string, conversationId: string, id: string, response: unknown): void { this.interactions.respond(requestId, conversationId, id, response) }
  permission(id: string): PermissionMode { return this.modes.get(id) ?? 'default' }
  setPermission(id: string, mode: PermissionMode): void {
    if (!PERMISSION_MODES.includes(mode)) throw new ModelError('权限模式无效')
    this.approvals.revokeRoundAccess(id)
    this.modes.set(id, mode)
  }
  respondApproval(requestId: string, conversationId: string, id: string, allow: boolean, fullForRound = false): void { this.approvals.respond(requestId, conversationId, id, allow, fullForRound) }
  revokeRoundAccess(requestId: string, conversationId: string): void { this.approvals.revokeRoundAccess(conversationId, requestId) }
  approvalPreview(requestId: string, conversationId: string, id: string) { return this.approvals.preview(requestId, conversationId, id) }
  confirmFullPermission(conversationId: string, signal: AbortSignal): Promise<boolean> {
    return this.approvals.ask(randomUUID(), conversationId, { toolCallId: randomUUID(), tool: 'full-access', args: {}, cwd: '', reason: '开启完全访问？' }, signal, () => {}, false)
  }
  private directory(id: string): string { return path.join(conversationArtifactRoots(this.dependencies.dataDirectory).sessions, conversationArtifactKey(profileId(id))) }
  private async manager(id: string, cwd: string): Promise<SessionManager> {
    const directory = this.directory(id)
    await mkdir(directory, { recursive: true })
    const files = (await readdir(directory)).filter(file => file.endsWith('.jsonl'))
    if (files.length > 1) throw new ModelError('此对话存在多个历史记录文件，请检查本地对话数据')
    const manager = files.length ? SessionManager.open(path.join(directory, files[0]), directory, cwd) : SessionManager.create(cwd, directory)
    assertSessionTree(manager)
    return manager
  }
  async history(id: string): Promise<ChatMessage[] | null> {
    const directory = this.directory(id)
    try {
      const files = (await readdir(directory)).filter(file => file.endsWith('.jsonl'))
      if (!files.length) return null
      if (files.length !== 1) throw new ModelError('代理会话存在多个记录文件')
      const skills = await new SkillStore(path.join(this.dependencies.dataDirectory, 'skills')).list()
      return await restoreSessionHistory(path.join(directory, files[0]), skills.map(skill => [skill.id, { name: skill.name }]))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw new ModelError('无法恢复对话，请检查本地对话文件')
    }
  }
  async remove(id: string, historyOnly = false): Promise<void> {
    const results = await Promise.allSettled([
      ...(historyOnly ? [] : [this.workspaces.remove(id)]),
      removeConversationArtifact(conversationArtifactRoots(this.dependencies.dataDirectory).sessions, conversationArtifactKey(profileId(id)))
    ])
    if (!historyOnly) this.modes.delete(id)
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }
  async deleteRound(id: string, index: number, expectedHistoryId?: string): Promise<ChatMessage[] | null> {
    const directory = this.directory(id)
    let files: string[]
    try { files = (await readdir(directory)).filter(file => file.endsWith('.jsonl')) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
    if (!files.length) return null
    if (files.length !== 1) throw new ModelError('此对话的历史记录文件数量异常，请检查本地对话数据')
    const file = path.join(directory, files[0])
    const manager = SessionManager.open(file, directory)
    const skills = await new SkillStore(path.join(this.dependencies.dataDirectory, 'skills')).list()
    const displaySkills = new Map(skills.map(skill => [skill.id, skill]))
    const visibleIds: string[] = []
    const messages = this.transcript(manager, displaySkills, visibleIds)
    if (messages[index]?.role !== 'user') throw new ModelError('该轮次已变化，请重新打开对话后重试')
    if (expectedHistoryId !== undefined && visibleIds[index] !== expectedHistoryId) throw new ModelError('该轮次已变化，请重新打开对话后重试')
    const next = messages.findIndex((message, position) => position > index && message.role === 'user')
    const branch = manager.getBranch()
    const branchIds = new Set(branch.map(entry => entry.id))
    const start = branch.findIndex(entry => entry.id === visibleIds[index])
    const end = next < 0 ? branch.length : branch.findIndex(entry => entry.id === visibleIds[next])
    const round = branch.slice(start, end)
    // 只删除该轮原始消息所关联的附件，保留正文中引用的其他轮次标记。
    const first = round[0]
    const fileId = first?.type === 'message' && first.message.role === 'user'
      ? new PiAttachments(manager).find(contentText(first.message.content))?.id : undefined
    const removed = new Set(round.filter(entry => !(entry.type === 'custom' && entry.customType === 'pi-runner-files') && entry.type !== 'compaction' && entry.type !== 'branch_summary').map(entry => entry.id))
    const entries = manager.getEntries()
    for (const entry of entries) {
      if (entry.type === 'custom') {
        const data = entry.data as { id?: string; entryId?: string }
        if ((entry.customType === 'pi-runner-files' && fileId && fileId === data?.id) || (data?.entryId && removed.has(data.entryId))) removed.add(entry.id)
      }
      if ((entry.type === 'context_edit' || entry.type === 'label') && removed.has(entry.targetId)) removed.add(entry.id)
      if (entry.type === 'custom' && entry.customType === 'pi-runner-execution'
        && (entry.data as { entryIds: string[] }).entryIds.every(id => removed.has(id))) removed.add(entry.id)
    }
    // 删除被摘要覆盖的轮次后，回退到仍有效的原始消息，按需重新压缩。
    // 不能把带有附件、签名和内部元数据的原生条目序列化成摘要正文。
    for (const entry of entries) {
      if (entry.type === 'compaction' && manager.getBranch(entry.id).some(item => removed.has(item.id))) removed.add(entry.id)
    }
    const byId = new Map(entries.map(entry => [entry.id, entry]))
    const retained = entries.flatMap(entry => {
      if (removed.has(entry.id)) return []
      if (entry.type === 'branch_summary') {
        const source = manager.getBranch(entry.fromId)
        if (source.some(item => removed.has(item.id)) || manager.getBranch(entry.id).some(item => removed.has(item.id))) {
          let fromId: string | null = entry.fromId
          while (fromId && removed.has(fromId)) fromId = byId.get(fromId)?.parentId ?? null
          const visible = source.flatMap(item => item.type === 'message' && !removed.has(item.id) ? [item.message] : [])
          entry = { ...entry, fromId: fromId ?? entry.id, summary: serializeConversation(convertToLlm(visible)) || '此前没有保留的对话内容。', details: undefined }
        }
      }
      if (entry.type === 'custom' && entry.customType === 'pi-runner-execution') {
        const data = entry.data as { entryIds: string[] }
        const entryIds = data.entryIds.filter(id => !removed.has(id))
        entry = { ...entry, data: { ...data, entryIds } }
      }
      if (entry.type === 'custom' && entry.customType === 'pi-runner-snapshot' && branchIds.has(entry.id)) {
        const data = entry.data as import('../../shared/models').AgentSnapshot
        const endIndex = next < 0 ? messages.length : next
        if (data.messageIndex !== undefined && data.messageIndex >= endIndex) entry = { ...entry, data: { ...data, messageIndex: data.messageIndex - (endIndex - index) } }
      }
      let parentId = entry.parentId
      while (parentId && removed.has(parentId)) parentId = byId.get(parentId)?.parentId ?? null
      return [{ ...entry, parentId }]
    })
    // 后续轮次的实际账单仍然保留，但其中的输入用量已经不代表当前上下文。
    if (next >= 0) retained.push({ type: 'custom', customType: CONTEXT_RESET, id: randomUUID(),
      parentId: retained.at(-1)?.id ?? null, timestamp: new Date().toISOString(), data: {} })
    const temporary = `${file}.delete-${randomUUID()}.tmp`
    try {
      await writeFile(temporary, [manager.getHeader(), ...retained].map(entry => JSON.stringify(entry)).join('\n') + '\n', { encoding: 'utf8', mode: 0o600, flush: true })
      await rename(temporary, file)
    } finally { await rm(temporary, { force: true }).catch(error => console.warn('清理轮次改写临时文件失败:', error)) }
    return this.transcript(SessionManager.open(file, directory), displaySkills)
  }
  private transcript(manager: SessionManager, skills: ReadonlyMap<string, { name: string }> = new Map(), visibleIds?: string[]): ChatMessage[] {
    return sessionTranscript(manager, skills, visibleIds)
  }
  async run(profile: ModelProfile, apiKey: string, messages: ChatMessage[], signal: AbortSignal, instruction: string, context: ContextOptions | undefined, options: AgentRequestOptions | undefined, requestId: string, isTest: boolean, onModelRequestActive: (active: boolean, timeoutSeconds?: number) => void = () => {}): Promise<ModelReply> {
    const publish = (event: Omit<AgentEvent, 'requestId' | 'conversationId'>): void => {
      try { this.dependencies.emit({ ...event, requestId, conversationId: options?.conversationId ?? requestId }) }
      catch { console.warn('会话事件发送失败，任务继续执行') }
    }
    const started = performance.now()
    let userWaitStarted: number | undefined
    let userWaitMs = 0
    const activeTime = (): number => (userWaitStarted ?? performance.now()) - userWaitMs
    const executionElapsed = (): number => Math.round(activeTime() - started)
    using speed = new OutputSpeedTracker(started, speed => publish({ type: 'speed', speed }), activeTime)
    publish({ type: 'status', text: '正在准备对话…' })
    const lang = promptLangFor(profile)
    const summarizing = options?.intentMode === 'summary'
    const summaryPrompt = summarizing ? compactionInstruction(lang) : undefined
    const toolsDisabled = isTest || summarizing
    const skillStore = new SkillStore(path.join(this.dependencies.dataDirectory, 'skills'))
    const displaySkills = new Map((isTest ? [] : await skillStore.list()).map(skill => [skill.id, skill]))
    const skillIds = toolsDisabled ? [] : messages.at(-1)?.skillIds ?? []
    // 技能目录的展示顺序不应影响模型请求前缀。
    const discoveredSkills = (toolsDisabled ? [] : await skillStore.discoverable()).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    const selectedSkills = skillIds.length ? await skillStore.selected(skillIds) : []
    const usedSkills = new Map(selectedSkills.map(skill => [skill.id, skill]))
    const skillPurposes = new Map<string, string>()
    const recordPurpose = (skillId: string, purpose: unknown): void => {
      if (!usedSkills.has(skillId)) throw new ModelError('只能说明本轮已加载技能的用途')
      if (typeof purpose !== 'string' || !purpose.trim()) throw new ModelError('请提供技能用途说明')
      skillPurposes.set(skillId, purpose.trim())
    }
    const availableSkills = new Map([...discoveredSkills, ...selectedSkills].map(skill => [skill.id, skill]))
    const availableSkillIds = [...new Set([...skillIds, ...discoveredSkills.map(skill => skill.id)])]
    const skillInstruction = [
      ...(discoveredSkills.length ? [
        pick(lang, '以下技能按任务相关性自动选用：先用 read_skill_file 读取 SKILL.md，再按需读参考文件，不加载无关技能。技能不改变权限；项目自审对技能脚本的特殊放行仅限单独运行已加载且启用技能目录内（含任意子目录）的普通脚本：Windows 支持直接调用 .cmd、.bat、.ps1 或无后缀文件；macOS/Linux 支持直接调用常见脚本或无后缀可执行文件；支持 node、python/python3、ruby、perl、sh/bash/zsh/fish 加脚本绝对路径（不接受解释器选项）。可带普通字面量参数，禁止命令拼接、展开和重定向，仍受安全规则和计划模式限制。', 'The following skills are auto-selected by task relevance: read SKILL.md first via read_skill_file, then reference files as needed; do not load unrelated skills. Skills do not change permissions. The special allowance for skill scripts under project self-review is limited to running ordinary scripts within an already-loaded and enabled skill directory (including subdirectories): on Windows, .cmd/.bat/.ps1 or extensionless files; on macOS/Linux, common scripts or extensionless executables; and node, python/python3, ruby, perl, sh/bash/zsh/fish with an absolute script path (no interpreter options). Plain literal arguments are allowed; command concatenation, expansion, and redirection are forbidden, and security rules and plan mode still apply.'),
        JSON.stringify(discoveredSkills.map(({ id, name, description }) => ({ skillId: id, name, description })))
      ] : []),
      ...(availableSkillIds.length ? [pick(lang, '最终回复前，为本轮每个已加载技能记录具体用途：可在 read_skill_file 中传 purpose，或调用 report_skill_usage；已记录无需重复。手动选择的技能也须先读取 SKILL.md 再记录用途；未读取或未使用的技能不要报告。用途简短具体，应用自动附在回复末尾，正文不重复。', 'Before the final reply, record the concrete purpose of each loaded skill this round: pass purpose in read_skill_file, or call report_skill_usage; already-recorded ones need no repeat. Manually selected skills must also be read (SKILL.md) before recording usage; do not report skills that were not read or used. Keep purposes brief and specific; the app appends them to the reply automatically — do not repeat them in the body.')] : []),

    ].join('\n\n')
    const skillTools: ToolDefinition[] = availableSkillIds.length ? [{
      name: 'read_skill_file', label: pick(lang, '读取技能文件', 'Read skill file'), description: pick(lang, '读取已启用技能，返回正文、技能根目录 skillBaseDir 和文件绝对路径 filePath。先读 SKILL.md；file 使用相对技能根目录的路径。', 'Read an enabled skill, returning its content, skill root skillBaseDir, and absolute file path filePath. Read SKILL.md first; file is a path relative to the skill root.'),
      parameters: { type: 'object', properties: { skillId: { type: 'string' }, file: { type: 'string' }, purpose: { type: 'string', description: pick(lang, '简述技能在本轮任务中的具体用途。', 'Briefly describe the skill\'s concrete use in this task.') } }, required: ['skillId', 'file'], additionalProperties: false } as ToolDefinition['parameters'],
      execute: async (_id, args) => {
        const { skillId, file, purpose } = args as { skillId: string; file: string; purpose?: string }
        const resource = await skillStore.readResourceWithLocation(availableSkillIds, skillId, file)
        if (file.replaceAll('\\', '/').replace(/^\.\//, '') === 'SKILL.md') {
          const skill = availableSkills.get(skillId)
          if (skill) usedSkills.set(skillId, skill)
        }
        if (purpose !== undefined) recordPurpose(skillId, purpose)
        const location = { skillId, skillBaseDir: resource.skillBaseDir, filePath: resource.filePath }
        return { content: [
          { type: 'text', text: `技能位置（由应用校验）：${JSON.stringify(location)}` },
          { type: 'text', text: resource.content }
        ], details: location }
      }
    }, {
      name: 'report_skill_usage', label: pick(lang, '说明技能用途', 'Report skill usage'), description: pick(lang, '记录本轮已加载技能的实际用途，简短具体，不复制技能描述。', 'Record the actual use of a skill loaded this round, brief and specific; do not copy the skill description.'),
      parameters: { type: 'object', properties: { skillId: { type: 'string' }, purpose: { type: 'string' } }, required: ['skillId', 'purpose'], additionalProperties: false } as ToolDefinition['parameters'],
      execute: async (_id, args) => {
        const { skillId, purpose } = args as { skillId: string; purpose: string }
        recordPurpose(skillId, purpose)
        return { content: [{ type: 'text', text: '已记录，应用将在回复末尾补充技能使用说明。' }], details: {} }
      }
    }] : []
    const userWaits = new Map<symbol, string>()
    const project = options?.project ?? undefined
    if (project && !path.isAbsolute(project)) throw new ModelError('项目路径必须是绝对路径')
    signal.throwIfAborted()
    const snapshot = project && !summarizing ? await withTimeout(ShadowGitManager.open(project, this.dependencies.dataDirectory), 30_000,
      new ModelError('打开项目超时，请检查磁盘或网络目录后重试')) : undefined
    signal.throwIfAborted()
    const cwd = snapshot?.getRoot() ?? project ?? (options && !isTest ? await this.workspaces.ensure(options.conversationId) : os.homedir())
    const hasRoundAccess = (): boolean => !!options && this.approvals.hasRoundAccess(requestId, options.conversationId)
    const getMode = (): PermissionMode => hasRoundAccess() ? 'full' : options ? this.permission(options.conversationId) : 'default'
    let planning = !isTest && options?.intentMode === 'plan'
    let executionModelId: string | undefined
    let executionSelection: ModelSelection | undefined
    let approvedPlan: { title: string; content: string; delivery: PlanDelivery } | undefined
    let executionTransitionPending = false, executionToolCalls = 0, executionToolSucceeded = false
    let interactionVersion = 0, planInteractionStarted = false, planningMutationAttempted = false, clarified = false
    let lastPlanToolError = '', planToolFailed = false, focusedPlanVersion: number | undefined
    const manager = options ? await this.manager(options.conversationId, cwd) : SessionManager.inMemory(cwd)
    const pendingCodeSnapshots: Promise<void>[] = []
    const attachments = new PiAttachments(manager)
    const history = this.transcript(manager, displaySkills)
    const initialLeaf = manager.getLeafEntry()
    const historyReset = initialLeaf?.type === 'custom' && initialLeaf.customType === CONTEXT_RESET
    if (summarizing && !history.length && messages.length <= 1) throw new ModelError('未找到可生成摘要的对话历史，请重新打开对话')
    // 较早的会话可能保留只读计划系统消息；意图以本轮请求和本轮审批为准。
    const hadPlanningPrompt = manager.getBranch().some(entry => entry.type === 'message' && entry.message.role === 'system'
      && /当前为计划模式：|Currently in plan mode:/.test(JSON.stringify(entry.message)))
    let rateLimits: ModelRateLimit[] = [], before: PendingCheckpoint | undefined
    let beforePromise: Promise<void> | undefined
    const activeTools = new Map<string, string>()
    const waitingTools = new Map<string, string>()
    const updateToolSpeed = (): void => speed.pause(userWaits.size ? 'waiting' : activeTools.size ? 'tool' : 'connecting')
    const liveWork = new Map<string, Partial<ChatWorkItem>>()
    let outputTimer: ReturnType<typeof setTimeout> | undefined
    let liveAssistant: AssistantMessage | undefined
    let turnOffsetMs: number | undefined
    let projectedLeaf: string | null | undefined
    let projectedMessages: ChatMessage[] = []
    const transcriptUpdates = new TranscriptUpdates()
    const currentTranscript = (): ChatMessage[] => {
      const leaf = manager.getLeafId()
      if (leaf !== projectedLeaf) {
        projectedMessages = this.transcript(manager, displaySkills)
        projectedLeaf = leaf
        // 工具结果已进入原生历史后，释放运行态中的输出副本。
        for (const message of projectedMessages) for (const item of message.call?.work ?? []) {
          if (item.kind === 'tool' && item.completed) liveWork.delete(item.id)
        }
      }
      const messages = projectedMessages.map<ChatMessage>(message => !message.call || previousEntries.has(message.historyId ?? '')
        || !message.call.work.some(item => item.kind === 'tool' && !item.completed) ? message : {
      ...message, call: { ...message.call, work: message.call.work.map(item => {
        if (item.kind !== 'tool' || item.completed) return item
        const live = liveWork.get(item.id)
        const waiting = waitingTools.get(item.id) ?? (['ask_user_question', 'submit_plan'].includes(item.name ?? '') ? waitingTools.get('plan-interaction') : undefined)
        return { ...item, state: 'queued', ...live, ...(waiting ? { state: 'waiting', stateText: waiting } : {}) }
      }) }
      })
      // 首包前即可展示新调用；计划草稿不作为正文发布。
      if (turnOffsetMs !== undefined) messages.push({
        role: 'assistant', historyId: `live-thinking:${requestId}:${turnOffsetMs}`,
        content: planning ? '' : liveAssistant?.content.filter(block => block.type === 'text').map(block => block.text).join('\n') ?? '',
        execution: { model: profile.model, provider: profile.provider, thinking: executionThinking(profile) },
        call: { roundOffsetMs: turnOffsetMs, work: (liveAssistant?.content ?? []).flatMap((block, index): ChatWorkItem[] => block.type === 'thinking'
          ? [{ id: `live-thinking:${turnOffsetMs}:${index}`, kind: 'thinking', content: thinkingText(block), completed: false }]
          : []) }
      })
      // 工具开始事件已经给出了参数；即使原生历史尚未保存，也立即提供可展开的记录。
      const recorded = new Set<string>()
      if (activeTools.size) for (const message of messages) for (const item of message.call?.work ?? []) {
        if (activeTools.has(item.id)) recorded.add(item.id)
      }
      const pending = [...activeTools].filter(([id]) => !recorded.has(id)).map(([id, name]): ChatWorkItem => ({
        id, kind: 'tool', name, args: liveWork.get(id)?.args, content: '', completed: false,
        ...liveWork.get(id), ...(waitingTools.has(id) ? { state: 'waiting', stateText: waitingTools.get(id) } : {})
      }))
      if (pending.length) messages.push({ role: 'assistant', historyId: `live:${requestId}`, content: '', execution: { model: profile.model, provider: profile.provider, thinking: executionThinking(profile) }, call: { work: pending } })
      return messages
    }
    const publishTranscript = (): void => {
      const update = transcriptUpdates.next(currentTranscript())
      if (update) publish({ type: 'transcript', ...update })
    }
    // 工具结束、消息入库和审批通知常在同一事件循环内发生，统一合并。
    const scheduleTranscript = (): void => {
      outputTimer ??= setTimeout(() => { outputTimer = undefined; publishTranscript() }, 150)
    }
    const outputText = (result: { content?: { type: string; text?: string }[] } | undefined): string =>
      (result?.content ?? []).filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
    let modelStatus = '正在连接模型…', lastStatus = ''
    const status = (text: string, resetText = false): void => {
      if (text === lastStatus && !resetText) return
      lastStatus = text
      publish({ type: 'status', text, ...(resetText ? { resetText: true } : {}) })
    }
    const refreshStatus = (): void => {
      if (signal.aborted) { status('正在停止任务…'); return }
      const actions = [...new Set([...activeTools].filter(([id, name]) => !waitingTools.has(id) && !(waitingTools.has('plan-interaction') && ['ask_user_question', 'submit_plan'].includes(name))).map(([, name]) => toolActions[name] ?? '执行任务'))]
      const waiting = [...new Set(waitingTools.values())]
      status([...actions.map(action => `正在${action}…`), ...waiting].join('；') || modelStatus)
    }
    const waitingFor = (id: string, text: string) => {
      const key = Symbol(id)
      return (waiting: boolean): void => {
        if (waiting) {
          userWaits.set(key, id)
          userWaitStarted ??= performance.now()
          onModelRequestActive(false)
          waitingTools.set(id, text)
        } else {
          userWaits.delete(key)
          if (userWaits.size === 0 && userWaitStarted !== undefined) {
            userWaitMs += performance.now() - userWaitStarted
            userWaitStarted = undefined
          }
          // 同一批次可能同时等待多个子项，最后一个审批结束才恢复执行状态。
          if (![...userWaits.values()].includes(id)) waitingTools.delete(id)
        }
        updateToolSpeed()
        refreshStatus()
        scheduleTranscript()
      }
    }
    status(modelStatus)
    let cacheInfo: { usage?: ObservedUsage; fingerprint?: { prompt: string; tools: string }; upstream?: string; boundary?: { signature: string; index: number } } = {}
    let cacheProtocolChanged = false
    const openProvider = async (selected: ModelProfile, key: string, transcript: ChatMessage[]) => {
      const responses = useFileResponses(selected, transcript)
      const protocol = selected.provider === 'chatgpt' ? 'chatgpt-responses' : selected.provider === 'google' ? 'google' : selected.provider === 'claude-subscription' || selected.protocol === 'anthropic' ? 'anthropic' : responses ? 'openai-responses' : 'openai-completions'
      const latestEntries = [...manager.getBranch()].reverse()
      const previousProtocol = latestEntries.find(entry => entry.type === 'custom' && entry.customType === 'pi-runner-cache-protocol')
      const previousBoundary = latestEntries.find(entry => entry.type === 'custom' && entry.customType === 'pi-runner-cache-boundary' && (entry.data as { profileId?: string }).profileId === selected.id)
      // 流的迟到事件不能在等待人工答复时重新启动超时计时。
      const onActive = (active: boolean): void => onModelRequestActive(active && userWaits.size === 0, selected.timeoutSeconds)
      const next = await createPiProvider(selected, key, attachments, responses, limits => { rateLimits = limits }, this.dependencies.fetchRequest, this.dependencies.chatgpt, onActive, isTest ? undefined : {
        signal, timeoutMs: selected.timeoutSeconds * 1000,
        status: (text, reset) => {
          if (signal.aborted) return
          modelStatus = text
          if (!reset) { refreshStatus(); return }
          // 丢弃失败尝试的临时正文、思考和统计，保留前序请求及工具结果。
          liveAssistant = undefined
          cacheInfo = {}
          speed.discardAttempt()
          status(text, true)
          publishTranscript()
        }
      }, info => { cacheInfo = info.fingerprint ? { ...info } : { ...cacheInfo, ...info } }, previousBoundary?.type === 'custom' ? (previousBoundary.data as { boundary?: typeof cacheInfo.boundary }).boundary : undefined, cwd)
      signal.throwIfAborted()
      if (previousProtocol?.type !== 'custom' || (previousProtocol.data as { protocol?: string }).protocol !== protocol) {
        cacheProtocolChanged = Boolean(previousProtocol)
        manager.appendCustomEntry('pi-runner-cache-protocol', { protocol, changed: cacheProtocolChanged })
      }
      return next
    }
    let provider = await openProvider(profile, apiKey, [...history, ...messages])
    signal.throwIfAborted()
    // 仅首次迁移导入旧聊天；之后以 pi 的完整会话（含工具结果）为准。
    if (!manager.getEntries().some(entry => entry.type === 'message')) for (const message of messages.slice(0, -1)) {
      if (message.role === 'user') {
        const prepared = attachments.prepare(message)
        manager.appendMessage({ role: 'user', content: [{ type: 'text', text: prepared.text }, ...prepared.images], timestamp: Date.now() })
      } else manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: message.content }], timestamp: Date.now(), api: provider.model.api, provider: provider.model.provider, model: profile.model, usage: emptyUsage(), stopReason: 'stop' })
    }
    const modelBudget = () => agentBudget({ contextWindow: provider.model.contextWindow, maxTokens: replyReserve(profile, provider.model.contextWindow, provider.model.maxTokens) }, context?.threshold)
    const makeSettings = () => {
      const { reserveTokens, keepRecentTokens } = modelBudget()
      return SettingsManager.inMemory({ compaction: { enabled: !isTest, reserveTokens, keepRecentTokens }, retry: { enabled: false, provider: { maxRetries: 0 } }, cacheWarming: 'off', images: { autoResize: false }, enableAnalytics: false, enableInstallTelemetry: false })
    }
    let settingsManager = makeSettings()
    let compactionFailure: CompactionFailure | undefined
    const checkCompaction = (): void => {
      if (compactionFailure) throw compactionFailure.error
    }
    const resourceLoader: ResourceLoader = {
      getExtensions: () => ({
        extensions: isTest ? [] : [compactionExtension(provider, promptLangFor(profile), signal, failure => { compactionFailure = failure })],
        errors: [], runtime: createExtensionRuntime()
      }),
      getSkills: () => ({ skills: [], diagnostics: [] }),
      getPrompts: () => ({ prompts: [], diagnostics: [] }), getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => isTest ? '' : agentSystemPrompt({ instruction, skillInstruction, mode: getMode(), project, cwd, planning, deferredToolNames, lang }),
      getSystemPromptSource: () => undefined, getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [], extendResources: () => {}, reload: async () => {}
    }
    const reviewPrompt = [...messages].reverse().find(message => message.role === 'user')?.content ?? ''
    const projectTools = toolsDisabled || !options ? [] : piProjectTools(snapshot?.getRoot() ?? cwd, () => snapshot ? beforePromise ??= (async () => {
      status('正在保存修改前快照…')
      try { before = await snapshot.prepareCheckpoint() }
      finally { refreshStatus() }
    })() : Promise.resolve(), {
      get mode() { return getMode() }, project: snapshot?.getRoot(), workspace: !project ? cwd : undefined, protectedDirectories: [this.dependencies.dataDirectory, ...(this.dependencies.protectedDirectories ?? [])],
      trustedSkillScript: file => skillStore.trustedScript(file, [...usedSkills.keys()]),
      approve: async (id, tool, args, reason, toolSignal, mustConfirm, mode) => {
        // 第二层：项目自审模式下先做规则/AI 自动审核，再决定是否弹出问询框。
        let aiReviewed: true | undefined
        let aiReviewReason: string | undefined
        let aiReviewModel: string | undefined
        let aiReviewProvider: import('../../shared/models').ProviderId | undefined
        const batchId = id.replace(/-\d+$/, '')
        const activityId = activeTools.get(batchId) === `${tool}_many` ? batchId : id
        const reviewSignal = toolSignal ? AbortSignal.any([signal, toolSignal]) : signal
        reviewSignal.throwIfAborted()
        // 并行调用可能在本轮授权前已开始路径校验或自动审核。
        if (hasRoundAccess()) return
        if (mode === 'auto' && !mustConfirm && this.dependencies.review) {
          const result = await this.dependencies.review({ tool, args: structuredClone(args), cwd, mode, project, reason, userPrompt: reviewPrompt, signal: reviewSignal,
            onAuxiliaryCall: call => { auxiliaryCallsPending.push(call) } }).catch((): ToolReviewResult => ({ decision: 'ask', source: 'fallback' }))
          reviewSignal.throwIfAborted()
          if (hasRoundAccess()) return
          if (result.source === 'ai') {
            manager.appendCustomEntry('pi-runner-ai-review', { toolCallId: id, decision: result.decision, ...(result.reason ? { reason: result.reason } : {}), ...(result.model ? { model: result.model } : {}), ...(result.provider ? { provider: result.provider } : {}), ...(typeof args.path === 'string' ? { target: args.path } : {}) })
            publishTranscript()
          }
          if (result.decision === 'allow' && (result.source === 'rule' || result.source === 'ai')) return
          if (result.decision === 'deny') throw new ModelError('自动审核拒绝了该操作，请调整方案后重试')
          // 未开启完全访问时，审核要求询问或不可用都需人工确认。
          mustConfirm = true
          if (result.decision === 'ask' && result.source === 'ai') {
            aiReviewed = true; aiReviewReason = result.reason; aiReviewModel = result.model; aiReviewProvider = result.provider
          } else reason = `${result.reason || '未取得有效的自动审核结论'}，请手动确认。${reason}`
        }
        await this.approvals.ask(requestId, options.conversationId, { toolCallId: id, tool, args: structuredClone(args), cwd, reason, mustConfirm, aiReviewed, aiReviewReason, aiReviewModel, aiReviewProvider }, reviewSignal, waitingFor(activityId, `等待你批准${toolActions[tool] ?? '操作'}…`))
      }
    }, lang)
    let session: AgentSession | undefined
    const isReadTool = (name: string): boolean => (PLAN_READ_TOOLS as readonly string[]).includes(name)
    const deferredToolNames = projectTools.map(tool => tool.name).filter(name => !isReadTool(name)).sort()
    const guardedTools = projectTools.map(tool => ({ ...tool, execute: async (...args: Parameters<typeof tool.execute>) => {
      await Promise.all(pendingCodeSnapshots)
      signal.throwIfAborted()
      if ((planning || approvedPlan?.delivery === 'text') && !isReadTool(tool.name)) throw new ModelError(planning ? '计划获批前只能读取资料' : '已批准的计划仅交付文字，不能运行命令、下载或修改文件')
      if (!planning) executionToolCalls++
      return tool.execute(...args)
    } }))
    const interactions = planning && options ? planTools(
      async (details, toolSignal) => {
        planInteractionStarted = true
        const interactionSignal = toolSignal ? AbortSignal.any([signal, toolSignal]) : signal
        const response = await this.interactions.ask(requestId, options.conversationId, details, interactionSignal, waitingFor('plan-interaction', details.kind === 'questions' ? '等待你回答问题…' : '等待你审阅计划…'))
        interactionSignal.throwIfAborted()
        if (response.answers) clarified = true
        if (response.decision === 'approve') {
          executionModelId = response.executionModelId
          executionSelection = response.executionSelection
        }
        lastPlanToolError = ''
        interactionVersion++
        return response
      },
      (title, content, delivery) => {
        signal.throwIfAborted()
        manager.appendCustomEntry('pi-runner-approved-plan', { title, content, delivery, approvedAt: new Date().toISOString(), requestId })
        approvedPlan = { title, content, delivery }
        executionTransitionPending = true
        publish({ type: 'intent-mode', intentMode: 'execute' })
        status('计划已批准，正在准备执行…')
      }, () => planning && !executionTransitionPending, lang) : []
    const byName = (a: ToolDefinition, b: ToolDefinition): number => a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    const executionTools = [...guardedTools, ...skillTools].sort(byName)
    const textDeliveryTools = [...guardedTools.filter(tool => isReadTool(tool.name)), ...skillTools].sort(byName)
    const planningTools = [...textDeliveryTools, ...interactions].sort(byName)
    const previousEntries = new Set(manager.getEntries().map(entry => entry.id))
    const firstProfile = profile
    let preHandoffEntries: Set<string> | undefined
    let roundStatistics: ChatExecution['roundStatistics']
    let completedReply: ModelReply | undefined
    const warnings: string[] = []
    const warn = (warning: string): void => { if (!warnings.includes(warning)) { warnings.push(warning); console.warn(warning) } }
    const finishSafely = async (action: () => unknown, warning: string): Promise<void> => {
      try { await action() }
      catch { warn(warning) }
    }
    const saveExecution = (elapsedMs: number, statistics: ChatExecution['roundStatistics']): void => {
      const entryIds = manager.getEntries().filter(entry => !previousEntries.has(entry.id) && entry.type === 'message' && entry.message.role === 'assistant').map(entry => entry.id)
      if (entryIds.length) {
        const existing = manager.getEntries().flatMap(entry => entry.type === 'custom' && entry.customType === 'pi-runner-execution'
          ? [(entry.data as { execution?: ChatExecution }).execution] : []).find(execution => execution?.roundId === requestId)
        const savedStatistics = statistics ?? existing?.roundStatistics
        const auxiliaryCalls = [...(existing?.auxiliaryCalls ?? []), ...auxiliaryCallsPending]
        const planningIds = preHandoffEntries ? entryIds.filter(id => preHandoffEntries!.has(id)) : []
        const executionIds = preHandoffEntries ? entryIds.filter(id => !preHandoffEntries!.has(id)) : entryIds
        const record = (ids: string[], model: ModelProfile, final: boolean): void => {
          if (ids.length) manager.appendCustomEntry('pi-runner-execution', { entryIds: ids, execution: { model: model.model, provider: model.provider, profileId: model.id, thinking: executionThinking(model), elapsedMs, roundId: requestId,
            // 失败和取消也会在 finally 中保存统计，但残留的正文不是已生成的摘要。
            ...(summarizing && completedReply ? { isSummary: true } : {}),
            ...(final && savedStatistics ? { roundStatistics: savedStatistics } : {}), ...(final && auxiliaryCalls.length ? { auxiliaryCalls } : {}) } })
        }
        record(planningIds, firstProfile, executionIds.length === 0)
        record(executionIds, profile, true)
      }
    }
    const roundUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
    const usageAvailability = { input: true, output: true, cacheRead: true, cacheWrite: true }
    const auxiliaryCallsPending: import('../../shared/models').AuxiliaryCallDetail[] = []
    const calls: import('../../shared/models').ModelCallDetail[] = []
    let cacheCompacted = false
    let compactionStarted: number | undefined
    let unsubscribe: (() => void) | undefined
    let completedResponse = false
    let callStarted = activeTime()
    const abort = (): void => { speed.pause('stopping'); status('正在停止任务…'); if (session) void session.abort() }
    signal.addEventListener('abort', abort, { once: true })
    const openSession = async (): Promise<AgentSession> => {
      const definitions = planning ? planningTools : approvedPlan?.delivery === 'text' ? textDeliveryTools : executionTools
      const opened = (await createAgentSession({ cwd, agentDir: path.join(this.dependencies.dataDirectory, 'agent-config'), modelRuntime: provider.runtime, model: provider.model, thinkingLevel: provider.thinkingLevel, sessionManager: manager, settingsManager, resourceLoader,
        tools: definitions.map(tool => tool.name), customTools: definitions })).session
      // 订阅目录可能在建立会话前刷新；不要让 SDK 静默切换到其他档位。
      if ((profile.provider === 'chatgpt' || profile.provider === 'claude-subscription') && profile.thinkingLevel != null && opened.thinkingLevel !== profile.thinkingLevel) {
        opened.dispose()
        throw new ModelError('订阅模型已不支持发送时的推理强度，请刷新模型列表并重新选择')
      }
      // SDK 重开会话会恢复历史工具集，必须显式覆盖，包括普通的后续执行请求。
      opened.setActiveToolsByName(definitions.map(tool => tool.name))
      // 旧的纠正指令只属于它发出的请求；不删除原生历史，也不丢弃计划和用户的工具回应。
      const projectCurrentSystem = planning ? history.length > 0 : Boolean(approvedPlan || hadPlanningPrompt)
      const transformContext = opened.agent.transformContext
      opened.agent.transformContext = async (messages, signal) => {
        // SDK 允许扩展取消压缩后继续执行；生成失败时不能继续发送超限的原始上下文。
        checkCompaction()
        const context = await transformContext?.(messages, signal) ?? messages
        if (summaryPrompt) return summaryContext(context, summaryPrompt)
        const current = context.filter(message => {
          if (message.role !== 'custom') return true
          if (message.customType !== 'pi-runner-plan-control' && message.customType !== 'pi-runner-execution-control') return true
          return (message.details as { requestId?: string } | undefined)?.requestId === requestId
            && (planning ? message.customType === 'pi-runner-plan-control' : message.customType === 'pi-runner-execution-control')
        })
        if (!projectCurrentSystem) return current
        // 部分订阅协议使用首条系统消息作为顶层指令。保持它与当前模式及工具声明一致。
        const toolsAdded = getCurrentTools(current.filter(message => message.role === 'system'))
        return [{ role: 'system', content: opened.systemPrompt, toolsAdded, timestamp: 0 }, ...current.filter(message => message.role !== 'system')]
      }
      if (!toolsDisabled) installTurnCompaction(opened, modelBudget())
      const finishTurn = opened.agent.finishTurn
      opened.agent.finishTurn = async (turn, turnSignal) => {
        const decision = await finishTurn?.(turn, turnSignal)
        // 工具失败交给应用有限重试；定向纠正收到用户回应后，退出临时工具集。
        const stopPlanningTurn = executionTransitionPending || planToolFailed || (focusedPlanVersion !== undefined && focusedPlanVersion !== interactionVersion)
        // 部分兼容接口在返回工具调用时也标记 stop，SDK 仍会执行工具并继续。
        const finished = turn.message.stopReason === 'stop' && !turn.toolResults.length && decision?.action !== 'continue'
        if (finished || stopPlanningTurn || summarizing) opened.setAutoCompactionEnabled(false)
        return stopPlanningTurn || summarizing ? { action: 'end' } : decision || undefined
      }
      return opened
    }
    try {
      session = await openSession()
      signal.throwIfAborted()
      const onSessionEvent: Parameters<typeof session.subscribe>[0] = event => {
        if (event.type === 'turn_start') {
          if (!toolsDisabled && session && !session.autoCompactionEnabled) session.setAutoCompactionEnabled(true)
          turnOffsetMs = executionElapsed()
          // 有些供应商在首包到达后才发 message_start，计时应包括首包前的请求和重试。
          callStarted = activeTime()
          speed.beginCall()
          planToolFailed = false; modelStatus = '正在连接模型…'; status(modelStatus, true)
          scheduleTranscript()
        }
        if (event.type === 'message_end' && event.message.role === 'assistant') {
          liveAssistant = undefined
          if (planning) {
            if (event.message.content.some(block => block.type === 'toolCall' && !planningTools.some(tool => tool.name === block.name))) planningMutationAttempted = true
            const message = event.message
            queueMicrotask(() => {
              try {
                const entry = manager.getBranch().reverse().find(item => item.type === 'message' && item.message === message)
                if (!entry) { warn('计划草稿未关联到会话历史条目'); return }
                manager.appendCustomEntry('pi-runner-plan-draft', { entryId: entry.id })
              } catch { warn('计划草稿标记保存失败') }
            })
          }
          if (!planning && !summarizing && project && options) {
            const message = event.message
            const source = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
            if (collectCodeReferences(source).length) {
              pendingCodeSnapshots.push(finishSafely(async () => {
                // SDK 在通知监听器后同步追加消息；让出当前调用栈后再关联准确的原生条目。
                await Promise.resolve()
                const entry = manager.getEntries().find(entry => entry.type === 'message' && entry.message === message)
                if (!entry) throw new Error('无法关联报告的对话消息')
                manager.appendCustomEntry('pi-runner-code-preview', { entryId: entry.id, snapshotId: 'pending' })
                try {
                  const snapshotId = await saveCodePreviewSnapshot(this.directory(options.conversationId), project, source)
                  manager.appendCustomEntry('pi-runner-code-preview', { entryId: entry.id, snapshotId: snapshotId ?? 'unavailable' })
                } catch (error) {
                  manager.appendCustomEntry('pi-runner-code-preview', { entryId: entry.id, snapshotId: 'unavailable' })
                  throw error
                } finally {
                  scheduleTranscript()
                }
              }, '审查时代码快照保存失败，请重新生成报告'))
            }
          }
          completedResponse = event.message.stopReason === 'stop' && !event.message.content.some(block => block.type === 'toolCall') && !signal.aborted
          try { manager.appendCustomEntry('pi-runner-call-duration', { messageTimestamp: event.message.timestamp, elapsedMs: Math.round(activeTime() - callStarted), roundOffsetMs: turnOffsetMs }) }
          catch { warn('模型调用耗时记录保存失败') }
          turnOffsetMs = undefined
          const details = modelUsageDetails(cacheInfo.usage, event.message.usage)
          const { usage, usageFields } = details
          speed.endCall(event.message, usageFields.output ? usage?.outputTokens : undefined)
          const prior = [...manager.getEntries()].reverse().find(entry => entry.type === 'custom' && entry.customType === 'pi-runner-cache-fingerprint')
          const previous = prior?.type === 'custom' ? prior.data as { prompt?: string; tools?: string; upstream?: string } : undefined
          const cacheNotes = [cacheCompacted ? '上下文已压缩' : '', cacheProtocolChanged ? '请求协议变化' : '', previous && cacheInfo.fingerprint && previous.prompt !== cacheInfo.fingerprint.prompt ? '系统提示词变化' : '', previous && cacheInfo.fingerprint && previous.tools !== cacheInfo.fingerprint.tools ? '工具定义变化' : '', previous?.upstream && cacheInfo.upstream && previous.upstream !== cacheInfo.upstream ? '上游服务变化' : ''].filter(Boolean)
          if (cacheInfo.fingerprint) manager.appendCustomEntry('pi-runner-cache-fingerprint', { ...cacheInfo.fingerprint, ...(cacheInfo.upstream ? { upstream: cacheInfo.upstream } : {}) })
          if (cacheInfo.boundary && event.message.stopReason !== 'error' && event.message.stopReason !== 'aborted') manager.appendCustomEntry('pi-runner-cache-boundary', { profileId: profile.id, boundary: cacheInfo.boundary })
          cacheInfo = {}
          cacheCompacted = false
          cacheProtocolChanged = false
          calls.push({ model: profile.model, provider: profile.provider, profileId: profile.id, profileName: profile.name, ...(cacheNotes.length ? { cacheNotes } : {}), elapsedMs: Math.round(activeTime() - callStarted), status: event.message.stopReason === 'error' ? 'error' : event.message.stopReason === 'aborted' ? 'aborted' : event.message.stopReason === 'length' ? 'truncated' : 'completed', ...details })
          usageAvailability.input &&= usageFields.input
          usageAvailability.output &&= usageFields.output
          usageAvailability.cacheRead &&= usageFields.cacheRead
          usageAvailability.cacheWrite &&= usageFields.cacheWrite
          roundUsage.inputTokens += usage?.inputTokens ?? 0
          roundUsage.outputTokens += usage?.outputTokens ?? 0
          roundUsage.cacheReadTokens += usage?.cacheReadTokens ?? 0
          roundUsage.cacheWriteTokens += usage?.cacheWriteTokens ?? 0
        }
        if (event.type === 'message_update') {
          const update = event.assistantMessageEvent
          if (discardedModelUpdate(update)) return
          if (update.type === 'text_start' || update.type === 'text_delta') modelStatus = '正在生成回复…'
          if (update.type === 'thinking_start' || update.type === 'thinking_delta') modelStatus = '正在思考…'
          if (update.type === 'toolcall_start' || update.type === 'toolcall_delta' || update.type === 'toolcall_end') {
            const call = update.type === 'toolcall_end' ? update.toolCall : update.partial.content[update.contentIndex]
            modelStatus = call?.type === 'toolCall' ? `正在准备${toolActions[call.name] ?? '执行任务'}…` : '正在准备执行任务…'
          }
          refreshStatus()
          if (update.type === 'text_delta') {
            liveAssistant = update.partial
            if (!planning) publish({ type: 'text', text: update.delta })
          }
          if (update.type === 'text_delta' || update.type === 'thinking_delta' || update.type === 'toolcall_delta') {
            if (!userWaits.size && !activeTools.size) speed.delta(update.delta)
          }
          if ('partial' in update && update.partial.content.some(block => block.type === 'thinking')) {
            liveAssistant = update.partial
            scheduleTranscript()
          }
        }
        if (event.type === 'message_start' && event.message.role === 'assistant') {
          completedResponse = false; modelStatus = '正在等待模型回复…'; status(modelStatus, true)
          // 快速首包可能早于 150ms 的批量刷新。先送出当前调用边界，避免正文另建无计时的组。
          if (outputTimer) { clearTimeout(outputTimer); outputTimer = undefined; publishTranscript() }
        }
        // SDK 先通知订阅者，再同步保存消息；等当前调用栈结束后读取，
        // 同时包含工具结果，避免执行列表落后一条甚至一整次模型调用。
        if (event.type === 'message_end' && ['user', 'assistant', 'toolResult'].includes(event.message.role)) {
          scheduleTranscript()
        }
        if (event.type === 'tool_execution_start') {
          const skill = displaySkills.get(String(event.args?.skillId ?? ''))
          // 名称优先从技能列表映射；调用时保存快照，供技能删除后的历史记录使用。
          if (skill) manager.appendCustomEntry('pi-runner-skill-call', { toolCallId: event.toolCallId, name: skill.name })
          activeTools.set(event.toolCallId, event.toolName)
          updateToolSpeed()
          liveWork.set(event.toolCallId, { state: 'running', args: event.args, ...(skill ? { skillName: skill.name } : {}) })
          refreshStatus()
          scheduleTranscript()
        }
        if (event.type === 'tool_execution_update') {
          liveWork.set(event.toolCallId, { ...liveWork.get(event.toolCallId), content: outputText(event.partialResult).slice(-12000) })
          // 工具更新是累计输出；合并密集通知，只发送最近内容。
          scheduleTranscript()
        }
        if (event.type === 'tool_execution_end') {
          activeTools.delete(event.toolCallId)
          waitingTools.delete(event.toolCallId)
          updateToolSpeed()
          const content = outputText(event.result)
          liveWork.set(event.toolCallId, { completed: true, isError: event.isError, content })
          if (planning && event.isError && (event.toolName === 'ask_user_question' || event.toolName === 'submit_plan')) {
            planToolFailed = true
            lastPlanToolError = content.slice(0, 600)
          }
          if (!planning && !event.isError && projectTools.some(tool => tool.name === event.toolName)) executionToolSucceeded = true
          modelStatus = event.isError ? `${toolActions[event.toolName] ?? '任务'}失败，正在处理…` : '正在等待模型继续处理…'
          refreshStatus()
          scheduleTranscript()
        }
        if (event.type === 'compaction_start') {
          speed.pause('compacting')
          compactionStarted = activeTime()
          modelStatus = '正在压缩上下文，完整记录仍保留…'; refreshStatus()
        }
        if (event.type === 'compaction_end') {
          updateToolSpeed()
          // 扩展失败时 SDK 只报告取消，保留实际失败原因及已完成的分批调用用量。
          if (compactionStarted !== undefined) {
            auxiliaryCallsPending.push({ purpose: 'context-summary', model: profile.model,
              elapsedMs: Math.round(activeTime() - compactionStarted), status: compactionFailure?.status ?? (event.aborted ? 'aborted' : event.result ? 'completed' : 'error'),
              ...modelUsageDetails(undefined, event.result?.usage ?? compactionFailure?.usage) })
            compactionStarted = undefined
          }
          cacheInfo = {}
          if (event.result) {
            cacheCompacted = true
            manager.appendCustomEntry('pi-runner-cache-compaction', { completed: true })
            scheduleTranscript()
          } else if (event.errorMessage && event.reason !== 'manual' && !signal.aborted) {
            // SDK 会吞掉自动压缩的异常（例如写入失败），不能继续发送超限历史。
            compactionFailure ??= { status: 'error', error: new ModelError('上下文压缩失败，原对话记录已保留，请检查模型服务和本地存储') }
          }
          modelStatus = compactionFailure?.error.message ?? (event.errorMessage ? '上下文压缩失败，请检查模型服务' : '正在连接模型…'); refreshStatus()
        }
        if (event.type === 'agent_end') { modelStatus = '正在整理回复…'; refreshStatus() }
      }
      unsubscribe = session.subscribe(onSessionEvent)
      const preflight = async (target: AgentSession, message: ChatMessage, baseline?: number): Promise<void> => {
        if (!isTest) await compactBeforeInput(target, modelBudget(), estimateContextTokens([message]), signal, { baseline, summaryPrompt })
        signal.throwIfAborted()
        // 单次手动交接已按实际投影预检，不让 SDK 再用旧执行轮次的账单重复压缩。
        target.setAutoCompactionEnabled(!toolsDisabled)
      }
      const sendControl = async (target: AgentSession, content: string): Promise<void> => {
        await preflight(target, { role: 'user', content })
        await target.sendCustomMessage({ customType: planning ? 'pi-runner-plan-control' : 'pi-runner-execution-control', details: { requestId }, display: false, content }, { triggerTurn: true })
        checkCompaction()
      }
      const input = messages.at(-1)!
      await preflight(session, input, history.at(-1)?.nativeContext?.tokens)
      // 通过检查后再持久化附件，避免超限或压缩失败留下未发送的附件记录。
      const prepared = attachments.prepare(input)
      // 删除或生成摘要后已按有效历史预检，跳过 SDK 对旧账单的重复检查；turn_start 恢复工具循环压缩。
      if (historyReset) session.setAutoCompactionEnabled(false)
      await session.prompt(prepared.text, { images: prepared.images, expandPromptTemplates: false })
      checkCompaction()
      // SDK 可以在纯文字回复后自然结束，但计划任务只能由应用收到批准后结束。
      // 每次用户回应后重置纠正次数；定向纠正仍同时允许澄清和直接提交计划。
      let corrections = 0, lastInteractionVersion = interactionVersion
      while (planning && !approvedPlan) {
        signal.throwIfAborted()
        const last = session.messages.filter((message): message is AssistantMessage => message.role === 'assistant').at(-1)
        if (!last || last.stopReason === 'error' || last.stopReason === 'aborted') throw new ModelError(`计划生成失败：${safeModelErrorDetail(last?.errorMessage ?? '模型未返回有效响应或具体错误原因，请重试', apiKey)}`)
        if (!planInteractionStarted && !planningMutationAttempted && !planToolFailed && usedSkills.size && [...usedSkills.keys()].every(id => skillPurposes.has(id)) && last.stopReason === 'stop' && session.getLastAssistantText()?.trim()) {
          try {
            const entry = manager.getBranch().reverse().find(item => item.type === 'message' && item.message === last)
            if (entry) manager.appendCustomEntry('pi-runner-plan-text-delivery', { entryId: entry.id })
            else warn('纯文字结果未关联到会话历史条目')
          } catch { warn('纯文字结果的历史交付标记保存失败') }
          publish({ type: 'text', text: session.getLastAssistantText()! })
          break
        }
        if (interactionVersion !== lastInteractionVersion) { corrections = 0; lastInteractionVersion = interactionVersion }
        const detail = lastPlanToolError ? safeModelErrorDetail(lastPlanToolError, apiKey) : ''
        if (last.stopReason === 'length') throw new ModelError(systemOutputTokens(profile.provider) ? '计划生成达到系统输出额度，未完成计划审阅。请降低推理强度、缩小任务范围或切换模型后重试' : '计划生成达到输出上限，未完成计划审阅。请提高输出 Token 上限或缩小任务范围后重试')
        if (corrections >= 2) {
          throw new ModelError(`模型未完成计划审阅。${detail ? `工具调用失败：${detail}。` : ''}请重试或切换到支持工具调用的模型。`)
        }
        const focused = ++corrections === 2
        status('正在准备提交计划…')
        if (focused) {
          focusedPlanVersion = interactionVersion
          session.setActiveToolsByName(interactions.map(tool => tool.name))
        }
        try {
          const instruction = clarified ? pick(lang, '已收到本轮回答。用 submit_plan 提交完整计划，不要以正文代替。', 'This round has been clarified. Submit the full plan using submit_plan, not prose.') : pick(lang, '目标、范围和预期结果明确时，直接用 submit_plan 提交计划，不要以正文代替。只有存在会实质影响方案、范围或验收方式的歧义时，才用 ask_user_question 提问并等待回答。', 'If the goal, scope, and expected outcome are clear, call submit_plan directly instead of replying in prose. Use ask_user_question and wait for an answer only if unresolved ambiguity materially affects the approach, scope, or acceptance criteria.')
          const correction = detail ? pick(lang, `\n修正工具错误：${detail}`, `\nFix the tool error: ${detail}`) : ''
          await sendControl(session, instruction + correction)
        } finally {
          if (focused) {
            focusedPlanVersion = undefined
            if (!approvedPlan && !signal.aborted) session.setActiveToolsByName(planningTools.map(tool => tool.name))
          }
        }
      }
      if (approvedPlan) {
        signal.throwIfAborted()
        if (executionModelId && (executionSelection || executionModelId !== profile.id)) {
          if (!this.dependencies.resolveExecutionModel) throw new ModelError('无法加载所选执行模型，请检查模型设置或重新选择后重试')
          // 仅审批时显式改选执行配置才重新加载，否则沿用发送时的 provider。
          const selected = await this.dependencies.resolveExecutionModel(executionModelId, executionSelection)
          signal.throwIfAborted()
          provider = await openProvider(selected.profile, selected.apiKey, this.transcript(manager, displaySkills))
          signal.throwIfAborted()
          if (profile.id !== selected.profile.id || executionThinking(profile) !== executionThinking(selected.profile)) {
            preHandoffEntries = new Set(manager.getEntries().map(entry => entry.id))
          }
          if (profile.provider === 'chatgpt') this.dependencies.chatgpt?.invalidateUsage()
          profile = selected.profile
          apiKey = selected.apiKey
          rateLimits = []
          cacheInfo = {}
        }
        unsubscribe?.()
        unsubscribe = undefined
        session.dispose()
        session = undefined
        planning = false
        completedResponse = false
        executionTransitionPending = false
        settingsManager = makeSettings()
        session = await openSession()
        signal.throwIfAborted()
        unsubscribe = session.subscribe(onSessionEvent)
        publish({ type: 'execution-model', executionModel: { id: profile.id, model: profile.model, provider: profile.provider } })
        status('计划已批准，正在执行…')
        const deliveryInstruction = approvedPlan.delivery === 'text'
          ? pick(lang, '按计划在聊天中交付成品；可读取资料，不运行命令、不下载、不修改文件。', 'Deliver the requested text in chat. Reading is allowed; no commands, downloads, or file changes.')
          : pick(lang, '使用项目工具实施并验证，按实际结果报告；工具权限仍有效。', 'Use project tools to implement and verify. Report actual results; tool permissions still apply.')
        const handoff = pick(lang, '下列计划已批准，无需再次审批。只执行用户最终确认的范围，不要重新加入澄清中已排除的要求。', 'This plan is approved; do not ask for approval again. Work only within the final agreed scope. Do not reintroduce requirements excluded during clarification.')
        await sendControl(session, `${handoff} ${deliveryInstruction}\n\n${approvedPlan.title}\n\n${approvedPlan.content}`)
        // 只纠正没有开始执行的情况。工具已尝试但失败时不擅自重试，部分操作可能已生效。
        if (approvedPlan.delivery === 'project' && projectTools.length) {
          for (let retry = 0; executionToolCalls === 0; retry++) {
            signal.throwIfAborted()
            const last = session.messages.filter((message): message is AssistantMessage => message.role === 'assistant').at(-1)
            if (!last || ['error', 'aborted'].includes(last.stopReason)) break
            if (last.stopReason === 'length') throw new ModelError('计划已批准，但尚未执行就达到模型输出上限')
            if (retry >= 2) throw new ModelError('计划已批准，但模型未调用项目工具开始执行')
            status('正在按批准计划开始实际工作…')
            await sendControl(session, pick(lang, '尚未调用项目工具。按批准的计划实施与验证；如果受阻，说明原因。', 'No project tool has run. Implement and verify the approved plan, or explain what is blocking it.'))
          }
        }
      }
      if (!completedResponse) signal.throwIfAborted()
      const final = session.messages.filter((message): message is AssistantMessage => message.role === 'assistant').at(-1)
      if (!final || final.stopReason === 'error' || final.stopReason === 'aborted') throw new ModelError(safeModelErrorDetail(final?.errorMessage ?? (final?.stopReason === 'aborted' ? '模型响应已中断，请重试' : '模型请求失败：未返回有效响应或具体错误原因，请重试'), apiKey))
      if (summarizing && final.content.some(block => block.type === 'toolCall')) throw new ModelError('摘要模式不允许调用工具，请重新生成摘要')
      if (approvedPlan?.delivery === 'project' && executionToolCalls > 0 && !executionToolSucceeded) throw new ModelError('已尝试执行计划，但没有项目工具返回成功。请查看执行记录，确认实际改动后再继续。')
      let text = session.getLastAssistantText() ?? ''
      if (!text.trim()) {
        // 本地模型带上 Ollama 的真实结束原因与 num_ctx/num_predict，便于区分截断、额度用尽与空响应。
        const ollamaCall = provider.ollamaCall?.()
        if (final.stopReason === 'length') throw new ModelError(systemOutputTokens(profile.provider)
          ? '模型在生成正文前已达到本次输出额度（包含思考与正文，受模型能力及剩余上下文限制）。额度由系统自动管理，请降低推理强度、拆分任务或切换模型后重试'
          : `模型在生成正文前已达到本次输出上限（${ollamaCall?.numPredict ?? profile.maxTokens} Token，包含思考与正文）。请在模型设置中提高输出 Token 上限，或降低推理强度后重试`)
        throw new ModelError(emptyReplyMessage(final, ollamaCall))
      }
      if (usedSkills.size) {
        const plain = (value: string): string => value.replace(/\s+/g, ' ').trim().replace(/[\\`*_{}\[\]<>#|]/g, '\\$&')
        const task = plain(messages.at(-1)?.content ?? '')
        const notice = '\n\n' + [...usedSkills.values()].map(skill => `本次使用了 ${plain(skill.name)} 技能来${plain(skillPurposes.get(skill.id) ?? (task ? `处理本轮任务“${task.slice(0, 80)}”` : '处理本轮任务'))}。`).join('\n\n')
        const entry = manager.getEntries().filter(entry => !previousEntries.has(entry.id) && entry.type === 'message' && entry.message.role === 'assistant').at(-1)
        if (entry) await finishSafely(() => manager.appendCustomEntry('pi-runner-skill-usage', { entryId: entry.id, notice }), '回复已完成，但技能使用记录保存失败')
        text += notice
        // 技能说明属于已完成的最后一条消息，不要把它作为新调用的流式正文发送。
        publishTranscript()
      }
      const totalUsage = calls.at(-1)?.usage ?? modelUsageDetails(undefined, final.usage).usage ?? { inputTokens: 0, outputTokens: 0 }
      const aggregateUsage = { ...roundUsage,
        ...(usageAvailability.cacheRead ? {} : { cacheReadTokens: undefined }), ...(usageAvailability.cacheWrite ? {} : { cacheWriteTokens: undefined }) }
      roundStatistics = { usage: totalUsage, usageFields: { ...usageAvailability }, roundUsage: aggregateUsage, calls, truncated: final.stopReason === 'length' }
      completedReply = { text: apiKey ? text.split(apiKey).join('[已隐藏密钥]') : text, model: profile.model, profileId: profile.id, elapsedMs: executionElapsed(), truncated: final.stopReason === 'length',
        usage: totalUsage, usageFields: { ...usageAvailability }, roundUsage: aggregateUsage, calls, rateLimits, auxiliaryCalls: auxiliaryCallsPending, messages: this.transcript(manager, displaySkills), warnings }
      return completedReply
    } catch (error) {
      // 主动压缩被扩展取消时，SDK 只抛出 Compaction cancelled。
      checkCompaction()
      throw error
    } finally {
      if (options) this.revokeRoundAccess(requestId, options.conversationId)
      speed.pause('finishing')
      if (!signal.aborted) status('正在收尾…')
      if (outputTimer) clearTimeout(outputTimer)
      if (profile.provider === 'chatgpt') this.dependencies.chatgpt?.invalidateUsage()
      signal.removeEventListener('abort', abort)
      if (session) {
        const completedSession = session
        await finishSafely(() => completedSession.abort(), '会话资源停止失败，请重新打开应用')
        await finishSafely(() => unsubscribe?.(), '会话事件取消订阅失败，请重新打开应用')
        await finishSafely(() => completedSession.dispose(), '会话资源释放失败，请重新打开应用')
      }
      for (const [id, work] of liveWork) if (!work.completed) liveWork.set(id, { ...work, state: 'interrupted' })
      waitingTools.clear()
      turnOffsetMs = undefined
      liveAssistant = undefined
      if (before && snapshot) {
        try {
          status('正在保存本轮改动…')
          const checkpoints = await snapshot.completeCheckpoint(before)
          if (checkpoints) {
            const round = { project: snapshot.getRoot(), ...checkpoints, messageIndex: this.transcript(manager, displaySkills).length - 1 }
            manager.appendCustomEntry('pi-runner-snapshot', round)
            publish({ type: 'snapshot', snapshot: round })
          }
        } catch { const warning = '修改后快照保存失败，请手动捕获当前改动'; warn(warning); status(warning) }
      }
      await Promise.all(pendingCodeSnapshots)
      // 完成快照等收尾后统一结算，返回值与历史记录共用同一终点。
      const outputSpeed = speed.finish()
      const { elapsedMs } = outputSpeed
      if (completedReply) {
        completedReply.elapsedMs = elapsedMs
        completedReply.outputSpeed = outputSpeed
      }
      roundStatistics ??= {
        usage: { inputTokens: roundUsage.inputTokens, outputTokens: roundUsage.outputTokens,
          ...(usageAvailability.cacheRead ? { cacheReadTokens: roundUsage.cacheReadTokens } : {}),
          ...(usageAvailability.cacheWrite ? { cacheWriteTokens: roundUsage.cacheWriteTokens } : {}) },
        roundUsage: { ...roundUsage,
          ...(usageAvailability.cacheRead ? {} : { cacheReadTokens: undefined }),
          ...(usageAvailability.cacheWrite ? {} : { cacheWriteTokens: undefined }) },
        calls, truncated: false
      }
      // 历史只保留汇总，避免每条助手消息都携带整段曲线。
      roundStatistics.outputSpeed = { ...outputSpeed, samples: [] }
      await finishSafely(() => {
        saveExecution(elapsedMs, roundStatistics)
        // 摘要请求没有携带执行提示词和工具声明，账单不能作为下一轮普通对话的上下文基线。
        if (summarizing && calls.length) manager.appendCustomEntry(CONTEXT_RESET, {})
      }, '执行统计保存失败')
      await finishSafely(() => {
        const messages = currentTranscript()
        if (completedReply) completedReply.messages = messages
        // 清除快照收尾期间新排入的通知，最终完整基线之后不能再发送旧增量。
        if (outputTimer) { clearTimeout(outputTimer); outputTimer = undefined }
        publish({ type: 'transcript', messages })
      }, '对话记录刷新失败，请重新打开对话')
    }
  }
}
