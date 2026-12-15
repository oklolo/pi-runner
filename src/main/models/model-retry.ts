import { setTimeout as sleep } from 'node:timers/promises'
import type { Api, AssistantMessage, AssistantMessageEventStream, Model } from '@earendil-works/pi-ai'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import { modelRequestError, modelResponseError } from './model-request-error'
import { requestPiStream } from './pi-stream'

const delays = [5000, 15000, 30000]

export interface ModelRetry {
  signal: AbortSignal
  timeoutMs: number
  status: (text: string, reset: boolean) => void
}

interface Attempt {
  signal: AbortSignal
  fetchSignal: (sdkSignal?: AbortSignal | null) => AbortSignal
  progress: (event?: unknown) => void
  response: (response: Response, secret?: string) => Promise<void>
  retryAfter: (value: string | null, status?: number) => void
  onSuccess?: () => void
}

// Agent 异步消费流事件。失败前已排队的增量可能在界面清空之后才送达。
const owners = new WeakMap<object, AbortSignal>()
export function discardedModelUpdate(event: object): boolean {
  return owners.get(event)?.aborted === true
}

function retryTime(value: string | null): number | undefined {
  const text = value?.trim()
  if (!text) return
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const time = Date.now() + Math.ceil(Number(text) * 1000)
    return Number.isSafeInteger(time) ? time : undefined
  }
  // 网关可能反复返回同一个日期。过期日期回退到本次默认间隔，避免瞬间用完剩余次数。
  const time = /\d{2}:\d{2}:\d{2}/.test(text) ? Date.parse(text) : NaN
  return time > Date.now() ? time : undefined
}

// 部分 SDK 只把 message 写进最终错误，丢弃了 SSE 中能区分临时故障和账户问题的 code。
function streamErrorCode(event: unknown): string | undefined {
  if (!event || typeof event !== 'object') return
  const data = event as { type?: string; code?: unknown; error?: unknown; response?: { error?: unknown } }
  const error = data.type === 'response.failed' ? data.response?.error : data.error
  if (!error && data.type !== 'error') return
  const info = error as { code?: unknown; type?: unknown } | undefined
  return [info?.code, info?.type, data.code].filter(code => typeof code === 'string' && /^[\w.-]{1,100}$/.test(code)).join(' ') || undefined
}

/** 先排除永久错误，尤其是同样使用 429 的账户额度错误。 */
function retryReason(detail: string, status?: number, until?: number): string | undefined {
  const code = status ?? Number(detail.match(/\bHTTP (\d{3})\b/i)?.[1])
  if (/额度(?:已?用尽|已耗尽)|余额不足|计费|insufficient[_ ](?:quota|balance|credits)|credit balance|out of budget|usage[_ ]?limit|billing_hard_limit|；1308\b/i.test(detail)) return
  if (/上下文超出|认证失败|访问被拒绝|请求参数错误|模型不存在|invalid[_ ]api[_ ]key|authentication_error|permission_denied|invalid_request_error|context_(?:length|window)_exceeded|model_not_found|content_filter/i.test(detail)) return
  // Google 每分钟配额和账户余额耗尽会使用相同的 quota/billing 文案。
  const temporaryLimit = code === 429 && until !== undefined && /per[ _-]?(?:minute|second)|rate_limit_exceeded/i.test(detail)
  if (!temporaryLimit && /额度不足|billing|quota[_ ](?:exceeded|exhausted)/i.test(detail)) return
  if (code === 429) return '请求频率受限'
  if (code === 408 || code === 504) return '模型请求超时'
  if ([500, 502, 503, 529].includes(code)) return '模型服务暂时不可用'
  if (code >= 400) return
  if (/rate[ _-]?limit(?:ed|[ _-](?:error|exceeded|reached))|too many requests/i.test(detail)) return '请求频率受限'
  if (/overloaded|high demand|temporarily unavailable|service unavailable|\bserver_(?:error|busy)\b|servers? (?:are |is )?(?:currently )?busy|服务繁忙|服务器过载/i.test(detail)) return '模型服务繁忙'
  if (/请求超时|timed?[\s_]*out|timeout/i.test(detail)) return '模型请求超时'
  if (/响应流提前结束|响应意外中断|stream (?:ended|closed) (?:before|without|unexpectedly)|premature close|unexpected eof|\bterminated\b|ERR_(?:INCOMPLETE_CHUNKED_ENCODING|CONTENT_LENGTH_MISMATCH|HTTP2_PROTOCOL_ERROR|EMPTY_RESPONSE)/i.test(detail)) return '响应流意外中断'
  if (/连接失败|econnreset|econnrefused|enotfound|eai_again|enetunreach|ehostunreach|epipe|fetch failed|failed to fetch|network[_ ]error|connection (?:lost|closed|reset)|socket hang up|net::ERR_(?:CONNECTION|NETWORK|INTERNET|NAME_NOT_RESOLVED)/i.test(detail)) return '网络连接异常'
}

async function countdown(retry: ModelRetry, signal: AbortSignal, until: number, reason: string, attempt: number): Promise<void> {
  const count = `（${attempt}/${delays.length}）`
  let reset = true
  // 用绝对时间分段等待，避免长 Retry-After 溢出定时器或系统休眠后继续累加等待。
  for (;;) {
    signal.throwIfAborted()
    const remaining = until - Date.now()
    if (remaining <= 0) break
    retry.status(`${reason}，${Math.ceil(remaining / 1000)} 秒后自动重试${count}`, reset)
    reset = false
    await sleep(Math.min(remaining, 1000), undefined, { signal })
  }
  retry.status(`正在重新连接模型服务${count}…`, reset)
}

/** 一次 streamSimple 对应一个独立预算。只向 Agent 提交一次 start 和一个最终结果，
 * 中间失败不写入历史；工具仅在 Agent 收到完整成功结果后执行。 */
export function modelStream(model: Model<Api>, apiKey: string, signal: AbortSignal | undefined, onActive: (active: boolean) => void,
  retry: ModelRetry | undefined, start: (attempt: Attempt) => AssistantMessageEventStream): AssistantMessageEventStream {
  const parent = AbortSignal.any([...(signal ? [signal] : []), ...(retry ? [retry.signal] : [])])
  const failure = (errorMessage: string): AssistantMessage => ({
    role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [], timestamp: Date.now(),
    stopReason: parent.aborted ? 'aborted' : 'error', errorMessage,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
  })
  const output = createAssistantMessageEventStream()
  let started = false
  const run = async (): Promise<void> => {
    for (let index = 0; ; index++) {
      parent.throwIfAborted()
      const controller = new AbortController()
      const attemptSignal = AbortSignal.any([parent, controller.signal])
      let responseError: string | undefined, errorCode: string | undefined, status: number | undefined, until: number | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      let upstream: AssistantMessageEventStream | undefined, failed: AssistantMessage | undefined
      let settled = false
      // 从原始流唤醒消费者，让脱敏层也正常结束，不再消费失效请求的迟到事件。
      const interrupt = (): void => {
        const error = failure(parent.aborted ? '模型请求已取消' : '模型请求超时')
        upstream?.push({ type: 'error', reason: parent.aborted ? 'aborted' : 'error', error })
        controller.abort()
      }
      const active = (value: boolean): void => {
        if (settled || (value && attemptSignal.aborted)) return
        if (!retry) { onActive(value); return }
        clearTimeout(timer)
        if (value) timer = setTimeout(interrupt, retry.timeoutMs)
      }
      const retryAfter = (value: string | null, httpStatus?: number): void => {
        status = httpStatus ?? status
        until = retryTime(value)
      }
      const attempt: Attempt = {
        signal: attemptSignal,
        // SDK 可能在收到响应头后解绑自己的超时信号；流式读取仍须可取消。
        fetchSignal: sdk => sdk && sdk !== attemptSignal ? AbortSignal.any([attemptSignal, sdk]) : attemptSignal,
        retryAfter,
        progress: event => {
          active(true)
          errorCode ??= streamErrorCode(event)
        },
        response: async (res, secret = apiKey) => {
          attemptSignal.throwIfAborted()
          active(true)
          if (res.ok) return
          retryAfter(res.headers.get('retry-after'), res.status)
          const milliseconds = res.headers.get('retry-after-ms')?.trim()
          if (until === undefined && milliseconds && /^\d+$/.test(milliseconds)) retryAfter(String(Number(milliseconds) / 1000))
          responseError = await modelResponseError(res, secret, until === undefined ? retryAfter : undefined)
          attemptSignal.throwIfAborted()
        }
      }
      parent.addEventListener('abort', interrupt, { once: true })
      try {
        const source = requestPiStream(() => upstream = start(attempt), apiKey, () => controller.abort(), active, () => responseError)
        if (parent.aborted) interrupt()
        for await (const event of source) {
          parent.throwIfAborted()
          if (event.type === 'error') { failed = event.error; break }
          if (event.type === 'done') {
            attempt.onSuccess?.()
            output.push(event)
            return
          }
          if (event.type === 'start') {
            if (started) continue
            started = true
          } else if (retry) owners.set(event, attemptSignal)
          output.push(event)
        }
      } catch (error) {
        failed = failure(modelRequestError(error, apiKey))
      } finally {
        settled = true
        parent.removeEventListener('abort', interrupt)
        clearTimeout(timer)
        if (failed) controller.abort()
      }
      parent.throwIfAborted()
      failed ??= failure('响应流提前结束')
      const reason = failed.stopReason === 'error' && retryReason(`${errorCode ?? ''} ${failed.errorMessage ?? ''}`, status, until)
      if (!retry || !reason || index >= delays.length) {
        // 失败流中可能已有解析到一半的工具参数，不能将其记录为待执行工具或完整答复。
        failed.content = reason ? [] : failed.content.filter(block => block.type !== 'toolCall')
        if (index) failed.errorMessage = `已自动重试 ${index} 次，${failed.errorMessage ?? '模型请求失败'}`
        output.push({ type: 'error', reason: failed.stopReason === 'aborted' ? 'aborted' : 'error', error: failed })
        return
      }
      await countdown(retry, parent, until ?? Date.now() + delays[index], reason, index + 1)
    }
  }
  void run().catch(error => {
    output.push({ type: 'error', reason: parent.aborted ? 'aborted' : 'error', error: failure(parent.aborted ? '模型请求已取消' : modelRequestError(error, apiKey)) })
  }).finally(() => output.end())
  return output
}
