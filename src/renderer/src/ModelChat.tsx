import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { memoWithStableCallbacks } from './lib/memo-with-callbacks'
import { useDraftSync } from './hooks/useDraftSync'
import { StreamTextBuffer } from './lib/stream-text-buffer'
import { subscribeAgentEvents } from './lib/agent-events'
import { reconcileTranscript } from './lib/reconcile-transcript'
import { applyTranscriptPatch } from '../../shared/transcript-updates'
import type { QueueEditState } from '../../shared/conversations'
import type { ChatgptUsage, OpenrouterUsage, ChatImage, ChatMessage, ModelSelection, ModelProfileView, ModelProviderConnection, ModelReply, ModelSettings, OutputSpeed, ProviderId } from '../../shared/models'
import { isModelSelection, matchesSelection, modelSelection, withModelThinking } from '../../shared/model-selection'
import { unwrapModelResult } from './model-result'
import { ConversationModelPicker } from './components/chat/ConversationModelPicker'
import { ChatComposer } from './components/chat/ChatComposer'
import type { QueuedMessage } from './components/chat/MessageQueue'
import { ChatTranscript } from './components/chat/ChatTranscript'
import { ComposerStatus } from './components/chat/ComposerStatus'
import { DEFAULT_COMPRESSION_THRESHOLD, SUMMARY_REQUEST_LABEL, contextMessages, estimateTextTokens, withRequestLimits, type ContextCompaction } from '../../shared/context'
import { compatibleContextSource, findModelDescriptor, pickerProviders, type PermissionMode, type ToolApproval } from '../../shared/models'
import { ToolApprovalCard } from './components/chat/ToolApprovalCard'
import { ToolApprovalDiffDialog } from './components/chat/ToolApprovalDiffDialog'
import { CommandApprovalDialog } from './components/chat/CommandApprovalDialog'
import { isCommandApproval, repeatApprovalKey } from './lib/tool-approval'
import { FullAccessDialog } from './components/chat/FullAccessDialog'
import { PlanDialog } from './components/chat/PlanDialog'
import { Button } from './components/ui/button'
import type { IntentMode, PlanInteraction } from '../../shared/models'
import { LoaderCircle } from 'lucide-react'
import { PagedList } from './components/PagedList'

const preparingSpeed: OutputSpeed = {
  phase: 'preparing', elapsedMs: 0, outputTokens: 0, estimated: false, recentTokensPerSecond: 0,
  averageTokensPerSecond: 0, peakTokensPerSecond: 0, firstResponseMs: null, samples: []
}

function finishOutputSpeed(latest?: OutputSpeed, reply?: ModelReply, recordedMs?: number): OutputSpeed {
  // 请求结果和流式事件走不同的 IPC，最终耗时以本轮标题保存的记录为准。
  const speed = reply?.outputSpeed ?? latest ?? preparingSpeed
  const elapsedMs = recordedMs ?? reply?.elapsedMs ?? speed.elapsedMs
  if (speed.phase === 'finished' && speed.outputTokens > 0) return { ...speed, elapsedMs }
  // 兼容测速事件缺失或只有首包的回复，不把估算的全程均速写入流式采样。
  const tokens = reply?.roundUsage?.outputTokens || reply?.usage?.outputTokens
  return {
    ...speed, phase: 'finished', elapsedMs, recentTokensPerSecond: 0,
    outputTokens: tokens || speed.outputTokens || estimateTextTokens(reply?.text ?? ''),
    estimated: !tokens && (speed.outputTokens ? speed.estimated : Boolean(reply?.text))
  }
}

interface Props {
  onRetainChange?(retain: boolean): void
  initialNativeHistory?: boolean
  onHistoryRestored?(native: boolean): void
  snapshots?: import('../../shared/models').AgentSnapshot[]
  onSnapshotsChange?(snapshots: import('../../shared/models').AgentSnapshot[]): void
  initialIntentMode?: IntentMode
  onIntentChange?(mode: IntentMode): void
  initialPermissionMode?: PermissionMode
  onPermissionChange?(mode: PermissionMode): void
  active?: boolean
  summaryRequestId?: string
  onSummaryHandled?(id: string): void
  notificationNavigationRequest?: number
  projectReady?: boolean
  projectChangePending?: boolean
  projectCurrent?: boolean
  conversationId?: string
  initialMessages?: ChatMessage[]; initialDraft?: string; initialDraftImages?: ChatImage[]
  initialDraftSkillIds?: string[]
  initialDraftSelection?: ModelSelection
  onDraftChange?(draft: string, images: ChatImage[], skillIds: string[], selection?: ModelSelection): void
  initialQueue?: QueuedMessage[]
  initialQueuePaused?: boolean
  initialQueueEdit?: QueueEditState
  onQueueChange?(queue: QueuedMessage[], paused: boolean, edit?: QueueEditState): void
  profiles?: ModelProfileView[]
  getRequestPromptFiles?(): import('../../shared/prompts').RequestPromptFiles
  customPrompt?: string
  compressionThreshold?: number; initialCompaction?: ContextCompaction
  onCompactionChange?(compaction: ContextCompaction | undefined): void
  /** 会话内已保存的模型；为空时回退到默认模型 */
  initialModelId?: string | null
  onModelChange?(modelId: string): void
  onReplyComplete?(): void
  onTaskEnd?(ok: boolean, userInput: string): void
  onWaitingForInputChange?(waiting: boolean, reason?: 'plan-question' | 'plan-review' | 'approval'): void
  project?: string | null; providers?: ModelProviderConnection[]
  /** 快捷面板改完推理档位后回传新的模型设置，由顶层刷新。 */
  onModelSettingsChange?(settings: ModelSettings): void
  profile: ModelProfileView | undefined; onBusyChange(busy: boolean, historyOnly?: boolean): void; onOpenSettings(section?: 'models' | 'skills'): void
  onMessagesChange?(messages: ChatMessage[], restored?: boolean): void; settingsDisabled?: boolean; sendWithCtrlEnter?: boolean
}
function ModelChat({ summaryRequestId, onSummaryHandled, initialNativeHistory, onHistoryRestored, onRetainChange, notificationNavigationRequest = 0, snapshots, onSnapshotsChange, initialIntentMode = 'execute', onIntentChange, initialPermissionMode = 'default', onPermissionChange, active = true, projectReady = true, projectChangePending = false, projectCurrent = true, conversationId, initialMessages = [], initialDraft = '', initialDraftImages = [], initialDraftSkillIds = [], initialDraftSelection, initialQueue = [], initialQueuePaused = false, initialQueueEdit, onQueueChange, initialCompaction, onCompactionChange, compressionThreshold = DEFAULT_COMPRESSION_THRESHOLD, onDraftChange, profile: defaultProfile, profiles, project, providers, onModelSettingsChange, onBusyChange, onReplyComplete, onTaskEnd, onWaitingForInputChange, onOpenSettings, onMessagesChange, initialModelId, onModelChange, settingsDisabled, sendWithCtrlEnter = true, getRequestPromptFiles, customPrompt = '' }: Props): React.JSX.Element {
  const [permissionMode, setPermissionMode] = useState(initialPermissionMode)
  const [intentMode, setIntentMode] = useState<IntentMode>(initialIntentMode)
  const currentIntent = useRef(initialIntentMode)
  const intentCallback = useRef(onIntentChange)
  intentCallback.current = onIntentChange
  const changeIntent = (mode: IntentMode): void => {
    currentIntent.current = mode
    setIntentMode(mode)
    intentCallback.current?.(mode)
  }
  const [interaction, setInteraction] = useState<PlanInteraction | null>(null)
  const liveInteraction = useRef<PlanInteraction | null>(null)
  const planningRequest = useRef<string | null>(null)
  const approvedPlanRequest = useRef<string | null>(null)
  const approvalSubmission = useRef<Promise<void> | null>(null)
  const markPlanApproved = (requestId: string): void => {
    if (approvedPlanRequest.current === requestId) return
    approvedPlanRequest.current = requestId
    changeIntent('execute')
  }
  const syncPlanInteraction = useRef<((requestId: string) => void) | undefined>(undefined)
  const [interactionOpen, setInteractionOpen] = useState(true)
  const [planProgress, setPlanProgress] = useState('')
  const [approvals, setApprovals] = useState<ToolApproval[]>([])
  const [approvalDetailsOpen, setApprovalDetailsOpen] = useState(false)
  const [commandApproval, setCommandApproval] = useState<ToolApproval | null>(null)
  // 勾选只影响当前卡片及其详情弹窗，不能连带选中并行的其他审批。
  const [repeatId, setRepeatId] = useState<string | null>(null)
  const [autoApproval, setAutoApproval] = useState<boolean | null>(null)
  const autoDecision = useRef<{ key: string; allow: boolean } | null>(null)
  const repeatRevision = useRef(0)
  const clearRepeat = useCallback(() => {
    repeatRevision.current++
    autoDecision.current = null
    setAutoApproval(null); setRepeatId(null)
  }, [])
  useEffect(clearRepeat, [conversationId, clearRepeat])
  const [permissionChanging, setPermissionChanging] = useState(false)
  const [attachmentReading, setAttachmentReading] = useState(false)
  const retainCallback = useRef(onRetainChange)
  retainCallback.current = onRetainChange
  useLayoutEffect(() => {
    retainCallback.current?.(permissionChanging || attachmentReading)
    return () => retainCallback.current?.(false)
  }, [permissionChanging, attachmentReading])
  const [fullConfirmation, setFullConfirmation] = useState<{ requestId: string; approval: ToolApproval } | null>(null)
  const waitingForInput = Boolean(interaction || approvals.length || fullConfirmation)
  const waitingReason: 'plan-question' | 'plan-review' | 'approval' | undefined = interaction
    ? interaction.kind === 'questions' ? 'plan-question' : 'plan-review'
    : fullConfirmation || approvals.length ? 'approval' : undefined
  const waitingCallback = useRef(onWaitingForInputChange)
  waitingCallback.current = onWaitingForInputChange
  useEffect(() => { waitingCallback.current?.(waitingForInput, waitingReason) }, [waitingForInput, waitingReason])
  useEffect(() => () => { waitingCallback.current?.(false) }, [])
  const [selectedModelId, setSelectedModelId] = useState<string | null>(initialModelId ?? defaultProfile?.id ?? null)
  const modelChangeCallback = useRef(onModelChange)
  modelChangeCallback.current = onModelChange
  type RoundModel = { profile: ModelProfileView; selection: ModelSelection }
  const [reviewModel, setReviewModel] = useState<RoundModel | null>(null)
  const [runningModel, setRunningModel] = useState<RoundModel | null>(null)
  const approvedModel = useRef<(RoundModel & { persist: boolean }) | null>(null)
  /**
   * 默认模型仅作为初始值：后续默认设置变化不影响已打开的会话。
   * 用户在会话内选择的模型通过 onModelChange 持久化到会话数据。
   */
  const availableProfiles = useMemo(() => profiles ?? (defaultProfile ? [defaultProfile] : []), [profiles, defaultProfile])
  const usableProfiles = availableProfiles.filter(item => item.enabled !== false && item.available !== false)
  // 设置异步加载时，首个可用模型不一定是用户指定的默认模型。
  const selectedProfile = usableProfiles.find(item => item.id === selectedModelId)
    ?? usableProfiles.find(item => item.id === defaultProfile?.id) ?? usableProfiles[0]
  const selectionFor = useCallback((target: ModelProfileView): ModelSelection => modelSelection(target, findModelDescriptor(providers, target)), [providers])
  const profileFor = (selection: ModelSelection): ModelProfileView | undefined => usableProfiles.find(item => matchesSelection(item, selection))
  // 与主进程一致：旧档位不可用时提示重新选择，不静默切换模型或降档。
  const selectionIssue = useCallback((selection: ModelSelection | undefined, target: ModelProfileView | undefined): string | undefined => {
    if (!selection) return
    if (!target) return `模型 ${selection.model} 已变更或不可用`
    if (!isModelSelection(selection) || selectionFor(withModelThinking(target, selection.thinking)).thinking !== selection.thinking) {
      return `模型 ${selection.model} 已不支持所选推理强度`
    }
  }, [selectionFor])
  const executionModel = reviewModel && selectionIssue(reviewModel.selection, profileFor(reviewModel.selection)) ? null : reviewModel ?? runningModel
  useEffect(() => {
    if (!runningModel && selectedProfile && selectedProfile.id !== selectedModelId) setSelectedModelId(selectedProfile.id)
  }, [runningModel, selectedProfile?.id, selectedModelId])
  const [messages, setMessages] = useState<ChatMessage[]>(initialMessages)
  const [deletingRound, setDeletingRound] = useState(false)
  const deletionRunning = useRef(false)
  const [scrollToLatestRequest, setScrollToLatestRequest] = useState(0)
  const [compaction, setCompaction] = useState(initialCompaction)
  const [prompt, setPrompt] = useState(initialDraft)
  const [images, setImages] = useState<ChatImage[]>(initialDraftImages)
  const [skillIds, setSkillIds] = useState<string[]>(initialDraftSkillIds)
  // 旧版保存的队列没有模式，打开会话时按它当前保存的模式补齐。
  const [queue, setQueue] = useState<QueuedMessage[]>(() => initialQueue.map(item => item.intentMode ? item : { ...item, intentMode: initialIntentMode }))
  const [editingId, setEditingId] = useState<string | null>(() => initialQueue.find(item => item.id === initialQueueEdit?.id)?.id ?? null)
  // 临时选择跟随草稿，不从正在执行的队列项继承，也不随本轮结束丢失。
  const editingItem = editingId ? queue.find(item => item.id === editingId) : undefined
  const [draftSelection, setDraftSelection] = useState(() => initialDraftSelection ?? editingItem?.selection)
  const draftSync = useDraftSync(prompt, images, skillIds, draftSelection, active, onDraftChange)
  const composerProfile = draftSelection ? profileFor(draftSelection) : selectedProfile
  const settingsReady = Boolean(profiles || defaultProfile)
  const composerSelection = useMemo(() => draftSelection ?? (composerProfile && selectionFor(composerProfile)), [draftSelection, composerProfile, selectionFor])
  const composerIssue = useMemo(() => settingsReady ? selectionIssue(composerSelection, composerProfile) : undefined, [settingsReady, composerSelection, composerProfile, selectionIssue])
  const profile = useMemo(() => runningModel?.profile ?? (draftSelection && composerProfile
    ? withModelThinking(composerProfile, draftSelection.thinking) : composerProfile), [runningModel, draftSelection, composerProfile])
  const queueMode = Boolean(editingId || runningModel || queue.length || draftSelection)
  const chooseDraftModel = (target: ModelProfileView, thinking?: ModelSelection['thinking']): void => {
    const selection = selectionFor(target)
    if (thinking !== undefined) selection.thinking = thinking
    const issue = selectionIssue(selection, target)
    if (issue) return setError(issue)
    setDraftSelection(selection)
  }
  const selectComposerModel = (id: string): void => {
    if (!queueMode) { setSelectedModelId(id); onModelChange?.(id); return }
    const target = usableProfiles.find(candidate => candidate.id === id)
    if (target) chooseDraftModel(target)
  }
  const [queuePaused, setQueuePaused] = useState(initialQueueEdit?.paused ?? initialQueuePaused)
  const savedDraft = useRef<QueueEditState['draft'] | null>(initialQueueEdit?.draft ?? null)
  const queueEdit = useMemo<QueueEditState | undefined>(() => editingId && savedDraft.current
    ? { id: editingId, draft: savedDraft.current, paused: queuePaused } : undefined, [editingId, queuePaused])
  const restoreDraft = (): void => {
    draftSync.immediate.current = true
    setPrompt(savedDraft.current?.prompt ?? ''); setImages(savedDraft.current?.images ?? [])
    setSkillIds(savedDraft.current?.skillIds ?? [])
    setDraftSelection(savedDraft.current?.selection)
    savedDraft.current = null; setEditingId(null)
  }
  const editQueued = (id: string): void => {
    const item = queue.find(item => item.id === id)
    if (!item) return
    if (editingId) return
    draftSync.immediate.current = true
    savedDraft.current = { prompt, images, skillIds, selection: draftSelection }
    setDraftSelection(item.selection)
    setEditingId(id); setPrompt(item.content); setImages(item.images ?? [])
    setSkillIds(item.skillIds ?? [])
  }
  const deleteQueued = (id: string): void => {
    setQueue(items => items.filter(item => item.id !== id))
    if (editingId === id) restoreDraft()
    if (queue.length === 1) setQueuePaused(false)
  }
  const reorderQueued = (id: string, targetId: string): void => {
    setQueue(items => {
      const from = items.findIndex(item => item.id === id), to = items.findIndex(item => item.id === targetId)
      if (from < 0 || to < 0 || from === to) return items
      const next = [...items]
      next.splice(to, 0, next.splice(from, 1)[0])
      return next
    })
  }
  const submit = (): void => {
    if (!prompt.trim() && !images.length && !skillIds.length) return
    if (!composerSelection || composerIssue || thinkingSaving || permissionChanging || settingsDisabled || !projectReady || projectChangePending) return
    const selection = composerSelection
    if (editingId) {
      setQueue(items => items.map(item => item.id === editingId ? { ...item, content: prompt.trim(), images, skillIds, selection } : item))
      restoreDraft()
    } else {
      draftSync.immediate.current = true
      const item: QueuedMessage = { id: crypto.randomUUID(), role: 'user', content: prompt.trim(), intentMode: currentIntent.current, selection, ...(images.length ? { images } : {}), ...(skillIds.length ? { skillIds } : {}) }
      setPrompt(''); setImages([])
      setSkillIds([]); setDraftSelection(undefined)
      if (!queue.length && !busyRef.current) setQueuePaused(false)
      if (!queue.length && canStartRequest()) void send(item)
      else setQueue(items => [...items, item])
    }
  }
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [requestId, setRequestId] = useState<string | null>(null)
  const [stopping, setStopping] = useState(false)
  const stoppingRequest = useRef<string | null>(null)
  const changePermission = useCallback(async (mode: PermissionMode): Promise<void> => {
    if (!conversationId) return
    clearRepeat()
    setPermissionChanging(true)
    try {
      const selected = unwrapModelResult(await window.piRunner.setPermissionMode(conversationId, mode))
      setPermissionMode(selected); onPermissionChange?.(selected)
    } catch (e) { setError(e instanceof Error ? e.message : '权限切换失败，请重试') }
    finally { setPermissionChanging(false) }
  }, [conversationId, onPermissionChange, clearRepeat])
  const [thinkingSaving, setThinkingSaving] = useState(false)
  /** 快捷面板内的推理修改：按设置页的字段归一规则只重写推理相关字段，其余参数原样保存。 */
  const changeThinking = useCallback(async (target: ModelProfileView, value: boolean | string | null): Promise<void> => {
    const current = availableProfiles.find(item => item.id === target.id && item.model === target.model && item.provider === target.provider)
    if (!current || current.enabled === false || current.available === false) return setError('模型已变更或不可用，请重新选择')
    const { hasApiKey: _hasApiKey, available: _available, ...base } = current
    const next = withModelThinking(base, value)
    if (next === base) return
    const origin = activeRequest.current
    setThinkingSaving(true)
    try {
      const settings = unwrapModelResult(await window.piRunner.saveModelProfile({ profile: next, credential: { action: 'keep' } }))
      onModelSettingsChange?.(settings)
      const saved = settings.profiles.find(item => item.id === target.id)
      if (origin && origin === activeRequest.current && saved) {
        setReviewModel({ profile: saved, selection: modelSelection(saved, findModelDescriptor(pickerProviders(settings), saved)) })
      }
    } catch (e) { setError(e instanceof Error ? e.message : '推理强度保存失败，请重试') }
    finally { setThinkingSaving(false) }
  }, [availableProfiles, onModelSettingsChange])
  const getApprovalPreview = useCallback(async (approval: ToolApproval) => {
    if (!requestId || !conversationId) throw new Error('审批请求已失效')
    return unwrapModelResult(await window.piRunner.getToolApprovalPreview(requestId, conversationId, approval.id))
  }, [requestId, conversationId])
  const respondApproval = async (requestId: string, approval: ToolApproval, allow: boolean): Promise<void> => {
    if (!conversationId) throw new Error('审批请求已失效')
    const key = repeatId === approval.id && !permissionChanging ? repeatApprovalKey(conversationId, approval) : undefined
    const revision = repeatRevision.current
    unwrapModelResult(await window.piRunner.respondToolApproval(requestId, conversationId, approval.id, allow))
    // 恢复提醒、切换权限或结束任务后，迟到的 IPC 确认不能重新开启自动批准。
    if (key && revision === repeatRevision.current && activeRequest.current === requestId) {
      autoDecision.current = { key, allow }; setAutoApproval(allow)
    }
  }
  const [pending, setPending] = useState<{ message: ChatMessage; firstMessage: number } | null>(null)
  const [streamedText, setStreamedText] = useState('')
  const [streamBuffer] = useState(() => new StreamTextBuffer(setStreamedText, active))
  useLayoutEffect(() => { streamBuffer.setVisible(active) }, [active, streamBuffer])
  useEffect(() => () => streamBuffer.cancel(), [streamBuffer])
  const [outputSpeed, setOutputSpeed] = useState<OutputSpeed>()
  const [agentStatus, setAgentStatus] = useState('')
  const [execution, setExecution] = useState<{ model: string; provider: ProviderId; thinking?: ModelSelection['thinking']; firstMessage: number }>()
  // 主进程按秒推送本轮有效耗时，已扣除审批和计划等待；采样更新不必反复刷新整轮记录。
  const elapsedSeconds = Math.floor((outputSpeed?.elapsedMs ?? 0) / 1000)
  const liveExecution = useMemo(() => execution && { ...execution, elapsedMs: elapsedSeconds * 1000 }, [execution, elapsedSeconds])
  const activeRequest = useRef<string | null>(null)
  const transcriptRef = useRef(messages)
  const nativeHistory = useRef(initialNativeHistory ?? false)
  const historyRestoredCallback = useRef(onHistoryRestored)
  historyRestoredCallback.current = onHistoryRestored
  const [historyReady, setHistoryReady] = useState(initialNativeHistory !== undefined || !conversationId || !window.piRunner.getAgentHistory)
  const [historyLoadFailed, setHistoryLoadFailed] = useState(false)
  const [historyLoadAttempt, setHistoryLoadAttempt] = useState(0)
  const messagesCallback = useRef(onMessagesChange)
  messagesCallback.current = onMessagesChange
  // 请求期间可以切换会话，完成时必须使用当前的查看状态。
  const replyCompleteCallback = useRef(onReplyComplete)
  replyCompleteCallback.current = onReplyComplete
  const taskEndCallback = useRef(onTaskEnd)
  taskEndCallback.current = onTaskEnd
  useEffect(() => {
    if (initialNativeHistory !== undefined || !conversationId || !window.piRunner.getAgentHistory) return
    let active = true
    void window.piRunner.getAgentHistory(conversationId).then(unwrapModelResult).then(history => {
      if (!active) return
      // 恢复请求返回前可能已收到更新的实时历史，不能用旧快照覆盖它。
      if (history && !nativeHistory.current) {
        nativeHistory.current = true
        const restored = reconcileTranscript(transcriptRef.current, history)
        transcriptRef.current = restored; setMessages(restored); messagesCallback.current?.(restored, true)
      }
      historyRestoredCallback.current?.(nativeHistory.current)
      setHistoryReady(true)
    }).catch(() => { if (active) setHistoryLoadFailed(true) })
    return () => { active = false }
  }, [conversationId, historyLoadAttempt])
  useEffect(() => {
    const autoPending = new Set<string>()
    let planRevision = 0, syncingRequest: string | undefined
    const applyPlanInteraction = (next: PlanInteraction | null): void => {
      if (liveInteraction.current?.id === next?.id) return
      liveInteraction.current = next
      setInteraction(next)
      if (next) { setPlanProgress(''); setInteractionOpen(true) }
    }
    syncPlanInteraction.current = id => {
      if (!conversationId || planningRequest.current !== id || syncingRequest === id || !window.piRunner.getPendingPlanInteraction) return
      const revision = planRevision
      syncingRequest = id
      void window.piRunner.getPendingPlanInteraction(id, conversationId, liveInteraction.current?.id).then(unwrapModelResult).then(next => {
        if (planningRequest.current === id && planRevision === revision && next !== undefined) applyPlanInteraction(next)
      }).catch(() => { /* 弹窗事件仍可用，下次同步会再查主进程状态。 */ })
        .finally(() => { if (syncingRequest === id) syncingRequest = undefined })
    }
    const unsubscribe = subscribeAgentEvents(event => {
    if (event.conversationId !== (conversationId ?? activeRequest.current)) return
    if (event.type === 'approval' && event.approval?.tool === 'full-access') { setFullConfirmation({ requestId: event.requestId, approval: event.approval }); return }
    if (event.type === 'approval-end') setFullConfirmation(previous => previous?.approval.id === event.approvalId ? null : previous)
    if (event.requestId !== activeRequest.current) return
    if (event.type === 'plan-interaction' && event.interaction) {
      planRevision++
      applyPlanInteraction(event.interaction)
    }
    if (event.type === 'plan-interaction-end') {
      planRevision++
      if (liveInteraction.current?.id === event.interactionId) applyPlanInteraction(null)
    }
    if (event.type === 'execution-model' && event.executionModel) {
      const { id, model, provider } = event.executionModel
      const approved = approvedModel.current?.profile.id === id ? approvedModel.current : null
      if (approved) setRunningModel(approved)
      // 审批沿用本条消息的模型时，不把它提升为会话模型。
      if (approved?.persist) { setSelectedModelId(id); modelChangeCallback.current?.(id) }
      setExecution(previous => previous ? { ...previous, model, provider, thinking: approved?.selection.thinking } : previous)
    }
    if (event.type === 'intent-mode' && event.intentMode) {
      if (event.intentMode === 'execute') {
        planningRequest.current = null
        applyPlanInteraction(null)
        markPlanApproved(event.requestId)
      } else changeIntent(event.intentMode)
      setPlanProgress('')
    }
    if (event.type === 'approval' && event.approval) {
      const approval = event.approval
      const showApproval = (): void => {
        setApprovals(items => [...items.filter(item => item.id !== approval.id), approval])
      }
      const repeat = autoDecision.current
      if (repeat && conversationId && repeat.key === repeatApprovalKey(conversationId, approval)) {
        autoPending.add(approval.id)
        void window.piRunner.respondToolApproval(event.requestId, conversationId, approval.id, repeat.allow).then(unwrapModelResult).catch(e => {
          // IPC 失败时恢复仍有效的审批卡片；已结束或已取消的不能重新弹出。
          if (!autoPending.has(approval.id) || event.requestId !== activeRequest.current) return
          if (autoDecision.current === repeat) clearRepeat()
          showApproval()
          setError(e instanceof Error ? e.message : '审批回应失败，请重试')
        }).finally(() => autoPending.delete(approval.id))
        return
      }
      showApproval()
    }
    if (event.type === 'approval-end') {
      if (event.approvalId) autoPending.delete(event.approvalId)
      setRepeatId(previous => previous === event.approvalId ? null : previous)
      setApprovals(items => items.filter(item => item.id !== event.approvalId))
      setCommandApproval(previous => previous?.id === event.approvalId ? null : previous)
    }
    if (event.type === 'text') streamBuffer.append(event.text ?? '', event.resetText)
    if (event.type === 'speed' && event.speed) setOutputSpeed(event.speed)
    if (event.type === 'status') { setAgentStatus(event.text ?? ''); if (event.resetText) streamBuffer.clear() }
    if (event.type === 'transcript' && event.messages) {
      nativeHistory.current = true
      historyRestoredCallback.current?.(true)
      const previousAssistant = transcriptRef.current.filter(message => message.role === 'assistant')
      const history = reconcileTranscript(transcriptRef.current, applyTranscriptPatch(transcriptRef.current, event.messages, event.transcriptPatch))
      const nextAssistant = history.filter(message => message.role === 'assistant')
      const changed = history !== transcriptRef.current
      transcriptRef.current = history
      if (changed) { setMessages(history); messagesCallback.current?.(history) }
      // SDK 的同步事件可能早于用户消息写入；确认本轮消息已入历史后才移除临时气泡。
      setPending(previous => previous && history.slice(previous.firstMessage).some(message =>
        message.role === 'user' && message.content === previous.message.content
        && (message.images?.length ?? 0) === (previous.message.images?.length ?? 0)
        && (message.images ?? []).every((image, index) => image.id === previous.message.images?.[index].id)
      ) ? null : previous)
      // 工具进度和预览保存也会刷新历史，不能清掉下一次模型调用正在生成的正文。
      const latestAssistant = nextAssistant.at(-1)
      // 实时思考快照属于当前调用，并非已落盘的新回复；其更新不能清空仍在生成的正文。
      if (!latestAssistant?.historyId?.startsWith('live-thinking:') && (nextAssistant.length !== previousAssistant.length || latestAssistant?.historyId !== previousAssistant.at(-1)?.historyId || latestAssistant?.content !== previousAssistant.at(-1)?.content)) streamBuffer.clear()
    }
    }, conversationId)
    return () => { planRevision++; autoPending.clear(); syncPlanInteraction.current = undefined; unsubscribe() }
  }, [conversationId, clearRepeat])
  useEffect(() => {
    if (!requestId || planningRequest.current !== requestId) return
    const sync = (): void => syncPlanInteraction.current?.(requestId)
    sync()
    const timer = setInterval(sync, 1500)
    return () => clearInterval(timer)
  }, [requestId, active, conversationId])
  const [statistics, setStatistics] = useState<{ profileId: string; roundId: string; reply: ModelReply } | null>(null)
  const lastAssistant = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'assistant') return messages[i]
    return undefined
  }, [messages])
  const savedExecution = lastAssistant?.execution
  const savedRound = savedExecution?.roundStatistics
  // 仅在恢复历史时读取末轮统计，下一轮开始后不能再显示上一轮的速度。
  const savedSpeed = messages.at(-1) === lastAssistant ? savedRound?.outputSpeed : undefined
  const displayedSpeed = outputSpeed ?? (savedSpeed && { ...savedSpeed, elapsedMs: savedExecution?.elapsedMs ?? savedSpeed.elapsedMs })
  const restoredReply: ModelReply | undefined = savedRound && savedExecution ? { text: '', model: savedExecution.model, elapsedMs: savedExecution.elapsedMs ?? 0, ...savedRound,
    ...(savedExecution.auxiliaryCalls?.length ? { auxiliaryCalls: savedExecution.auxiliaryCalls } : {}) } : undefined
  const latestStatistics = statistics && (!restoredReply || statistics.roundId === savedExecution?.roundId) ? statistics : restoredReply ? { profileId: savedExecution?.profileId, reply: restoredReply } : undefined
  const matchingStatistics = latestStatistics?.profileId === profile?.id ? latestStatistics : undefined
  const statusDescriptor = useMemo(() => profile && findModelDescriptor(providers, profile), [profile, providers])
  const statusProfile = useMemo(() => profile && withRequestLimits(profile, statusDescriptor), [profile, statusDescriptor])
  const contextSource = profile?.provider === 'custom' && profile.protocol === 'openai-compatible' ? compatibleContextSource(profile, statusDescriptor) : undefined
  const statusMessages = useMemo(() => contextMessages(messages, compaction), [messages, compaction])
  const usageFor = (target: ModelProfileView | undefined) => {
    if (!target) return
    const matches = savedExecution?.profileId ? savedExecution.profileId === target.id : savedExecution?.model === target.model
    const reply = latestStatistics?.profileId === target.id ? latestStatistics.reply : undefined
    return nativeHistory.current && matches ? lastAssistant?.call?.usage ?? reply?.calls?.at(-1)?.usage : reply?.usage
  }
  const contextUsage = usageFor(profile)
  const [subscriptionUsage, setSubscriptionUsage] = useState<ChatgptUsage>()
  const [openrouterUsage, setOpenrouterUsage] = useState<OpenrouterUsage>()
  const [deepseekBalance, setDeepseekBalance] = useState<import('../../shared/models').DeepseekBalance>()
  useEffect(() => {
    setDeepseekBalance(undefined)
    if (!active || profile?.provider !== 'deepseek') return
    let disposed = false
    let loading = false
    const refresh = async (): Promise<void> => {
      if (loading) return
      loading = true
      try {
        const value = unwrapModelResult(await window.piRunner.getDeepseekBalance())
        if (!disposed) setDeepseekBalance(value)
      } catch (error) {
        if (!disposed) setDeepseekBalance({ fetchedAt: 0, error: error instanceof Error ? error.message : 'DeepSeek 余额读取失败，将自动重试' })
      } finally { loading = false }
    }
    void refresh()
    const timer = setInterval(() => void refresh(), 60000)
    const onFocus = (): void => { void refresh() }
    window.addEventListener('focus', onFocus)
    return () => { disposed = true; clearInterval(timer); window.removeEventListener('focus', onFocus) }
  }, [active, profile?.provider, profile?.model, requestId])
  useEffect(() => {
    setOpenrouterUsage(undefined)
    if (!active || profile?.provider !== 'openrouter') return
    let disposed = false
    let loading = false
    const refresh = async (): Promise<void> => {
      if (loading) return
      loading = true
      try {
        const value = unwrapModelResult(await window.piRunner.getOpenrouterUsage())
        if (!disposed) setOpenrouterUsage(value)
      } catch (error) {
        if (!disposed) setOpenrouterUsage({ fetchedAt: 0, error: error instanceof Error ? error.message : 'OpenRouter 额度读取失败，将自动重试' })
      } finally { loading = false }
    }
    void refresh()
    const timer = setInterval(() => void refresh(), 60000)
    const onFocus = (): void => { void refresh() }
    window.addEventListener('focus', onFocus)
    return () => { disposed = true; clearInterval(timer); window.removeEventListener('focus', onFocus) }
  }, [active, profile?.provider, profile?.model, requestId])
  useEffect(() => {
    if (!active || profile?.provider !== 'chatgpt') return
    let disposed = false
    let latestRefresh = 0
    const refresh = (): void => {
      const revision = ++latestRefresh
      void window.piRunner.getChatgptUsage().then(unwrapModelResult).then(value => { if (!disposed && revision === latestRefresh) setSubscriptionUsage(value) }).catch(e => {
        if (!disposed && revision === latestRefresh) setSubscriptionUsage(previous => { const error = e instanceof Error ? e.message : '订阅额度读取失败，将自动重试'; return { windows: /授权|登录|切换/.test(error) ? [] : previous?.windows ?? [], fetchedAt: previous?.fetchedAt ?? 0, error } })
      })
    }
    refresh()
    const timer = setInterval(refresh, 60000)
    window.addEventListener('focus', refresh)
    return () => { disposed = true; clearInterval(timer); window.removeEventListener('focus', refresh) }
  }, [active, profile?.provider, requestId])
  const busyRef = useRef(false)
  /** 用户主动取消时不算失败，避免弹出误导性的失败通知。 */
  const cancelledRef = useRef(false)
  const queueCallback = useRef(onQueueChange)
  queueCallback.current = onQueueChange
  // 原队列、编辑内容和原草稿分别保存，刷新后继续编辑，避免直接发送旧内容。
  useLayoutEffect(() => { queueCallback.current?.(queue, queuePaused || Boolean(editingId), queueEdit) }, [queue, queuePaused, queueEdit])
  const stopRequest = async (): Promise<void> => {
    if (!requestId || stoppingRequest.current === requestId) return
    const id = requestId
    stoppingRequest.current = id
    setStopping(true)
    setError('')
    cancelledRef.current = true
    // 立即暂停，即使取消与正常完成同时发生，也不能启动下一条。
    setQueuePaused(true)
    try { unwrapModelResult(await window.piRunner.cancelModelRequest(id)) }
    catch (error) {
      if (activeRequest.current !== id) return
      stoppingRequest.current = null
      setStopping(false)
      cancelledRef.current = false
      setQueuePaused(queuePaused)
      throw error
    }
  }
  const send = async (item: QueuedMessage, requestIntent: IntentMode | 'summary' = item.intentMode ?? currentIntent.current): Promise<void> => {
    if (!selectedProfile || busyRef.current) return
    const { id: _queueId, intentMode: _intentMode, selection = selectionFor(selectedProfile), ...message } = item
    const target = profileFor(selection)
    const issue = selectionIssue(selection, target)
    if (!target || issue) {
      if (requestIntent === 'summary' || !item.selection) setError(issue ?? '请选择可用模型')
      setQueuePaused(true)
      return
    }
    const requestProfile = withModelThinking(target, selection.thinking)
    if (requestIntent === 'summary') setQueuePaused(false)
    else setQueue(items => items.length ? items.filter(queued => queued.id !== item.id) : items)
    setScrollToLatestRequest(value => value + 1)
    busyRef.current = true; setError(''); setNotice(''); setPending({ message, firstMessage: messages.length }); streamBuffer.clear(); setOutputSpeed(preparingSpeed); setAgentStatus('正在连接模型…')
    cancelledRef.current = false
    setRunningModel({ profile: requestProfile, selection })
    const id = crypto.randomUUID(); setRequestId(id); activeRequest.current = id
    planningRequest.current = conversationId && requestIntent === 'plan' ? id : null
    transcriptRef.current = messages
    setExecution({ model: selection.model, provider: selection.provider, thinking: selection.thinking, firstMessage: messages.length })
    const next: ChatMessage[] = [...messages, message]
    let completedReply: ModelReply | undefined
    let completionInput = message.content
    try {
      onBusyChange(true)
      if (!conversationId && requestIntent === 'plan') throw new Error('计划模式需要关联到对话，请在对话中发送')
      // 不在 chatWithModel 前等待磁盘或界面回调：一次 IPC 同时移交准备与执行。
      const instruction = requestIntent === 'summary' ? undefined : getRequestPromptFiles?.() ?? customPrompt.trim()
      // 带会话 ID 的非原生历史按完整记录移交，不能套用上轮压缩后的账单或累计覆盖条数。
      const appliedCompaction = conversationId ? undefined : compaction
      const staleUsage = savedExecution?.isSummary || (conversationId && compaction)
      const requestContext = { threshold: compressionThreshold, usage: staleUsage ? undefined : usageFor(target) }
      const requestMessages = (conversationId && nativeHistory.current ? [message] : contextMessages(next, appliedCompaction))
        .map(({ execution: _execution, snapshotHash: _snapshotHash, ...message }) => message)
      const agent = conversationId ? { conversationId, project, ...(requestIntent !== 'execute' ? { intentMode: requestIntent } : {}) } : undefined
      const reply = unwrapModelResult(await window.piRunner.chatWithModel(selection.id, id, requestMessages, instruction || undefined, requestContext, agent, selection))
      // 统计面板不需要整份历史，避免额外保留 IPC 返回的消息和附件副本。
      const { messages: _replyMessages, ...replyStatistics } = reply
      completedReply = replyStatistics
      const finalCall = reply.calls?.at(-1)
      const finalProfileId = reply.profileId ?? finalCall?.profileId ?? selection.id
      setStatistics({ profileId: finalProfileId, roundId: id, reply: replyStatistics })
      if (reply.messages) { nativeHistory.current = true; historyRestoredCallback.current?.(true) }
      const history: ChatMessage[] = reply.messages ?? [...next, { role: 'assistant', content: reply.text }]
      const completed = reconcileTranscript(transcriptRef.current, history.map((entry, index) => {
        if (entry.role !== 'assistant' || index !== history.length - 1) return entry
        const needsSummaryFlag = requestIntent === 'summary' && !entry.execution?.isSummary
        const finalSelection = approvedModel.current?.selection ?? selection
        const thinking = finalSelection.id === finalProfileId ? finalSelection.thinking : undefined
        if (entry.execution?.elapsedMs !== undefined && !needsSummaryFlag && (entry.execution.thinking !== undefined || thinking === undefined)) return entry
        return { ...entry, execution: {
          model: reply.model, provider: finalCall?.provider ?? availableProfiles.find(item => item.id === finalProfileId)?.provider, profileId: finalProfileId, thinking,
          ...entry.execution, elapsedMs: entry.execution?.elapsedMs ?? reply.elapsedMs, ...(needsSummaryFlag ? { isSummary: true } : {})
        } }
      }))
      transcriptRef.current = completed
      setMessages(completed); onMessagesChange?.(completed)
      completionInput = completed.filter(message => message.role === 'user').at(-1)?.content ?? message.content
      replyCompleteCallback.current?.()
      if (reply.compaction) {
        const updated = { ...reply.compaction, coveredMessages: reply.compaction.coveredMessages + (appliedCompaction ? appliedCompaction.coveredMessages - 1 : 0) }
        setCompaction(updated); onCompactionChange?.(updated)
      } else if (conversationId) { setCompaction(undefined); onCompactionChange?.(undefined) }
      setNotice([reply.compaction ? '已自动压缩上下文，完整记录已保留' : '', reply.truncated ? '已达到输出上限，可在设置中调整' : '', ...(reply.warnings ?? [])].filter(Boolean).join(' · '))
    } catch (e) {
      if (completedReply) { setNotice('回复已完成，但界面收尾失败，请重新打开对话查看结果'); return }
      // 批准答复和请求结果是两条 IPC；先确定批准是否被接收，再决定是否恢复队列项。
      await approvalSubmission.current?.catch(() => {})
      const approved = approvedPlanRequest.current === id
      const error = e instanceof Error ? e.message : '模型请求失败'
      setError(approved ? `${error}。已批准的计划不会重新入队，请确认已发生的改动后再继续。` : error)
      if (requestIntent !== 'summary' && !approved && !(requestIntent === 'plan' && cancelledRef.current)) setQueue(items => [{ ...item, selection }, ...items])
      setQueuePaused(true)
      if (!cancelledRef.current) {
        try { taskEndCallback.current?.(false, message.content) } catch { setNotice('任务失败通知未能送达') }
      }
    }
    finally {
      if (completedReply) {
        try { taskEndCallback.current?.(true, completionInput) } catch { setNotice(previous => [previous, '任务完成通知未能送达'].filter(Boolean).join(' · ')) }
      }
      stoppingRequest.current = null; setStopping(false)
      activeRequest.current = null; planningRequest.current = null; liveInteraction.current = null
      setRunningModel(null); approvedModel.current = null
      approvedPlanRequest.current = null; approvalSubmission.current = null; setReviewModel(null)
      // 成功、失败和取消均结束测速，保留统计至下一轮。
      const lastExecution = transcriptRef.current.at(-1)?.execution
      const recordedMs = lastExecution?.roundId === id ? lastExecution.elapsedMs : undefined
      setOutputSpeed(speed => finishOutputSpeed(speed, completedReply, recordedMs))
      setExecution(undefined)
      // 完全访问确认有独立的请求 ID，仅由对应的 approval-end 关闭。
      busyRef.current = false; setRequestId(null); setPending(null); streamBuffer.clear(); setAgentStatus(''); setApprovals([]); setCommandApproval(null); setApprovalDetailsOpen(false); setRepeatId(null); setInteraction(null); setPlanProgress('')
      try { onBusyChange(false) }
      catch { setNotice('界面运行状态更新失败，请重新打开对话') }
    }
  }
  const canStartRequest = (): boolean => Boolean(selectedProfile && historyReady && projectReady && !deletionRunning.current && !requestId && !busyRef.current && !editingId && !permissionChanging && !thinkingSaving && !settingsDisabled && !projectChangePending)
  const handledSummary = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!summaryRequestId || !active || !historyReady || handledSummary.current === summaryRequestId) return
    handledSummary.current = summaryRequestId
    onSummaryHandled?.(summaryRequestId)
    if (!conversationId || !messages.length) return setError('没有可生成摘要的对话历史')
    if (!selectedProfile) return setError('请先配置并选择模型')
    if (!projectReady || projectChangePending) return setError('请等待项目就绪后重新生成摘要')
    if (queue.length) return setError('请先处理待发送消息，再生成摘要')
    if (!canStartRequest()) return setError('当前对话正在处理中，请稍后重新生成摘要')
    // 完整摘要提示词由主进程注入本次请求，聊天记录只保留简短操作名。
    void send({ id: summaryRequestId, role: 'user', content: SUMMARY_REQUEST_LABEL }, 'summary')
  })
  // 失效的队首保留原位，修复、删除或重新排序后不再显示旧提示。
  const headSelection = !editingId && !requestId && !settingsDisabled && settingsReady ? queue[0]?.selection : undefined
  const headProfile = headSelection && profileFor(headSelection)
  const queueIssue = useMemo(() => selectionIssue(headSelection, headProfile), [headSelection, headProfile, selectionIssue])
  // 后台消费不依赖会话或窗口是否可见。
  useEffect(() => {
    if (!queue.length || queuePaused || editingId) return
    if (queueIssue) setQueuePaused(true)
    else if (canStartRequest()) void send(queue[0])
  })
  const deleteRound = useCallback(async (index: number): Promise<void> => {
    if (busyRef.current || deletionRunning.current || !historyReady) throw new Error('请等待当前任务结束后删除')
    if (messages[index]?.role !== 'user') throw new Error('这轮对话已变化，请重试')
    deletionRunning.current = true; setDeletingRound(true)
    try {
      onBusyChange(true, true)
      const nextIndex = messages.findIndex((message, position) => position > index && message.role === 'user')
      const end = nextIndex < 0 ? messages.length : nextIndex
      const removedHashes = new Set(messages.slice(index, end).flatMap(message => message.snapshotHash ? [message.snapshotHash] : []))
      const history = conversationId ? unwrapModelResult(await window.piRunner.deleteAgentRound(conversationId, index, messages[index].historyId)) : null
      const retained = reconcileTranscript(transcriptRef.current, history ?? [...messages.slice(0, index), ...messages.slice(end)])
      nativeHistory.current = history !== null
      historyRestoredCallback.current?.(nativeHistory.current)
      transcriptRef.current = retained
      setMessages(retained); onMessagesChange?.(retained)
      setCompaction(undefined); onCompactionChange?.(undefined)
      onSnapshotsChange?.((snapshots ?? []).flatMap(snapshot => {
        if (removedHashes.has(snapshot.after.hash) || snapshot.messageIndex !== undefined && snapshot.messageIndex >= index && snapshot.messageIndex < end) return []
        return [{ ...snapshot, ...(snapshot.messageIndex !== undefined && snapshot.messageIndex >= end ? { messageIndex: snapshot.messageIndex - (end - index) } : {}) }]
      }))
      setStatistics(null); setOutputSpeed(undefined); setExecution(undefined); setNotice(''); setError('')
    } finally { deletionRunning.current = false; setDeletingRound(false); onBusyChange(false, true) }
  }, [messages, conversationId, historyReady, snapshots, onMessagesChange, onCompactionChange, onSnapshotsChange, onBusyChange])
  const executionStatus = !requestId ? undefined : stopping ? '正在停止任务…'
    : outputSpeed?.phase === 'finished' ? '正在收尾…' : agentStatus || '正在等待模型回复…'
  return <section className="model-chat" aria-label="模型对话">
    {interaction && <PlanDialog key={interaction.id} open={active && interactionOpen} interaction={interaction} stopping={stopping} modelSettingsBusy={thinkingSaving}
      approvalError={executionModel ? undefined : '请选择可用的执行模型。'}
      modelPicker={disabled => <ConversationModelPicker executionOnly profile={executionModel?.profile} lockedThinking={executionModel?.selection.thinking} profiles={availableProfiles} providers={providers} disabled={disabled || settingsDisabled} onSelect={id => {
        const target = usableProfiles.find(item => item.id === id)
        if (target) setReviewModel({ profile: target, selection: selectionFor(target) })
      }} onThinkingChange={changeThinking} onOpenSettings={onOpenSettings} />}
      onDismiss={() => setInteractionOpen(false)} onCancel={stopRequest} onRespond={async response => {
      if (!requestId || !conversationId || stoppingRequest.current === requestId) throw new Error('计划交互已失效')
      const approval = response.decision === 'approve'
      if (approval && !executionModel) throw new Error('请选择可用的执行模型')
      const progress = response.answers ? '已提交回答，正在与模型沟通…' : response.decision === 'revise' ? '已提交修改意见，正在完善计划…' : ''
      setPlanProgress(progress)
      if (approval && executionModel) approvedModel.current = { ...executionModel, persist: Boolean(reviewModel && reviewModel.profile.id !== runningModel?.profile.id) }
      const submission = window.piRunner.respondPlanInteraction(requestId, conversationId, interaction.id, approval && reviewModel ? { ...response, executionModelId: reviewModel.selection.id, executionSelection: reviewModel.selection } : response)
        .then(unwrapModelResult).then(() => {
          if (activeRequest.current !== requestId) return
          if (approval) markPlanApproved(requestId)
          syncPlanInteraction.current?.(requestId)
        })
      if (approval) approvalSubmission.current = submission
      try { await submission }
      catch (e) { setPlanProgress(''); throw e }
    }} />}
    {active && fullConfirmation && conversationId && <FullAccessDialog key={fullConfirmation.approval.id} onRespond={async allow => {
      try { unwrapModelResult(await window.piRunner.respondToolApproval(fullConfirmation.requestId, conversationId, fullConfirmation.approval.id, allow)) }
      catch (e) { setError(e instanceof Error ? e.message : '权限确认失败，请重试') }
    }} />}
    <ChatTranscript onDeleteRound={deleteRound} deletingRound={deletingRound || !historyReady} notificationNavigationRequest={historyReady ? notificationNavigationRequest : 0} project={project} active={active} scrollToLatestRequest={scrollToLatestRequest} snapshots={snapshots} messages={messages} pendingMessage={pending?.message ?? null} streamedText={streamedText} agentStatus={executionStatus} isBusy={Boolean(requestId)} execution={liveExecution} hasProfile={Boolean(selectedProfile || runningModel)} settingsDisabled={settingsDisabled} onOpenSettings={onOpenSettings} />
    <div className="composer-wrap" hidden={!active}>
      {requestId && !interaction && planProgress && <div className="plan-waiting plan-progress" role="status"><LoaderCircle size={18} className="plan-progress-spinner" aria-hidden="true" /><span>{planProgress}</span></div>}
      {interaction && <div className="plan-waiting"><span>{interaction.kind === 'questions' ? '计划正在等待你的答复' : '计划已准备好，等待你的批准'}</span><Button variant="outline" className="plan-review-trigger" onClick={() => setInteractionOpen(true)}>{interaction.kind === 'questions' ? '确认需求' : '审阅计划'}</Button></div>}
      {autoApproval !== null && <div className="plan-waiting"><span>本次对话仅对相同目录、工具和参数的重复操作自动{autoApproval ? '批准' : '拒绝'}；必须人工确认的操作仍会提醒</span><Button variant="outline" onClick={clearRepeat}>恢复提醒</Button></div>}
      <PagedList items={approvals} pageSize={10} label="待审批请求">{page => page.map(approval => <ToolApprovalCard key={approval.id} approval={approval} repeat={repeatId === approval.id} onRepeatChange={checked => setRepeatId(checked ? approval.id : null)} onViewDetails={() => { if (isCommandApproval(approval)) setCommandApproval(approval); else setApprovalDetailsOpen(true) }} onRespond={async allow => {
        if (!requestId || !conversationId) return
        try { await respondApproval(requestId, approval, allow) }
        catch (e) { setError(e instanceof Error ? e.message : '审批回应失败，请重试') }
      }} />)}</PagedList>
      {active && commandApproval && <CommandApprovalDialog open onOpenChange={open => { if (!open) setCommandApproval(null) }} approval={commandApproval} repeat={repeatId === commandApproval.id} onRepeatChange={checked => setRepeatId(checked ? commandApproval.id : null)} onRespond={async allow => {
        if (!requestId || !conversationId) return
        try { await respondApproval(requestId, commandApproval, allow); setCommandApproval(null) }
        catch (e) { setError(e instanceof Error ? e.message : '审批回应失败，请重试') }
      }} />}
      <ToolApprovalDiffDialog open={active && approvalDetailsOpen} onOpenChange={setApprovalDetailsOpen} approvals={approvals} getPreview={getApprovalPreview} />
      {active && summaryRequestId && !historyReady && !historyLoadFailed && <p className="request-notice" role="status">正在恢复对话历史，稍后生成摘要…</p>}
      {active && historyLoadFailed && <div className="plan-waiting"><span role="alert">{summaryRequestId ? '无法恢复会话历史，重试成功后将继续生成摘要。' : '无法恢复会话历史，待发送消息已保留。'}</span><Button variant="outline" onClick={() => { setHistoryLoadFailed(false); setHistoryLoadAttempt(attempt => attempt + 1) }}>重试恢复历史</Button></div>}
      {active && error && <p className="error" role="alert">{error}</p>}
      {active && queueIssue && <p className="error" role="alert">队首消息的{queueIssue}，请编辑该条消息后继续执行。</p>}
      {active && notice && <p className="request-notice" role="status">{notice}</p>}
      <ChatComposer onReadingChange={setAttachmentReading} stopping={stopping} active={active} queue={queue} editingId={editingId} queuePaused={queuePaused}
        onResumeQueue={queueIssue || !projectReady || projectChangePending ? undefined : () => setQueuePaused(false)}
        onCancelEdit={restoreDraft} onEditQueued={editQueued} onDeleteQueued={deleteQueued} onReorderQueued={reorderQueued}
        intentMode={editingItem?.intentMode ?? intentMode} onIntentChange={changeIntent} permissionMode={permissionMode} onPermissionChange={conversationId ? changePermission : undefined}
        profile={composerProfile} lockedThinking={draftSelection?.thinking} messageOnly={queueMode} modelIssue={composerIssue}
        onResetModel={draftSelection && selectedProfile ? () => editingId ? chooseDraftModel(selectedProfile) : setDraftSelection(undefined) : undefined}
        profiles={availableProfiles} providers={providers} onSelectModel={selectComposerModel} onThinkingChange={queueMode ? chooseDraftModel : changeThinking}
        prompt={prompt} images={images} skillIds={skillIds} onSkillsChange={setSkillIds} onImagesChange={setImages} isBusy={Boolean(requestId)} hasMessages={messages.length > 0}
        settingsDisabled={settingsDisabled || thinkingSaving || permissionChanging || deletingRound || !projectReady || projectChangePending}
        sendWithCtrlEnter={sendWithCtrlEnter} onPromptChange={setPrompt} onOpenSettings={onOpenSettings} onSend={submit} onCancel={() => { void stopRequest().catch(() => setError('取消请求失败，请重试')) }} />
      {active && <ComposerStatus outputSpeed={displayedSpeed} executionStatus={executionStatus} latestReply={latestStatistics?.reply} subscriptionUsage={subscriptionUsage} openrouterUsage={openrouterUsage} deepseekBalance={deepseekBalance} compressionThreshold={compressionThreshold} project={project} profile={statusProfile} contextSource={contextSource} contextLimit={statusProfile?.contextTokens} messages={statusMessages} prompt={prompt} skillIds={skillIds} instruction={customPrompt} attachments={images} usage={contextUsage} rateLimits={matchingStatistics?.reply.rateLimits} onOpenProject={() => {
        if (project) void window.piRunner.openProjectDirectory(project).catch(() => setError('无法打开项目目录，请检查目录是否存在后重试'))
      }} />}
    </div>
  </section>
}

export default memoWithStableCallbacks(ModelChat)
