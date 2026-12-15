import { DEFAULT_COMMAND_APPROVAL_REASON, type ToolApproval } from '../../../shared/models'

const COMMAND_TOOLS = ['bash', 'powershell']

/** 审批参数来自主进程已校验的 JSON。只有完整操作相同才可沿用决定，不能只匹配命令名或路径。 */
export function repeatApprovalKey(conversationId: string, approval: ToolApproval): string | undefined {
  if (approval.mustConfirm || approval.aiReviewed || approval.tool === 'full-access') return undefined
  return JSON.stringify([conversationId, approval.cwd, approval.tool, approval.args, approval.reason])
}

/** 终端命令审批使用独立弹窗展示完整命令，文件改动仍使用对比视图。 */
export function isCommandApproval(approval: ToolApproval): boolean {
  return COMMAND_TOOLS.includes(approval.tool) || typeof approval.args.command === 'string'
}

/** 只有编辑和写入需要文件对比，其余操作按普通审批展示。 */
export function isFileChangeApproval(approval: ToolApproval): boolean {
  return ['edit', 'write'].includes(approval.tool)
}

/** 审批弹窗展示的实际命令；缺少命令字段时退回完整参数。 */
export function approvalCommand(approval: ToolApproval): string {
  return typeof approval.args.command === 'string' ? approval.args.command : JSON.stringify(approval.args, null, 2)
}

/** 省略重复的模式说明，保留额外批准原因。 */
export function commandApprovalNotice(approval: ToolApproval): string | undefined {
  const reason = approval.reason.trim()
  return !reason || reason === DEFAULT_COMMAND_APPROVAL_REASON ? undefined : reason
}
