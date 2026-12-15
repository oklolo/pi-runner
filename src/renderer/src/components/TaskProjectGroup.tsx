import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Modal } from '@/components/ui/modal'
import { ChevronRight, Ellipsis, Eraser, FileText, MessageCircleQuestion, LoaderCircle, MessageCircle, SquarePen, Info, MessageCirclePlus, Pin, PinOff, Trash2 } from 'lucide-react'
import { useRef, useState } from 'react'
import { EMPTY_CONVERSATION_PREVIEW, UNLINKED_PROJECT_LABEL, type Task } from '../app-types'
import { formatTaskTime } from '../task-time'

export interface TaskProjectGroupProps {
  root: string
  onRequestTaskRemoval?: (task: Task) => void
  hideRemovalDialog?: boolean
  tasks: Task[]
  currentTaskId?: string
  busyTaskIds: string[]
  waitingTaskIds: string[]
  projectBusy: boolean
  now?: number
  creationDisabled?: boolean
  collapsed: boolean
  canRemoveProjects: boolean
  projectName: string
  removalDisabled: boolean
  isRemovalPending: boolean
  onToggleCollapsed: () => void
  onRemovalPendingChange: (open: boolean) => void
  onEditProject: () => void
  onRemoveProject: () => void
  onSelectTask: (task: Task, action?: 'summarize') => void
  onEditTask: (task: Task) => void
  onRemoveTask: (task: Task) => void
  onCreateTask: () => void
}

function TaskActions({ task, onSelectTask, busy, disabled, pinned, onTogglePin, onRequestTaskClear, onEditTask, onRemoveTask, onRequestTaskRemoval }: { task: Task; busy: boolean; disabled: boolean; pinned: boolean; onTogglePin?: (id: string) => void; onRequestTaskClear?: (task: Task) => void } & Pick<TaskProjectGroupProps, 'onSelectTask' | 'onEditTask' | 'onRemoveTask' | 'onRequestTaskRemoval'>): React.JSX.Element {
  // 已淘汰的原生历史只保留预览和发送时间，打开会话后再核验实际消息。
  const hasHistory = task.messages !== undefined ? task.messages.length > 0
    : Boolean(task.lastSentAt || (task.preview && task.preview !== EMPTY_CONVERSATION_PREVIEW))
  const [open, setOpen] = useState(false)
  const openingDialog = useRef(false)
  const openFromMenu = (action: () => void): void => {
    openingDialog.current = true
    action()
  }
  return <>
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button type="button" className="task-more-button" aria-label={`对话 ${task.title} 的更多操作`}><Ellipsis size={16} aria-hidden="true" /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="project-actions-menu" side="right" align="start" sideOffset={6} onCloseAutoFocus={event => {
        if (openingDialog.current) {
          event.preventDefault()
          openingDialog.current = false
        }
      }}>
        <DropdownMenuItem disabled={disabled} onSelect={() => openFromMenu(() => onEditTask(task))}><Info size={14} aria-hidden="true" />编辑对话信息</DropdownMenuItem>
        {onTogglePin && <DropdownMenuItem onSelect={() => onTogglePin(task.id)}>{pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}{pinned ? '取消置顶' : '置顶对话'}</DropdownMenuItem>}
        <DropdownMenuItem disabled={busy || disabled || !hasHistory || Boolean(task.queuedMessages?.length)} onSelect={() => onSelectTask(task, 'summarize')}><FileText size={14} aria-hidden="true" />生成对话摘要</DropdownMenuItem>
        {onRequestTaskClear && <DropdownMenuItem disabled={busy || disabled} onSelect={() => openFromMenu(() => onRequestTaskClear(task))}><Eraser size={14} aria-hidden="true" />清空对话</DropdownMenuItem>}
        <DropdownMenuItem className="project-remove-menu-item" disabled={busy || disabled} onSelect={() => openFromMenu(() => onRequestTaskRemoval ? onRequestTaskRemoval(task) : setOpen(true))}><Trash2 size={14} aria-hidden="true" />删除对话</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    <Modal open={open} onOpenChange={setOpen} title="删除对话？" description={`将删除“${task.title}”的全部消息和草稿，删除后无法恢复。项目文件会保留。`} closeDisabled={busy || disabled}>
      <div className="modal-actions">
        <Button variant="outline" autoFocus onClick={() => setOpen(false)}>取消</Button>
        <Button variant="destructive" disabled={busy || disabled} onClick={() => { setOpen(false); onRemoveTask(task) }}>确认删除</Button>
      </div>
    </Modal>
  </>
}

export function TaskProjectHeading({ root, tasks, waitingTaskIds, projectBusy, creationDisabled = false, collapsed, canRemoveProjects, projectName, removalDisabled, isRemovalPending, onToggleCollapsed, onRemovalPendingChange, onEditProject, onRemoveProject, onCreateTask, hideRemovalDialog }: TaskProjectGroupProps): React.JSX.Element {
  const projectWaiting = tasks.some(task => waitingTaskIds.includes(task.id))
  const openingDialog = useRef(false)
  const openFromMenu = (open: () => void): void => {
    openingDialog.current = true
    open()
  }
  return <div className={`project-heading-row ${root === UNLINKED_PROJECT_LABEL ? 'project-heading-conversations' : ''} ${collapsed && (projectBusy || projectWaiting) ? 'project-running' : ''}`}>
      <Button className="project-heading" aria-expanded={!collapsed} onClick={onToggleCollapsed}>
        <span className="project-folder" aria-hidden="true"><ChevronRight className={`project-chevron ${collapsed ? '' : 'expanded'}`} size={15} /></span>
        <span>{root === UNLINKED_PROJECT_LABEL ? root : projectName}</span>
      </Button>
      {collapsed && (projectBusy || projectWaiting) && <span className="project-running-status" role="status" aria-label={projectWaiting ? '项目中有对话等待输入' : '项目中有对话正在执行'}>{projectWaiting ? <MessageCircleQuestion size={14} aria-hidden="true" /> : <LoaderCircle className="task-spinner" size={14} aria-hidden="true" />}</span>}
      <span className="project-action-tooltip-trigger project-create-tooltip" tabIndex={creationDisabled ? 0 : undefined}><Button className="project-create-button conversation-action-button" aria-label={root === UNLINKED_PROJECT_LABEL ? '新建普通对话' : `在项目 ${projectName} 中新建对话`} disabled={creationDisabled} onClick={onCreateTask}><MessageCirclePlus size={14} aria-hidden="true" /></Button></span>
      {canRemoveProjects && <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button type="button" className="project-more-button" aria-label={`项目 ${projectName} 的更多操作`}><Ellipsis size={16} aria-hidden="true" /></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent className="project-actions-menu" side="right" align="start" sideOffset={6} onCloseAutoFocus={event => {
          if (openingDialog.current) {
            event.preventDefault()
            openingDialog.current = false
          }
        }}>
          <DropdownMenuItem disabled={creationDisabled} onSelect={() => openFromMenu(onEditProject)}><Info size={14} aria-hidden="true" />编辑项目信息</DropdownMenuItem>
          <DropdownMenuItem className="project-remove-menu-item" disabled={removalDisabled || projectBusy || projectWaiting} onSelect={() => openFromMenu(() => onRemovalPendingChange(true))}><Trash2 size={14} aria-hidden="true" />移除项目</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>}
      {canRemoveProjects && !hideRemovalDialog && <Modal open={isRemovalPending} onOpenChange={onRemovalPendingChange} title="移除项目？" description="同时移除此项目的对话，并删除 Pi Runner 快照数据。项目文件会保留。" closeDisabled={removalDisabled}>
        <div className="modal-actions">
          <Button variant="outline" autoFocus disabled={removalDisabled} onClick={() => onRemovalPendingChange(false)}>取消</Button>
          <Button variant="destructive" disabled={removalDisabled} onClick={onRemoveProject}>确认移除</Button>
        </div>
      </Modal>}
    </div>
}

export function TaskProjectRow({ task, pinned = false, onTogglePin, onRequestTaskClear, currentTaskId, busyTaskIds, waitingTaskIds, now = Date.now(), creationDisabled = false, onSelectTask, onEditTask, onRemoveTask, onRequestTaskRemoval }: Pick<TaskProjectGroupProps, 'currentTaskId' | 'busyTaskIds' | 'waitingTaskIds' | 'now' | 'creationDisabled' | 'onSelectTask' | 'onEditTask' | 'onRemoveTask' | 'onRequestTaskRemoval'> & { task: Task; pinned?: boolean; onTogglePin?: (id: string) => void; onRequestTaskClear?: (task: Task) => void }): React.JSX.Element {
  const busy = busyTaskIds.includes(task.id)
  const waiting = waitingTaskIds.includes(task.id)
  const editing = !busy && !waiting && !task.unreadCompletion && Boolean(task.draft?.trim() || task.draftImages?.length || task.draftSkillIds?.length)
  const time = formatTaskTime(task.updatedAt, now)
  return <div className={`task-row ${task.id === currentTaskId ? 'selected' : ''} ${busy || waiting ? 'running' : ''}`} key={task.id}>
  <Button className={`task-item project-task-item ${task.id === currentTaskId ? 'selected' : ''} ${busy ? 'running' : ''}`} aria-current={task.id === currentTaskId ? 'true' : undefined} onClick={() => onSelectTask(task)}>
    <span className="task-title">{editing ? <SquarePen className="task-icon" size={13} aria-hidden="true" /> : <MessageCircle className="task-icon" size={13} aria-hidden="true" />}{pinned && <Pin className="task-icon" size={12} role="img" aria-label="已置顶" />}<b>{task.title}</b>{editing && <span className="sr-only" role="status" aria-label="正在编辑" />}</span>
    {waiting ? <span className="task-input-status" role="status" aria-label="等待输入"><MessageCircleQuestion size={14} aria-hidden="true" /></span> : busy ? <span className="task-running-status" role="status" aria-label="正在回复"><LoaderCircle className="task-spinner" size={14} aria-hidden="true" /></span> : task.unreadCompletion ? <span className="task-completed-status" role="status" aria-label="已完成，未读"><span className="task-unread-dot" aria-hidden="true" /></span> : time && <time className="task-time" dateTime={new Date(task.updatedAt!).toISOString()}>{time}</time>}
  </Button>
  <TaskActions task={task} onSelectTask={onSelectTask} onRequestTaskClear={onRequestTaskClear} pinned={pinned} onTogglePin={onTogglePin} busy={busy || waiting} disabled={creationDisabled} onEditTask={onEditTask} onRemoveTask={onRemoveTask} onRequestTaskRemoval={onRequestTaskRemoval} />
  </div>
}

export function TaskProjectGroup(props: TaskProjectGroupProps): React.JSX.Element {
  return <section className="project-group">
    <TaskProjectHeading {...props} />
    {!props.collapsed && props.tasks.map(task => <TaskProjectRow key={task.id} {...props} task={task} />)}
    {!props.collapsed && !props.tasks.length && <Button className="project-start conversation-action-button" disabled={props.creationDisabled} onClick={props.onCreateTask}><MessageCirclePlus size={14} aria-hidden="true" />新建对话</Button>}
  </section>
}
