import { LoaderCircle } from 'lucide-react'
import { ModelIcon } from './ModelIcon'
import { thinkingLabel, type ChatExecution } from '../../../../shared/models'

export function formatExecutionDuration(elapsedMs: number): string {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  return `${minutes >= 60 ? `${Math.floor(minutes / 60)} 时 ` : ''}${minutes % 60} 分 ${seconds % 60} 秒`
}

export function ExecutionLabel({ execution, elapsedMs, status, busy = false }: { execution?: ChatExecution; elapsedMs?: number; status?: string; busy?: boolean }): React.JSX.Element {
  const thinking = thinkingLabel(execution?.thinking)
  const duration = elapsedMs === undefined ? undefined : formatExecutionDuration(elapsedMs)
  return <strong className="chat-execution">{busy ? <LoaderCircle className="chat-execution-spinner" size={15} aria-label="对话进行中" /> : <ModelIcon model={execution?.model} provider={execution?.provider} />}<span className="chat-execution-model">{execution?.model || '模型未记录'}</span>
    {thinking && <span className="chat-execution-duration" aria-label={`推理等级 ${thinking}`}>· {thinking}</span>}
    {duration && <span className="chat-execution-duration" aria-label={`${busy ? '已执行' : '执行耗时'} ${duration}`}>· {duration}</span>}
    {status && <span className="chat-execution-status" role="status">· {status}</span>}
  </strong>
}
