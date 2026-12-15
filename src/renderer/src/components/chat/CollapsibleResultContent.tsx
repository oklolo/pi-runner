import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import { Button } from '../ui/button'
import { useTranscriptState } from './TranscriptState'

const PREVIEW_HEIGHT = 110

interface Props {
  children: ReactNode
  toggleSuffix?: string
  action?: ReactNode
}

export function CollapsibleResultContent({ children, toggleSuffix = '', action }: Props): React.JSX.Element {
  const [expanded, setExpanded] = useTranscriptState('result-expanded', false)
  const contentId = useId()
  const bodyRef = useRef<HTMLDivElement>(null)
  const [overflows, setOverflows] = useState(true)
  useLayoutEffect(() => {
    // 观察未裁剪的正文，窗口宽度、字号和代码排版变化后重新判断是否需要折叠。
    const body = bodyRef.current!
    const measure = (): void => {
      const rect = body.getClientRects()[0]
      if (rect) setOverflows(rect.height > PREVIEW_HEIGHT)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(body)
    return () => observer.disconnect()
  }, [])
  const collapsed = overflows && !expanded
  const toggle = overflows && <Button type="button" variant="ghost" className="plan-card-toggle" aria-expanded={expanded} aria-controls={contentId} onClick={() => setExpanded(value => !value)}>
    <ChevronRight size={14} className={expanded ? 'chat-disclosure-chevron open' : 'chat-disclosure-chevron'} aria-hidden="true" />
    {expanded ? '收起' : '展开'}{toggleSuffix}
  </Button>
  return <>
    <div id={contentId} className="plan-card-content" style={{ maxHeight: collapsed ? PREVIEW_HEIGHT : undefined }} inert={collapsed}>
      <div ref={bodyRef} className="flow-root">{children}</div>
    </div>
    {action ? <div className="result-card-actions">{toggle}{action}</div> : toggle}
  </>
}
