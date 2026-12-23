import { FilePenLine, FilePlus2, FileSearch, ShieldQuestion, Terminal, Trash2 } from 'lucide-react'
import { ToolApprovalActions, type ToolApprovalActionsProps } from './ToolApprovalActions'
import { AiReviewBadge } from './AiReviewBadge'
import { AiReviewReason } from './AiReviewReason'
import { SyntaxCode } from './SyntaxCode'
import { highlightCommand } from '../../lib/command-syntax'
import { isCommandApproval } from '../../lib/tool-approval'
import type { ToolApproval } from '../../../../shared/models'

function operation(approval: ToolApproval) {
  const terminal = isCommandApproval(approval)
  const file = !terminal && typeof approval.args.path === 'string' ? approval.args.path : ''
  const command = terminal && typeof approval.args.command === 'string' ? approval.args.command : ''
  const deletion = /^(?:rm|del|erase|Remove-Item)\s+(?:(?:-[\w-]+)\s+)*(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*$/i.exec(command)
  const target = file || (deletion ? deletion[1] ?? deletion[2] ?? deletion[3] : '')
  const name = target.split(/[\\/]/).filter(Boolean).at(-1) ?? ''
  if (deletion || ['delete', 'remove', 'rmdir'].includes(approval.tool)) return { title: `请求删除${name ? ` ${name}` : '文件或目录'}`, path: target || approval.cwd, icon: Trash2 }
  if (approval.tool === 'mkdir') return { title: `请求创建目录 ${name}`, path: file, icon: FilePlus2 }
  if (['move', 'copy'].includes(approval.tool)) return { title: `请求${approval.tool === 'move' ? '移动或重命名' : '复制'} ${name}`, path: `${file} → ${String(approval.args.destination ?? '')}`, icon: FilePenLine }
  if (approval.tool === 'edit') return { title: `请求修改 ${name || '文件'}`, path: file, icon: FilePenLine }
  if (approval.tool === 'write') return { title: `请求写入 ${name || '文件'}`, path: file, icon: FilePlus2 }
  if (approval.tool === 'download') return { title: `请求下载 ${name || '文件'}`, path: `${String(approval.args.url ?? '')} → ${file}`, icon: FilePlus2 }
  if (['read', 'ls', 'find', 'grep', 'stat'].includes(approval.tool)) return { title: `请求访问 ${name || '文件或目录'}`, path: file || approval.cwd, icon: FileSearch }
  if (command) return { title: '请求执行终端命令', path: command, icon: Terminal }
  return { title: '请求批准操作', path: file || approval.cwd, icon: ShieldQuestion }
}

export function ToolApprovalCard({ approval, ...actions }: ToolApprovalActionsProps & { approval: ToolApproval; onViewDetails(): void }): React.JSX.Element {
  const summary = operation(approval)
  const Icon = summary.icon
  return <section className="tool-approval-card" aria-label="工具操作审批">
    <Icon size={18} aria-hidden="true" />
    <div className="tool-approval-summary"><strong>{summary.title}<AiReviewBadge show={approval.aiReviewed} /></strong><small title={summary.path}>{Icon === Terminal ? <SyntaxCode code={summary.path} language="shell" inline tokens={highlightCommand(summary.path)} /> : summary.path}</small>{approval.mustConfirm && !approval.aiReviewed && <div className="tool-approval-reason">{approval.reason}</div>}{approval.aiReviewed && <AiReviewReason reviews={[{ decision: 'ask', reason: approval.aiReviewReason, model: approval.aiReviewModel, provider: approval.aiReviewProvider }]} />}</div>
    <ToolApprovalActions {...actions} />
  </section>
}
