import { useEffect, useMemo } from 'react'
import { Check, ChevronRight, CirclePause, Clock, Layers, LoaderCircle, Sparkles, X } from 'lucide-react'
import type { ChatExecution, ChatMessage, ChatWorkItem } from '../../../../shared/models'
import { Button } from '../ui/button'
import { ExecutionLabel, formatExecutionDuration, useExecutionElapsed } from './ExecutionLabel'
import { ChatMarkdown } from './ChatMarkdown'
import { CollapsibleResultContent } from './CollapsibleResultContent'
import { CopyMessageButton } from './CopyMessageButton'
import { TranscriptScope, useTranscriptState } from './TranscriptState'
import { TranscriptPagedList } from './TranscriptPagedList'
import { hasPlanResult, PlanResultCard } from './PlanResultCard'
import { WorkItemSummary } from './WorkItemSummary'
import { AiReviewReason } from './AiReviewReason'
import { AnimatedDisclosure } from './AnimatedDisclosure'

const toolLabels: Record<string, string> = { bash: '运行命令', powershell: '运行命令', read: '读取文件', read_many: '批量读取文件', download_many: '批量下载文件', write_many: '批量写入文件', edit_many: '批量编辑文件', write: '写入文件', download: '下载文件', edit: '编辑文件', delete: '删除文件', mkdir: '创建目录', rmdir: '删除目录', move: '移动或重命名', copy: '复制文件或目录', stat: '查看文件或目录信息', ls: '查看目录', find: '查找文件或目录', grep: '搜索内容', read_skill_file: '读取技能文件', report_skill_usage: '说明技能用途', ask_user_question: '确认需求', submit_plan: '提交计划' }

function BatchFileList({ items }: { items: unknown[] }): React.JSX.Element {
  return <><div className="chat-work-detail-label">本次操作的文件 · {items.length}</div><ul className="chat-work-file-list">{items.map((value, index) => {
    const path = value && typeof value === 'object' && 'path' in value && typeof value.path === 'string' ? value.path : '未提供文件路径'
    return <li key={index}>{path}</li>
  })}</ul></>
}

function WorkItem({ item, busy = false }: { item: ChatWorkItem; busy?: boolean }): React.JSX.Element {
  const [open, setOpen] = useTranscriptState('work-open', false)
  const label = item.kind === 'thinking' ? '思考' : toolLabels[item.name ?? ''] ?? item.name ?? '工具调用'
  const batchItems = ['read_many', 'download_many', 'write_many', 'edit_many'].includes(item.name ?? '') && Array.isArray(item.args?.items) ? item.args.items : undefined
  const interrupted = item.state === 'interrupted' || (!busy && !item.completed && item.kind === 'tool')
  const waiting = busy && !item.completed && (item.state === 'queued' || item.state === 'waiting')
  const stateText = item.isError ? '执行失败' : interrupted ? '未完成' : waiting ? item.stateText ?? (item.state === 'queued' ? '等待执行' : '等待确认') : ''
  const command = item.name === 'bash' || item.name === 'powershell'
  // 兼容未记录 completed 的旧思考记录，不将空文本误报为工具仍在执行。
  const emptyContent = item.kind === 'thinking'
    ? busy && item.completed === false ? '正在思考，等待可展示的文本…' : '模型未返回可展示的思考文本。'
    : item.completed ? '无文本输出' : stateText || '正在执行，等待结果…'
  return <div className="chat-work-item">
    <Button variant="ghost" className="chat-work-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      {item.kind === 'thinking' ? <Sparkles size={14} /> : item.isError ? <X size={14} /> : item.completed ? <Check size={14} /> : interrupted ? <CirclePause size={14} aria-label="未完成" /> : waiting ? <Clock size={14} aria-label={stateText} /> : <LoaderCircle size={14} className="chat-execution-spinner" aria-label="正在执行" />}
      <span className="chat-work-summary"><span>{label}</span><WorkItemSummary item={item} stateText={stateText} /></span>
      <ChevronRight size={14} className={open ? 'chat-disclosure-chevron open' : 'chat-disclosure-chevron'} />
    </Button>
    {item.aiReviewDetails && <AiReviewReason reviews={item.aiReviewDetails} showTarget={Boolean(batchItems)} />}
    <AnimatedDisclosure open={open}><div className="chat-work-detail">
      {batchItems && <BatchFileList items={batchItems} />}
      {item.kind === 'tool' && <><div className="chat-work-detail-label">{command ? '命令' : '输入参数'}</div><pre>{command ? String(item.args?.command ?? '') : JSON.stringify(item.args, null, 2)}</pre><div className="chat-work-detail-label">执行结果</div></>}
      <pre>{item.content || emptyContent}</pre>
    </div></AnimatedDisclosure>
  </div>
}

interface CallGroup { start: number; messages: ChatMessage[] }

/** 正文输出结束当前组；跨分页先分组，避免连续调用被页边界拆开。 */
function groupCalls(messages: ChatMessage[]): CallGroup[] {
  const groups: CallGroup[] = []
  messages.forEach((message, index) => {
    const previous = groups.at(-1)
    if (previous && !previous.messages.at(-1)?.content.trim()) previous.messages.push(message)
    else groups.push({ start: index, messages: [message] })
  })
  return groups
}

function groupDuration(group: CallGroup, next: CallGroup | undefined, totalMs: number | undefined, executing: boolean): string {
  const start = group.start === 0 ? 0 : group.messages[0].call?.roundOffsetMs
  const end = next ? next.messages[0].call?.roundOffsetMs : totalMs
  if (start !== undefined && end !== undefined) {
    // 先取整累计值再作差，各组显示的秒数之和才等于顶部总秒数。
    // 实时边界可能比界面最近一次秒级刷新更新，不让分组时间超出当前顶部时间。
    const limit = totalMs ?? end
    const seconds = Math.floor(Math.min(end, limit) / 1000) - Math.floor(Math.min(start, limit) / 1000)
    return `${executing ? '已耗时' : '耗时'} ${formatExecutionDuration(seconds * 1000)}`
  }
  let recordedMs = 0
  for (const message of group.messages) {
    if (message.call?.elapsedMs === undefined) return '耗时未记录'
    recordedMs += message.call.elapsedMs
  }
  return `模型调用累计耗时 ${formatExecutionDuration(recordedMs)}`
}

function CallActivity({ group, executing = false, status, duration }: { group: CallGroup; executing?: boolean; status?: string; duration: string }): React.JSX.Element {
  const [open, setOpen] = useTranscriptState('call-open', false)
  const currentStatus = status || '正在等待模型回复…'
  return <div className="chat-call">
    <Button variant="ghost" className="chat-call-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      {executing ? <LoaderCircle size={14} className="chat-execution-spinner" aria-label="正在执行" /> : <Layers size={14} />}<span>{duration}</span>{group.messages.length > 1 && <span className="chat-call-count" aria-label={`${group.messages.length} 次调用`}>{group.messages.length}</span>}<ChevronRight size={14} className={open ? 'chat-disclosure-chevron open' : 'chat-disclosure-chevron'} />
    </Button>
    <AnimatedDisclosure open={open}><div className="chat-work-list"><TranscriptPagedList preferLatest={executing} items={group.messages} label="组内调用记录">{(page, start) => page.map((message, offset) => <TranscriptScope key={start + offset} id={`call:${group.start + start + offset}`}>
      {message.call?.work.length ? <TranscriptPagedList preferLatest={executing && start + offset === group.messages.length - 1} items={message.call.work} label="工具记录">{work => work.map(item => <TranscriptScope key={item.id} id={`work:${item.id}`}><WorkItem item={item} busy={executing && start + offset === group.messages.length - 1} /></TranscriptScope>)}</TranscriptPagedList> : !(executing && start + offset === group.messages.length - 1) && <p className="chat-call-empty">{message.call ? '本次调用仅生成回复，没有工具执行或可展示的思考记录。' : '此历史调用未保存工作详情。'}</p>}
    </TranscriptScope>)}</TranscriptPagedList>
      {executing && <div className="chat-work-item" role="status" aria-live="polite">
        <div className="chat-work-progress"><LoaderCircle size={14} className="chat-execution-spinner" aria-hidden="true" /><span>{currentStatus}</span></div>
      </div>}
    </div></AnimatedDisclosure>
  </div>
}

export function RoundActivity({ project, messages, execution, startedAt, status, busy = false, initiallyOpen = true }: { project?: string | null; messages: ChatMessage[]; execution?: ChatExecution & { pausedAt?: number }; startedAt?: number; status?: string; busy?: boolean; initiallyOpen?: boolean }): React.JSX.Element {
  const [disclosure, setDisclosure] = useTranscriptState('round-open', { busy, open: busy && initiallyOpen })
  const open = disclosure.busy === busy ? disclosure.open : busy && initiallyOpen
  useEffect(() => {
    if (disclosure.busy !== busy) setDisclosure({ busy, open: busy && initiallyOpen })
  }, [busy, disclosure.busy, initiallyOpen, setDisclosure])
  const final = messages.at(-1)
  const roundExecution = execution ?? final?.execution
  const elapsedMs = useExecutionElapsed(roundExecution, startedAt)
  const groups = useMemo(() => groupCalls(messages), [messages])
  const hasPlanCards = messages.some(message => message.call?.work.some(hasPlanResult))
  // 计划轮可能以空正文的工具调用结束，只取最后一段可见回复，保留 Markdown 原文。
  const replyText = busy ? undefined : hasPlanCards
    ? messages.slice().reverse().find(message => message.role === 'assistant' && message.content.trim())?.content
    : final?.content
  const result = !busy && !hasPlanCards && final?.content && <ChatMarkdown project={project} content={final.content} snapshotId={final.codeSnapshotId} />
  const statistics = roundExecution?.roundStatistics
  const lastStatus = statistics?.calls?.at(-1)?.status
  const isSummary = roundExecution?.isSummary && lastStatus !== 'aborted' && lastStatus !== 'error'
  return <>
    <div className="chat-round-header">
      <Button variant="ghost" className="chat-round-toggle" aria-expanded={open} onClick={() => setDisclosure({ busy, open: !open })}>
        <ExecutionLabel execution={roundExecution} elapsedMs={elapsedMs} status={status} busy={busy} /><ChevronRight size={14} className={open ? 'chat-disclosure-chevron open' : 'chat-disclosure-chevron'} />
      </Button>
      {replyText?.trim() && <div className="chat-round-copy"><CopyMessageButton text={replyText} idleLabel="复制回复内容" /></div>}
    </div>
    <AnimatedDisclosure open={open}>
    {busy && !groups.length && <div className="chat-round-calls">
      <div className="chat-work-item" role="status" aria-live="polite"><div className="chat-work-progress"><LoaderCircle size={14} className="chat-execution-spinner" aria-hidden="true" /><span>{status || '正在等待模型回复…'}</span></div></div>
    </div>}
    {groups.length > 0 && <div className="chat-round-calls"><TranscriptPagedList preferLatest={busy} items={groups} label="调用记录">{(page, start) => page.map((group, offset) => { const message = group.messages.at(-1)!; const index = group.start + group.messages.length - 1; return <TranscriptScope id={`call:${group.start}`} key={group.start}><div className="chat-call-section">
      <CallActivity group={group} executing={busy && index === messages.length - 1} status={status} duration={groupDuration(group, groups[start + offset + 1], elapsedMs, busy && index === messages.length - 1)} />
      {(!hasPlanCards || busy) && message.content && (busy || index < messages.length - 1) && <ChatMarkdown project={project} content={message.content} snapshotId={message.codeSnapshotId} />}
    </div></TranscriptScope> })}</TranscriptPagedList></div>}
    </AnimatedDisclosure>
    {hasPlanCards ? <div className="chat-round-result plan-round-results">{messages.map((message, index) => <TranscriptScope key={index} id={`plan-call:${index}`}>
      {!busy && message.content && <ChatMarkdown project={project} content={message.content} snapshotId={message.codeSnapshotId} />}
      {message.call?.work.filter(hasPlanResult).map(item => <TranscriptScope key={item.id} id={`plan-result:${item.id}`}><PlanResultCard item={item} project={project} /></TranscriptScope>)}
    </TranscriptScope>)}</div> : result && <div className="chat-round-result">
      {isSummary && replyText?.trim() ? <section className="plan-result-card plan-summary-card" aria-label="对话摘要">
        <div className="plan-card-heading">对话摘要
          {(statistics?.truncated || lastStatus === 'truncated') && <span className="plan-card-status text-[var(--warning)]">已达输出上限，摘要不完整</span>}
        </div>
        <CollapsibleResultContent action={<CopyMessageButton text={replyText} idleLabel="复制摘要" showLabel />}>
          {result}
        </CollapsibleResultContent>
      </section> : result}
    </div>}
  </>
}
