import { estimateTokens, type AgentSession } from '@earendil-works/pi-coding-agent'
import { compressionBudget, estimateTextTokens } from '../../shared/context'
import { sessionContext, summaryContextTokens } from './session-transcript'
import { ModelError } from './model-validation'

export function agentBudget(model: { contextWindow: number; maxTokens: number }, threshold?: number) {
  const window = model.contextWindow
  const budget = compressionBudget(window, model.maxTokens, threshold)
  // SDK 使用严格大于，状态栏与发送前检查使用大于等于。
  return { window, budget, reserveTokens: window - budget + 1, keepRecentTokens: Math.min(20000, Math.floor(window / 4)) }
}

type Budget = ReturnType<typeof agentBudget>

// SDK 按字符数选择保留边界。系统提示、旧摘要和首条超长输入不应把整段历史都挤进保留区。
function recentTokens(session: AgentSession, cap: number): number {
  let first: number | undefined
  let rest = 0
  for (const message of session.messages) {
    if (message.role === 'system' || message.role === 'compactionSummary') continue
    const size = estimateTokens(message)
    if (first === undefined) first = size
    else rest += size
  }
  return Math.max(1, Math.min(cap, rest, Math.floor(((first ?? 0) + rest) / 4)))
}

function contextSize(session: AgentSession, summaryPrompt?: string): number {
  return summaryPrompt ? summaryContextTokens(session.sessionManager, summaryPrompt) : sessionContext(session.sessionManager, session.systemPrompt).tokens
}

function checkWindow(session: AgentSession, window: number, pending = 0, summaryPrompt?: string): void {
  if (contextSize(session, summaryPrompt) + pending >= window) {
    throw new ModelError('压缩后上下文仍超过模型窗口，请减少附件、缩小任务范围或切换更大上下文的模型。原对话记录已保留')
  }
}

/** 在 SDK 的工具循环内使用原生自动压缩；调用 session.compact() 会终止正在运行的任务。 */
export function installTurnCompaction(session: AgentSession, limits: Budget): void {
  const prepare = session.agent.prepareNextTurnWithContext
  if (!prepare) return
  session.agent.prepareNextTurnWithContext = async (turn, signal) => {
    signal?.throwIfAborted()
    if (!session.autoCompactionEnabled || sessionContext(session.sessionManager, session.systemPrompt).tokens < limits.budget) {
      return prepare(turn, signal)
    }
    // 中文工具结果按字符数 / 4 可能远低于状态栏估算。已达到压缩点，仅在本次 SDK 检查中强制触发。
    const settings = session.settingsManager
    const previous = settings.getCompactionSettings(session.model)
    settings.applyOverrides({ compaction: { reserveTokens: limits.window, keepRecentTokens: recentTokens(session, limits.keepRecentTokens) } })
    try {
      const next = await prepare(turn, signal)
      signal?.throwIfAborted()
      checkWindow(session, limits.window)
      return next
    } finally {
      settings.applyOverrides({ compaction: previous })
    }
  }
}

/** 外部输入与计划交接都在入队前检查，SDK 自身的发送前检查尚不含新消息。 */
export async function compactBeforeInput(session: AgentSession, limits: Budget, pending: number, signal: AbortSignal, options: { baseline?: number; summaryPrompt?: string } = {}): Promise<void> {
  signal.throwIfAborted()
  const { baseline, summaryPrompt } = options
  if (estimateTextTokens(summaryPrompt ?? session.systemPrompt) + pending >= limits.budget) {
    throw new ModelError('当前消息或附件超过可用上下文，请缩短消息、减少附件或提高模型上下文上限')
  }
  const used = !summaryPrompt && baseline !== undefined ? baseline : contextSize(session, summaryPrompt)
  if (!session.messages.length || used + pending < limits.budget) return
  const settings = session.settingsManager
  const previous = settings.getCompactionSettings(session.model)
  settings.applyOverrides({ compaction: { keepRecentTokens: recentTokens(session, limits.keepRecentTokens) } })
  try {
    // 发送前和 SDK 的自动压缩均由 session_before_compact 生成摘要。
    await session.compact()
    signal.throwIfAborted()
    checkWindow(session, limits.window, pending, summaryPrompt)
  } catch (error) {
    if (error instanceof Error && (error.message === 'Already compacted' || error.message.startsWith('Nothing to compact'))) {
      throw new ModelError('没有可进一步压缩的历史，请缩短消息、减少附件或切换更大上下文的模型')
    }
    throw error
  } finally {
    settings.applyOverrides({ compaction: previous })
  }
}
