import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'

export interface ToolApprovalActionsProps {
  fullForRound: boolean
  onFullForRoundChange(checked: boolean): void
  onRespond(allow: boolean): Promise<void>
  disabled: boolean
}

/** 卡片和命令详情使用同一份授权选择，只有明确批准才开启本轮完全访问。 */
export function ToolApprovalActions({ fullForRound, onFullForRoundChange, onRespond, disabled, onViewDetails }: ToolApprovalActionsProps & { onViewDetails?(): void }): React.JSX.Element {
  const [answering, setAnswering] = useState(false)
  const busy = disabled || answering
  const respond = async (allow: boolean): Promise<void> => {
    if (busy) return
    setAnswering(true)
    try { await onRespond(allow) }
    finally { setAnswering(false) }
  }
  return <div className={onViewDetails ? 'tool-approval-actions' : 'command-approval-footer'}>
    {onViewDetails && <Button type="button" variant="ghost" className="tool-approval-details" disabled={busy} onClick={onViewDetails}>查看详情</Button>}
    <label className="tool-approval-round" title="本轮任务不再逐项请求批准，任务结束后自动恢复原权限。">
      <Checkbox disabled={busy} checked={fullForRound} onCheckedChange={value => onFullForRoundChange(value === true)} />
      <span>本轮开启完全访问</span>
    </label>
    <div className="tool-approval-buttons">
      <Button type="button" variant="outline" disabled={busy} onClick={() => void respond(false)}>拒绝</Button>
      <Button type="button" className="tool-approval-approve" disabled={busy} onClick={() => void respond(true)}>{fullForRound ? '批准并开启完全访问' : '批准'}</Button>
    </div>
    {fullForRound && <small role="status">本轮所有待审批和后续操作（包括删除文件、执行命令）将不再逐项确认。</small>}
  </div>
}
