import { Tooltip } from 'radix-ui'
import type { OutputSpeed } from '../../../../shared/models'
import { formatExecutionDuration as duration } from './ExecutionLabel'

const positive = (value: number): number => Number.isFinite(value) && value > 0 ? value : 0
const formatRate = (value: number, approximate = false): string => {
  if (!positive(value)) return approximate ? '—' : '0 tok/s'
  if (value < 0.1) return '< 0.1 tok/s'
  return `${approximate ? '约 ' : ''}${value < 10 ? Number(value.toFixed(1)) : Math.round(value)} tok/s`
}
const aboutRate = (value: number): string => formatRate(value, true)
const phaseLabels: Record<OutputSpeed['phase'], string> = {
  preparing: '准备中…', connecting: '等待响应…', streaming: '测速中…', idle: '等待输出…', tool: '执行中…',
  waiting: '等待确认', retrying: '重试中…', compacting: '压缩中…', stopping: '停止中…', finishing: '收尾中…', finished: '已结束'
}

function Sparkline({ samples }: { samples: OutputSpeed['samples'] }): React.JSX.Element | null {
  // 横轴按有效采样顺序排列，暂停后恢复输出也连续绘制。
  if (!Array.isArray(samples)) return null
  const points = samples.slice(-60).filter(item => Number.isFinite(item?.tokensPerSecond) && item.tokensPerSecond >= 0)
  if (!points.length) return null
  const width = 96, height = 30
  const max = Math.max(...points.map(item => item.tokensPerSecond)) || 1
  const coords = points.map((item, index) => ({
    x: points.length > 1 ? index / (points.length - 1) * (width - 6) + 3 : width / 2,
    y: height - 3 - item.tokensPerSecond / max * (height - 6)
  }))
  const line = coords.map(({ x, y }) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')
  const last = coords.at(-1)
  return <svg className="speed-tooltip-sparkline" width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
    {coords.length > 1 && <polyline points={line} fill="none" strokeLinejoin="round" />}
    {last && <circle cx={last.x} cy={last.y} r={2} />}
  </svg>
}

export function SpeedIndicator({ speed, status }: { speed: OutputSpeed; status?: string }): React.JSX.Element {
  const finished = speed.phase === 'finished'
  const outputTokens = positive(speed.outputTokens)
  const elapsedMs = positive(speed.elapsedMs)
  const average = positive(speed.averageTokensPerSecond)
  const recent = speed.phase === 'streaming' ? positive(speed.recentTokensPerSecond) : 0
  // 短回复或非流式响应没有连续采样，只在展示时按全程耗时估算。
  const overall = finished && !average && outputTokens > 0 && elapsedMs > 0
  const current = overall ? outputTokens * 1000 / elapsedMs : finished ? average : recent
  const label = current <= 0 ? '任务状态' : overall ? '按任务耗时估算' : finished ? '平均生成速度' : '最近 3 秒'
  const summary = current > 0 ? `${finished ? '平均' : '实时'} ${formatRate(current)}` : phaseLabels[speed.phase]
  const rateText = current > 0 ? aboutRate(current) : summary
  return <Tooltip.Provider delayDuration={180}>
    <Tooltip.Root>
      <Tooltip.Trigger asChild><span className="composer-speed" tabIndex={0} aria-label={`${current > 0 ? '输出速度' : '任务状态'}：${summary}`}>{summary}</span></Tooltip.Trigger>
      <Tooltip.Portal><Tooltip.Content className="composer-status-tooltip speed-tooltip" side="top" align="end" sideOffset={8} collisionPadding={12}>
        {status && status !== summary && <div>{status}</div>}
        <div className="speed-tooltip-heading">
          <div className="speed-tooltip-current">
            <span className="speed-tooltip-label">{label}</span>
            <span className="speed-tooltip-value">{rateText}</span>
          </div>
          <Sparkline samples={speed.samples} />
        </div>
        <div className="speed-tooltip-figures">
          <div><span>{finished ? '总耗时' : '本轮平均'}</span><b>{finished ? duration(elapsedMs) : aboutRate(average)}</b></div>
          <div><span>累计输出</span><b>{speed.estimated ? '约 ' : ''}{outputTokens.toLocaleString('zh-CN')} tok</b></div>
          <div><span>峰值</span><b>{aboutRate(speed.peakTokensPerSecond)}</b></div>
        </div>
        <div className="speed-tooltip-footer">
          <span>首响应</span><span>{speed.firstResponseMs == null || !Number.isFinite(speed.firstResponseMs) ? '—' : `${(speed.firstResponseMs / 1000).toFixed(1)} 秒`}</span>
          {!finished && <><span>已执行</span><span>{duration(elapsedMs)}</span></>}
        </div>
      </Tooltip.Content></Tooltip.Portal>
    </Tooltip.Root>
  </Tooltip.Provider>
}
