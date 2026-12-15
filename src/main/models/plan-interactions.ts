import { randomUUID } from 'node:crypto'
import type { AgentEvent, PlanInteraction, PlanResponse } from '../../shared/models'
import { ModelError } from './model-validation'
import { isModelSelection } from '../../shared/model-selection'

/** 交互绑定请求和会话；等待时暂停超时，取消后立即失效。 */
export class PlanInteractionManager {
  private pending = new Map<string, { requestId: string; conversationId: string; interaction: PlanInteraction; finish(response: PlanResponse): void }>()
  constructor(private readonly emit: (event: AgentEvent) => void) {}
  /** undefined 表示客户端已有同一份交互；null 表示当前不再等待。 */
  getPending(requestId: string, conversationId: string, knownId?: string): PlanInteraction | null | undefined {
    for (const pending of this.pending.values()) {
      if (pending.requestId === requestId && pending.conversationId === conversationId) {
        return pending.interaction.id === knownId ? undefined : structuredClone(pending.interaction)
      }
    }
    return null
  }
  private notify(event: AgentEvent): void {
    try { this.emit(event) }
    catch { console.warn('计划交互事件发送失败，界面可重新同步等待状态') }
  }
  ask(requestId: string, conversationId: string, details: Omit<PlanInteraction, 'id'>, signal: AbortSignal, onWaiting: (waiting: boolean) => void): Promise<PlanResponse> {
    signal.throwIfAborted()
    if (this.getPending(requestId, conversationId)) throw new ModelError('本轮已有待处理的计划交互')
    const interaction = structuredClone({ ...details, id: randomUUID() })
    return new Promise((resolve, reject) => {
      const settle = (complete: () => void): void => {
        if (!this.pending.delete(interaction.id)) return
        signal.removeEventListener('abort', abort)
        try { onWaiting(false) } catch { console.warn('计划等待状态无法刷新') }
        this.notify({ type: 'plan-interaction-end', requestId, conversationId, interactionId: interaction.id })
        complete()
      }
      const abort = (): void => settle(() => reject(new ModelError('计划交互已取消')))
      this.pending.set(interaction.id, { requestId, conversationId, interaction, finish: response => settle(() => resolve(response)) })
      signal.addEventListener('abort', abort, { once: true })
      try {
        onWaiting(true)
        if (this.pending.has(interaction.id)) this.emit({ type: 'plan-interaction', requestId, conversationId, interaction })
      } catch { settle(() => reject(new ModelError('无法显示计划交互，请重新打开会话后重试'))) }
    })
  }
  respond(requestId: string, conversationId: string, id: string, value: unknown): void {
    const pending = this.pending.get(id)
    if (!pending || pending.requestId !== requestId || pending.conversationId !== conversationId) throw new ModelError('计划交互已失效或不属于当前任务')
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ModelError('计划回应无效')
    const response = value as PlanResponse
    if (pending.interaction.kind === 'questions') {
      const answers = response.answers
      if (!answers || typeof answers !== 'object' || Array.isArray(answers)) throw new ModelError('请回答计划问题')
      const clean: Record<string, string> = {}
      for (const question of pending.interaction.questions ?? []) {
        const answer = Object.hasOwn(answers, question.id) ? answers[question.id] : undefined
        if (typeof answer !== 'string' || !answer.trim() || answer.length > 8000) throw new ModelError('每个问题都需要选择选项或填写回答')
        clean[question.id] = answer.trim()
      }
      pending.finish({ answers: clean })
    } else {
      if (!['approve', 'revise'].includes(response.decision ?? '')) throw new ModelError('请选择批准或修改计划')
      if (response.feedback !== undefined && (typeof response.feedback !== 'string' || response.feedback.length > 8000)) throw new ModelError('修改意见不能超过 8000 个字符')
      if (response.decision === 'revise' && !response.feedback?.trim()) throw new ModelError('请填写希望如何修改计划')
      if (response.executionModelId !== undefined && (typeof response.executionModelId !== 'string' || !response.executionModelId.trim() || response.executionModelId.length > 128)) throw new ModelError('执行模型无效')
      if (response.executionSelection !== undefined && (!isModelSelection(response.executionSelection) || response.executionSelection.id !== response.executionModelId)) throw new ModelError('执行模型选择无效')
      pending.finish({ decision: response.decision, feedback: response.feedback?.trim(), executionModelId: response.executionModelId, executionSelection: response.executionSelection })
    }
  }
}
