import type { AssistantMessage } from '@earendil-works/pi-ai'
import { estimateTokenWeight } from '../../shared/context'
import type { OutputSpeed } from '../../shared/models'
import { thinkingText } from './pi-thinking'

const WINDOW_MS = 3000
const MIN_SAMPLE_MS = 1000
const BUCKET_MS = 25

type Phase = OutputSpeed['phase']
type Point = { at: number; tokens: number }

/** 每个任务一个实例。总耗时用任务时钟，速度只计连续输出的增量之间的时间。 */
export class OutputSpeedTracker {
  private phase: Phase = 'preparing'
  private totals = {
    output: 0, estimated: false, measuredTokens: 0, measuredMs: 0, peak: 0,
    firstResponseMs: null as number | null, samples: [] as OutputSpeed['samples']
  }
  private beforeCall?: typeof this.totals
  private points: Point[] = []
  private lastPublish = -Infinity
  private lastSample = -Infinity
  private hasLiveSample = false
  private recent = 0
  private readonly timer: ReturnType<typeof setInterval>
  private result?: OutputSpeed

  constructor(private readonly started: number, private readonly emit: (speed: OutputSpeed) => void,
    private readonly now: () => number = () => performance.now()) {
    this.publish(this.now())
    this.timer = setInterval(() => this.tick(), 250)
  }

  /** 事件、请求返回值和历史记录共用同一次结算。准备阶段抛错时由 dispose 兜底。 */
  finish(): OutputSpeed {
    if (this.result) return this.result
    clearInterval(this.timer)
    this.phase = 'finished'
    this.resetWindow()
    this.result = this.snapshot(this.now())
    this.emit(this.result)
    return this.result
  }

  [Symbol.dispose](): void { this.finish() }

  beginCall(): void {
    this.beforeCall = { ...this.totals, samples: [...this.totals.samples] }
    this.pause('connecting')
  }

  discardAttempt(): void {
    if (!this.beforeCall) return
    this.totals = { ...this.beforeCall, samples: [...this.beforeCall.samples] }
    this.pause('retrying')
  }

  endCall(message: AssistantMessage, outputTokens?: number): void {
    const before = this.beforeCall
    if (!before) return
    this.beforeCall = undefined
    if (message.stopReason === 'error' && !message.content.length) {
      // 已丢弃的失败流即便带有部分 usage，也不能再覆盖回滚后的统计。
      this.totals = before
    } else {
      // 有些兼容接口会发占位零。优先用有效用量，只校准总数，不把隐藏推理摊到可见输出上。
      const count = outputTokens || message.usage?.output
      if (Number.isSafeInteger(count) && count > 0) {
        this.totals.output = before.output + count
        this.totals.estimated = before.estimated
      } else if (this.totals.output === before.output) {
        // 非流式响应只有最终消息，不能凭空生成速度样本。
        for (const block of message.content) {
          if (block.type === 'text') this.totals.output += estimateTokenWeight(block.text)
          if (block.type === 'thinking') this.totals.output += estimateTokenWeight(thinkingText(block))
          if (block.type === 'toolCall') this.totals.output += estimateTokenWeight(JSON.stringify(block.arguments))
        }
        if (this.totals.output > before.output) this.totals.estimated = true
      }
      if (this.totals.output > before.output) this.totals.firstResponseMs ??= Math.round(this.now() - this.started)
    }
    // 断流时已进入 idle，仍需立即下发最终用量，不能等下一次状态切换。
    if (this.phase === 'idle') this.publish(this.now())
    else this.pause('idle')
  }

  pause(phase: Exclude<Phase, 'streaming' | 'finished'>): void {
    if (this.phase === 'finished' || this.phase === 'finishing' || this.phase === phase) return
    if (this.phase === 'stopping' && phase !== 'finishing') return
    this.phase = phase
    this.resetWindow()
    this.publish(this.now())
  }

  private resetWindow(): void {
    this.points = []
    this.lastSample = -Infinity
    this.hasLiveSample = false
    this.recent = 0
  }

  delta(text: string): void {
    if (!this.beforeCall || this.phase === 'stopping' || this.phase === 'finishing' || this.phase === 'finished') return
    const tokens = estimateTokenWeight(text)
    if (!tokens) return
    const now = this.now()
    const last = this.points.at(-1)
    const totals = this.totals
    totals.firstResponseMs ??= Math.round(now - this.started)
    totals.output += tokens
    totals.estimated = true
    // 首包只有到达时间，没有生成起点；断流后的首包同样只作新基线。
    const restart = !last || now - last.at >= WINDOW_MS
    if (restart) this.resetWindow()
    else {
      totals.measuredMs += now - last.at
      totals.measuredTokens += tokens
    }
    this.phase = 'streaming'
    // 保留首包基线，合并同一时间桶的密集分片，限制滑窗内的点数。
    const point = { at: now, tokens: totals.measuredTokens }
    if (last && this.points.length > 1 && Math.floor(last.at / BUCKET_MS) === Math.floor(now / BUCKET_MS)) {
      this.points[this.points.length - 1] = point
    } else this.points.push(point)
    while (this.points.length > 1 && now - this.points[1].at >= WINDOW_MS) this.points.shift()

    // 采样与 IPC 节流分离，最后一次增量即使没有单独下发也会计入峰值。
    this.recent = this.recentRate(point)
    totals.peak = Math.max(totals.peak, this.recent)
    const sample = this.updateSamples(now)
    if (restart || sample || now - this.lastPublish >= 250) this.publish(now)
  }

  /** 每秒固定一个点，间隔内只替换活动端点，避免漏掉末段或修改已发布的快照。 */
  private updateSamples(now: number): boolean {
    if (this.recent <= 0) return false
    const samples = this.totals.samples
    const point = { at: Date.now(), tokensPerSecond: this.recent }
    if (this.hasLiveSample) samples[samples.length - 1] = point
    else {
      samples.push(point)
      if (samples.length > 60) samples.shift()
    }
    this.hasLiveSample = now - this.lastSample < 1000
    if (!this.hasLiveSample) this.lastSample = now
    return !this.hasLiveSample
  }

  private tick(): void {
    const now = this.now()
    const last = this.points.at(-1)
    if (last && now - last.at >= WINDOW_MS) this.pause('idle')
    else if (Math.floor((now - this.started) / 1000) > Math.floor((this.lastPublish - this.started) / 1000)) {
      // 没有新分片时也要推进实时窗口，但不把等待计入生成均速或峰值。
      if (last) {
        this.recent = this.recentRate(last, now)
        this.updateSamples(now)
      }
      this.publish(now)
    }
  }

  private recentRate(last: Point, now = last.at): number {
    const start = Math.max(this.points[0].at, now - WINDOW_MS)
    if (start >= last.at || last.at - this.points[0].at < MIN_SAMPLE_MS) return 0
    // 定时刷新可能跨过多个旧采样点；不修改原始采样，避免影响下一次增量。
    let index = 0
    while (this.points[index + 1]?.at <= start) index++
    const first = this.points[index]
    let baseline = first.tokens
    if (start > first.at) {
      // 窗口左边界落在两个包之间，按重叠时长折算该段的增量。
      const next = this.points[index + 1]
      baseline += (next.tokens - first.tokens) * (start - first.at) / (next.at - first.at)
    }
    return (last.tokens - baseline) * 1000 / (now - start)
  }

  private publish(now: number): void {
    this.lastPublish = now
    this.emit(this.snapshot(now))
  }

  private snapshot(now: number): OutputSpeed {
    const totals = this.totals
    return {
      phase: this.phase, elapsedMs: Math.round(now - this.started), firstResponseMs: totals.firstResponseMs,
      outputTokens: Math.ceil(totals.output), estimated: totals.estimated,
      recentTokensPerSecond: this.recent, peakTokensPerSecond: totals.peak,
      averageTokensPerSecond: totals.measuredMs >= MIN_SAMPLE_MS ? totals.measuredTokens * 1000 / totals.measuredMs : 0,
      samples: [...totals.samples]
    }
  }
}
