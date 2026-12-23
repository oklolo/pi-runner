import { Terminal } from 'lucide-react'
import { ToolApprovalActions, type ToolApprovalActionsProps } from './ToolApprovalActions'
import { Modal } from '@/components/ui/modal'
import { SyntaxCode } from './SyntaxCode'
import { AiReviewBadge } from './AiReviewBadge'
import { AiReviewReason } from './AiReviewReason'
import { highlightCommand } from '../../lib/command-syntax'
import { approvalCommand, commandApprovalNotice } from '../../lib/tool-approval'
import type { ToolApproval } from '../../../../shared/models'

/**
 * 关闭弹窗不会批准操作，待审批命令仍保留在会话入口处。
 */
export function CommandApprovalDialog({ open, onOpenChange, approval, ...actions }: ToolApprovalActionsProps & {
  open: boolean
  onOpenChange(open: boolean): void
  approval: ToolApproval
}): React.JSX.Element {
  const command = approvalCommand(approval)
  // 默认模式的“逐次确认”说明不展示，只保留额外批准原因。
  const notice = commandApprovalNotice(approval)
  return <Modal open={open} onOpenChange={onOpenChange} title={<span className="tool-approval-file-title"><Terminal size={18} aria-hidden="true" /><span>请求执行终端命令</span><AiReviewBadge show={approval.aiReviewed} /></span>}
    description={notice} contentClassName="command-approval-dialog">
    <div className="command-approval-body">
      {approval.aiReviewed && <AiReviewReason reviews={[{ decision: 'ask', reason: approval.aiReviewReason, model: approval.aiReviewModel, provider: approval.aiReviewProvider }]} />}
      <div className="command-approval-meta"><span>工作目录</span><span className="command-approval-cwd" title={approval.cwd}>{approval.cwd}</span></div>
      <div className="command-approval-command">
        <span className="command-approval-label">命令</span>
        <SyntaxCode code={command} language="shell" copyable tokens={highlightCommand(command)} />
      </div>
    </div>
    <ToolApprovalActions {...actions} />
  </Modal>
}
