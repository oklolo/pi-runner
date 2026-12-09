import { useLayoutEffect, useState } from 'react'
import { LoaderCircle } from 'lucide-react'
import { ModelIcon } from './ModelIcon'
import type { ChatExecution } from '../../../../shared/models'

export function formatExecutionDuration(elapsedMs: number): string {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000))
  if (seconds < 60) return `${seconds} 秒`
  return `${Math.floor(seconds / 60)}分 ${seconds % 60}秒`
}

export function useExecutionElapsed(execution: (ChatExecution & { pausedAt?: number }) | undefined, startedAt?: number): number | undefined {
  const [now, setNow] = useState(() => performance.now())
  useLayoutEffect(() => {
    if (startedAt === undefined || execution?.pausedAt !== undefined) return
    setNow(performance.now())
    const timer = setInterval(() => setNow(performance.now()), 1000)
    return () => clearInterval(timer)
  }, [startedAt, execution?.pausedAt])
  return startedAt === undefined ? execution?.elapsedMs : Math.max(0, (execution?.pausedAt ?? now) - startedAt)
}

export function ExecutionLabel({ execution, elapsedMs, status, busy = false }: { execution?: ChatExecution; elapsedMs?: number; status?: string; busy?: boolean }): React.JSX.Element {
  return <strong className="chat-execution">{busy ? <LoaderCircle className="chat-execution-spinner" size={15} aria-label="对话进行中" /> : <ModelIcon model={execution?.model} provider={execution?.provider} />}<span className="chat-execution-model">{execution?.model || '模型未记录'}</span>
    {elapsedMs !== undefined && <span className="chat-execution-duration" aria-label={`${busy ? '已执行' : '执行耗时'} ${formatExecutionDuration(elapsedMs)}`}>· {formatExecutionDuration(elapsedMs)}</span>}
    {status && <span className="chat-execution-status" role="status">· {status}</span>}
  </strong>
}
