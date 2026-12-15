import { useEffect, useState } from 'react'
import { Check, CircleAlert, Copy } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

export function CopyMessageButton({ text, idleLabel = '复制消息', showLabel = false }: { text: string; idleLabel?: string; showLabel?: boolean }): React.JSX.Element {
  const [status, setStatus] = useState<'idle' | 'copying' | 'copied' | 'error'>('idle')
  useEffect(() => {
    if (status !== 'copied' && status !== 'error') return
    const timer = setTimeout(() => setStatus('idle'), 2000)
    return () => clearTimeout(timer)
  }, [status])
  const Icon = status === 'copied' ? Check : status === 'error' ? CircleAlert : Copy
  const label = status === 'copied' ? '已复制' : status === 'error' ? '复制失败，请重试' : idleLabel
  const copy = async (): Promise<void> => {
    if (status === 'copying') return
    setStatus('copying')
    try { await window.piRunner.copyText(text); setStatus('copied') }
    catch { setStatus('error') }
  }
  const button = <Button type="button" variant={showLabel ? 'secondary' : 'ghost'} size={showLabel ? 'sm' : 'icon'} className="message-copy" aria-label={label} aria-disabled={status === 'copying'} onClick={() => void copy()}>
    <Icon size={14} aria-hidden="true" className={status === 'error' ? 'text-[var(--error)]' : undefined} />
    {showLabel ? <span role="status">{status === 'error' ? '复制失败' : label}</span>
      : <span className="sr-only" role="status">{status === 'copied' || status === 'error' ? label : ''}</span>}
  </Button>
  return showLabel ? button : <Tooltip><TooltipTrigger asChild>{button}</TooltipTrigger><TooltipContent>{label}</TooltipContent></Tooltip>
}
