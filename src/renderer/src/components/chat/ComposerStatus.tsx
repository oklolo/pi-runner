import { Tooltip } from 'radix-ui'
import { useDeferredValue, useMemo, useState } from 'react'
import { Monitor } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { ChatAttachment, ChatMessage, ModelProfileView, ModelRateLimit, ModelReply, ModelUsage, OutputSpeed } from '../../../../shared/models'
import { replyReserve } from '../../../../shared/output-tokens'
import { SpeedIndicator } from './SpeedIndicator'
import { agentContextWindow, compressionLimits, DEFAULT_COMPRESSION_THRESHOLD, estimateContextTokens } from '../../../../shared/context'
export { estimateTextTokens } from '../../../../shared/context'
import { SubscriptionLimits } from './SubscriptionLimits'
import { OpenrouterLimits } from './OpenrouterLimits'
import { GoogleLimits } from './GoogleLimits'
import { DeepseekBalance } from './DeepseekBalance'
import { RoundUsageDialog } from './RoundUsageDialog'

interface Props {
  project?: string | null
  profile?: ModelProfileView
  contextLimit?: number | null
  contextSource?: string
  messages: ChatMessage[]
  prompt: string
  skillIds?: string[]
  instruction?: string
  attachments?: ChatAttachment[]
  compressionThreshold?: number
  usage?: ModelUsage
  outputSpeed?: OutputSpeed
  executionStatus?: string
  latestReply?: ModelReply
  rateLimits?: ModelRateLimit[]
  subscriptionUsage?: import('../../../../shared/models').ChatgptUsage
  openrouterUsage?: import('../../../../shared/models').OpenrouterUsage
  deepseekBalance?: import('../../../../shared/models').DeepseekBalance
  onOpenProject(): void
}

const compact = (value: number): string => value >= 1000 ? `${Number((value / 1000).toFixed(1))}K` : String(value)
const number = (value: number): string => value.toLocaleString('en-US')

export function ComposerStatus({ project, profile, contextLimit, contextSource, messages, prompt, skillIds, instruction = '', attachments, usage, outputSpeed, executionStatus, latestReply, rateLimits, subscriptionUsage, openrouterUsage, deepseekBalance, compressionThreshold = DEFAULT_COMPRESSION_THRESHOLD, onOpenProject }: Props): React.JSX.Element {
  const [detailsReply, setDetailsReply] = useState<ModelReply>()
  const openDetails = (): void => { if (latestReply) setDetailsReply(latestReply) }
  const measured = usage && usage.inputTokens > 0 ? usage : undefined
  // 历史估算与草稿估算一样延后到低优先级，避免流式期间对整段历史逐字符重算阻塞交互。
  const deferredMessages = useDeferredValue(messages)
  const history = useMemo(() => {
    // 原生历史展示完整记录，但压缩只依据当前会话上下文。流式临时消息可能追加在快照之后。
    let lastAssistant = -1
    for (let i = deferredMessages.length - 1; i >= 0; i--) {
      const message = deferredMessages[i]
      if (message.nativeContext) {
        const { tokens, estimated } = message.nativeContext
        const trailing = deferredMessages.slice(i + 1)
        return { tokens: tokens + estimateContextTokens(trailing), estimated: estimated || trailing.length > 0 }
      }
      if (lastAssistant < 0 && message.role === 'assistant') lastAssistant = i
    }
    if (!measured || lastAssistant < 0) return { tokens: estimateContextTokens(deferredMessages, instruction), estimated: true }
    const trailing = deferredMessages.slice(lastAssistant + 1)
    return { tokens: measured.inputTokens + measured.outputTokens + estimateContextTokens(trailing), estimated: trailing.length > 0 }
  }, [deferredMessages, instruction, measured?.inputTokens, measured?.outputTokens])
  // 附件解码与正文输入分开缓存，避免每次按键都解码大文本或统计图片。
  const attachmentTokens = useMemo(() => attachments?.length
    ? estimateContextTokens([{ role: 'user', content: '', images: attachments }]) - 4 : 0, [attachments])
  // 状态栏允许短暂落后于输入，避免长草稿的逐字符估算阻塞按键响应。
  const deferredPrompt = useDeferredValue(prompt)
  const draftTokens = useMemo(() => {
    const content = deferredPrompt.trim()
    return content || attachments?.length || skillIds?.length ? estimateContextTokens([{ role: 'user', content, skillIds }]) : 0
  }, [deferredPrompt, attachments?.length, skillIds])
  const used = history.tokens + draftTokens + attachmentTokens
  const configuredLimit = contextLimit ?? profile?.contextTokens
  const limit = profile ? agentContextWindow(profile, configuredLimit) : configuredLimit
  const limits = limit ? compressionLimits(limit, profile ? replyReserve(profile, limit, profile.maxTokens) : 0, compressionThreshold) : null
  const budget = limits?.budget ?? null
  const atBudget = budget !== null && used >= budget
  // 只有实际达到压缩点才显示 100%，避免四舍五入提前满环。
  const percent = budget === null ? null : atBudget ? 100 : Math.min(99, Math.round(used * 100 / budget))
  const meterWidth = percent ?? 0
  // 圆环与浮层按显示百分比分级，不改变实际压缩点。
  const level = meterWidth >= 90 ? 'critical' : meterWidth >= 75 ? 'caution' : undefined
  const usageLabel = percent === null ? `${compact(used)} tokens` : `${percent}%`
  const projectName = project?.split(/[\\/]/).filter(Boolean).at(-1) ?? project
  const estimated = history.estimated || draftTokens > 0

  return <Tooltip.Provider delayDuration={180}>
    <div className="composer-status" aria-label="对话信息">
      {project && <Button type="button" variant="ghost" className="composer-project" title={project} aria-label={`打开项目目录：${projectName}`} onClick={onOpenProject}><Monitor size={13} aria-hidden="true" /><span>{projectName}</span></Button>}
      <div className="composer-status-details">
        {outputSpeed && <SpeedIndicator speed={outputSpeed} status={executionStatus} />}
        {profile?.provider === 'chatgpt' && <SubscriptionLimits usage={subscriptionUsage} latestReply={latestReply} onDetails={openDetails} />}
        {profile?.provider === 'openrouter' && <OpenrouterLimits model={profile.model} usage={openrouterUsage} latestReply={latestReply} onDetails={openDetails} />}
        {profile?.provider === 'deepseek' && <DeepseekBalance balance={deepseekBalance} latestReply={latestReply} onDetails={openDetails} />}
        {profile?.provider === 'google' && <GoogleLimits latestReply={latestReply} contextLimit={contextLimit} onDetails={openDetails} />}
        {(profile?.provider === 'openai' || profile?.provider === 'custom') && <Tooltip.Root>
          <Tooltip.Trigger asChild><Button type="button" variant="ghost" className="composer-limits" aria-label="当前模型使用限制">
            {rateLimits?.length ? rateLimits.map(item => <span key={item.kind}>{item.kind === 'requests' ? '请求' : 'Token'} 剩余 {Math.round(item.remaining / item.limit * 100)}%</span>) : '使用限制：暂未提供'}
          </Button></Tooltip.Trigger>
          <Tooltip.Portal><Tooltip.Content className="composer-status-tooltip" side="top" align="end" sideOffset={8} collisionPadding={12}>
            <strong>当前模型使用限制</strong>
            {rateLimits?.length ? rateLimits.map(item => <div key={item.kind}>{item.kind === 'requests' ? '请求' : 'Token'}：剩余 {number(item.remaining)} / {number(item.limit)}{item.reset ? ` · ${item.reset} 后重置` : ''}</div>) : <div>模型服务尚未返回使用限制。</div>}
            <div>显示最近一次请求返回的 API 限制。</div>
          </Tooltip.Content></Tooltip.Portal>
        </Tooltip.Root>}
        <Tooltip.Root>
          <Tooltip.Trigger asChild><Button type="button" variant="ghost" className="composer-context" data-level={level} aria-label={`压缩前上下文占用：${usageLabel}`}>
            <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
              <circle className="context-ring-track" cx="10" cy="10" r="8" />
              {meterWidth > 0 && <circle className="context-ring-value" cx="10" cy="10" r="8" pathLength="100" strokeDasharray={`${meterWidth} 100`} transform="rotate(-90 10 10)" />}
            </svg>
            <span>{usageLabel}</span>
          </Button></Tooltip.Trigger>
          <Tooltip.Portal><Tooltip.Content className="composer-status-tooltip context-tooltip" data-level={level} side="top" align="end" sideOffset={8} collisionPadding={12}>
            <div className="context-tooltip-heading"><span>压缩前上下文占用</span><b>{percent === null ? '—' : usageLabel}</b></div>
            <div aria-hidden="true" className="context-tooltip-meter"><div style={{ width: `${meterWidth}%` }} /></div>
            <div className="context-tooltip-figures"><span>{estimated ? '≈ ' : ''}{number(used)} tokens</span>{budget !== null && <span>/ {number(budget)}</span>}</div>
            <dl className="context-tooltip-limits">
              <dt>模型最大上下文</dt><dd>{limit ? `${contextSource ? `（${contextSource}）` : configuredLimit ? '' : '（默认）'}${number(limit)}` : '未配置'}</dd>
              {limit && limits ? <>
                <dt>设定压缩值</dt><dd>（{limits.percent}%）{number(limits.configured)}</dd>
                <dt>输出预留</dt><dd>{number(limits.reservedOutput)}</dd>
                <dt>实际压缩点</dt><dd className={atBudget ? 'is-warning' : undefined}>（{Number((limits.budget / limit * 100).toFixed(1))}%）{number(limits.budget)}</dd>
              </> : null}
            </dl>
          </Tooltip.Content></Tooltip.Portal>
        </Tooltip.Root>
      </div>
    </div>
    {detailsReply && <RoundUsageDialog reply={detailsReply} onClose={() => setDetailsReply(undefined)} />}
  </Tooltip.Provider>
}
