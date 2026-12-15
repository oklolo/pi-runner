import { Tooltip } from 'radix-ui'
import type { OutputSpeed } from '../../../../shared/models'
import { formatExecutionDuration as duration } from './ExecutionLabel'

const aboutRate = (value: number): string => {
  if (value <= 0) return '—'
  if (value < 0.1) return '< 0.1 tok/s'
  return `约 ${value < 10 ? Number(value.toFixed(1)) : Math.round(value)} tok/s`
}
const phaseLabels: Record<OutputSpeed['phase'], string> = {
  preparing: '正在准备', connecting: '等待响应', streaming: '测速中…', idle: '等待输出', tool: '执行工具中',
  waiting: '等待你回应', retrying: '正在重试', compacting: '压缩上下文', stopping: '正在停止', finishing: '正在收尾', finished: '已结束'
}

function Sparkline({ samples }: { samples: OutputSpeed['samples'] }): React.JSX.Element {
  const points = samples.slice(-60)
  const width = 96, height = 30
  const max = Math.max(...points.map(item => item.tokensPerSecond), 1)
  const coords = points.map((item, index) => ({
    x: points.length > 1 ? index / (points.length - 1) * (width - 6) + 3 : width / 2,
    y: height - 3 - item.tokensPerSecond / max * (height - 6)
  }))
  const path = coords.map(({ x, y }, index) => {
    const gap = index === 0 || points[index].at - points[index - 1].at >= 3000
    return `${gap ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`
  }).join(' ')
  const last = coords.at(-1)
  return <svg className="speed-tooltip-sparkline" width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
    {path && <path d={path} fill="none" />}
    {last && <circle cx={last.x} cy={last.y} r={2} />}
  </svg>
}

export function SpeedIndicator({ speed, status }: { speed: OutputSpeed; status?: string }): React.JSX.Element {
  const finished = speed.phase === 'finished'
  // 短回复或非流式响应没有连续采样，只在展示时按全程耗时估算。
  const overall = finished && !speed.averageTokensPerSecond && speed.outputTokens > 0 && speed.elapsedMs > 0
  const current = overall ? speed.outputTokens * 1000 / speed.elapsedMs
    : finished ? speed.averageTokensPerSecond : speed.recentTokensPerSecond
  const label = current <= 0 ? '任务状态' : overall ? '按任务耗时估算' : finished ? '平均生成速度' : '最近 3 秒'
  const rateText = current > 0 ? aboutRate(current) : status || phaseLabels[speed.phase]
  const summary = [duration(speed.elapsedMs), current > 0 && status, finished && current > 0 ? `平均 ${rateText}` : rateText].filter(Boolean).join(' · ')
  return <Tooltip.Provider delayDuration={180}>
    <Tooltip.Root>
      <Tooltip.Trigger asChild><span className="composer-speed" tabIndex={0} aria-label={`输出速度：${summary}`}>{summary}</span></Tooltip.Trigger>
      <Tooltip.Portal><Tooltip.Content className="composer-status-tooltip speed-tooltip" side="top" align="end" sideOffset={8} collisionPadding={12}>
        {status && current > 0 && <div>{status}</div>}
        <div className="speed-tooltip-heading">
          <div className="speed-tooltip-current">
            <span className="speed-tooltip-label">{label}</span>
            <span className="speed-tooltip-value">{rateText}</span>
          </div>
          {speed.samples.length > 0 && <Sparkline samples={speed.samples} />}
        </div>
        <div className="speed-tooltip-figures">
          <div><span>{finished ? '总耗时' : '本轮平均'}</span><b>{finished ? duration(speed.elapsedMs) : aboutRate(speed.averageTokensPerSecond)}</b></div>
          <div><span>累计输出</span><b>{speed.estimated ? '约 ' : ''}{speed.outputTokens.toLocaleString('zh-CN')} tok</b></div>
          <div><span>峰值</span><b>{aboutRate(speed.peakTokensPerSecond)}</b></div>
        </div>
        <div className="speed-tooltip-footer"><span>首响应</span><span>{speed.firstResponseMs == null ? '—' : `${(speed.firstResponseMs / 1000).toFixed(1)} 秒`}</span></div>
      </Tooltip.Content></Tooltip.Portal>
    </Tooltip.Root>
  </Tooltip.Provider>
}
