import { contentText, uuidv7, type Usage } from '@earendil-works/pi-ai'
import { convertToLlm, createSyntheticSourceInfo, getLatestCompactionEntry, serializeConversation, type CompactionResult, type Extension, type SessionBeforeCompactEvent, type SessionBeforeCompactResult } from '@earendil-works/pi-coding-agent'
import { estimateTextTokens } from '../../shared/context'
import type { ChatMessage } from '../../shared/models'
import { pick, type PromptLang } from '../../shared/prompt-lang'
import type { createPiProvider } from './pi-provider'
import { compactionInstruction } from './summary-prompt'
import { summaryHistory } from './session-transcript'
import { ModelError } from './model-validation'

type Provider = Awaited<ReturnType<typeof createPiProvider>>
type FileLists = { readFiles: string[]; modifiedFiles: string[]; indexLength?: number }
export type CompactionFailure = { error: ModelError; status: 'error' | 'truncated' | 'aborted'; usage?: Usage }

function fileLists(preparation: SessionBeforeCompactEvent['preparation'], previous?: Partial<FileLists>): FileLists {
  const reads = new Set<string>(), changes = new Set<string>()
  // SDK 的 fileOps 按调用意图统计，拒绝、失败、尚未执行也会入列。只记录有结果的操作。
  const calls = new Map<string, { name: string; path: string; destination?: string }>()
  for (const message of [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]) {
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type !== 'toolCall' || typeof block.arguments.path !== 'string') continue
        const { path, destination } = block.arguments
        calls.set(block.id, { name: block.name, path, destination: typeof destination === 'string' ? destination : undefined })
      }
    }
    if (message.role !== 'toolResult') continue
    const name = message.toolName
    if (['read_many', 'write_many', 'edit_many', 'download_many'].includes(name)) {
      const results = (message.details as { results?: unknown } | undefined)?.results
      if (!Array.isArray(results)) continue
      for (const item of results) {
        if (typeof item?.path !== 'string') continue
        if (name === 'read_many') {
          if (item.status === 'success' || item.status === 'output_limited') reads.add(item.path)
        } else if (item.status === 'success') changes.add(item.path)
      }
      continue
    }
    const call = calls.get(message.toolCallId)
    if (message.isError || !call || call.name !== name) continue
    if (name === 'read' || name === 'copy') reads.add(call.path)
    if (['write', 'edit', 'download', 'delete', 'mkdir', 'rmdir', 'move'].includes(name)) changes.add(call.path)
    if ((name === 'copy' || name === 'move') && call.destination) changes.add(call.destination)
  }
  // 先保留本批路径，再合并更早的记录，避免按字母排序后新改动一直排不进索引。
  if (Array.isArray(previous?.readFiles)) for (const path of previous.readFiles) if (typeof path === 'string') reads.add(path)
  if (Array.isArray(previous?.modifiedFiles)) for (const path of previous.modifiedFiles) if (typeof path === 'string') changes.add(path)
  return { readFiles: [...reads].filter(path => !changes.has(path)), modifiedFiles: [...changes] }
}

// 完整清单保存在 details，注入模型的索引限制长度，避免多次压缩后被路径占满窗口。
function fileIndex({ readFiles, modifiedFiles }: FileLists, budget: number): string {
  let index = ''
  for (const [tag, paths] of [['modified-files', modifiedFiles], ['read-files', readFiles]] as const) {
    if (!paths.length) continue
    // 修改记录优先；只读路径多为检索过程，不让它们挤占交接正文。
    if (tag === 'read-files') budget = Math.min(budget, 128)
    const open = `\n\n<${tag}>\n`, close = `</${tag}>`
    const available = budget - estimateTextTokens(open + close)
    if (available <= 0) continue
    const lines: string[] = []
    let used = 0
    for (const path of paths) {
      if (used >= available) break
      const line = /[\r\n<>]/.test(path) ? JSON.stringify(path).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e') : path
      const size = estimateTextTokens(line + '\n')
      if (used + size > available) continue
      lines.push(line)
      used += size
    }
    if (!lines.length) continue
    const omitted = `… (+${paths.length - lines.length})`
    if (lines.length < paths.length && used + estimateTextTokens(omitted + '\n') <= available) lines.push(omitted)
    const section = `${open}${lines.join('\n')}\n${close}`
    index += section
    budget -= estimateTextTokens(section)
  }
  return index
}

// 只保留附件名和已序列化的文本，不能让供应商把整段历史识别为一条待还原的附件消息。
function attachmentLabels(entries: SessionBeforeCompactEvent['branchEntries']): Map<string, string> {
  const labels = new Map<string, string>()
  for (const entry of entries) {
    if (entry.type !== 'custom' || entry.customType !== 'pi-runner-files') continue
    const { id, message } = entry.data as { id: string; message: ChatMessage }
    labels.set(id, message.images?.length ? JSON.stringify(message.images.map(file => file.name)) : '')
  }
  return labels
}

function serializeHistory(messages: SessionBeforeCompactEvent['preparation']['messagesToSummarize']): string {
  return serializeConversation(convertToLlm(summaryHistory(messages)).map(message => {
    if (message.role === 'assistant' && ['length', 'error', 'aborted'].includes(message.stopReason)) {
      return { ...message, content: [...message.content, { type: 'text' as const, text: `[response: ${message.stopReason}]` }] }
    }
    if (message.role !== 'toolResult') return message
    const output = contentText(message.content)
    // 澄清回答和审阅反馈是用户输入，不能按普通工具日志截掉中间的约束。
    if (!message.isError && (message.toolName === 'ask_user_question' || message.toolName === 'submit_plan')) {
      return { role: 'user' as const, content: `[${message.toolName} response]\n${output}`, timestamp: message.timestamp }
    }
    // SDK 只截取前 2000 字符。保留末尾测试结论、退出码和报错，并明确调用状态。
    const label = `[${message.toolName.slice(0, 100)}${message.isError ? ': error' : ''}]\n`
    if (!output && !message.isError) return message
    const text = label.length + output.length <= 2000 ? output
      : output.slice(0, 850).replace(/[\uD800-\uDBFF]$/, '') + '\n[… truncated …]\n' + output.slice(-1000).replace(/^[\uDC00-\uDFFF]/, '')
    return { ...message, content: [{ type: 'text' as const, text: label + text }] }
  }))
}

function addUsage(total: Usage | undefined, next: Usage): Usage {
  if (!total) return { ...next, cost: { ...next.cost } }
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const) total[key] += next[key]
  for (const key of ['reasoning', 'cacheWrite1h'] as const) {
    if (next[key] !== undefined) total[key] = (total[key] ?? 0) + next[key]
  }
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const) total.cost[key] += next.cost[key]
  total.cost.totalFromProvider = total.cost.totalFromProvider === true && next.cost.totalFromProvider === true
  return total
}

// 优先沿消息边界分批；单条超长输入也要完整处理，不丢弃尾部或拆开代理对。
function chunkEnd(text: string, start: number, budget: number): number {
  let end = start, boundary = start
  while (end < text.length) {
    const code = text.codePointAt(end)!
    budget -= code > 0x7f ? 1 : .25
    if (budget < 0) break
    end += code > 0xffff ? 2 : 1
    if (code === 10 && text[end] === '\n' && text[end + 1] === '[') boundary = end
  }
  return end < text.length && boundary > start ? boundary : end
}

/** 所有压缩入口只消费 SDK 已选中的历史，近期原始消息仍由 SDK 保留。 */
export function compactionExtension(provider: Provider, lang: PromptLang, requestSignal: AbortSignal, onFailure: (failure: CompactionFailure) => void): Extension {
  const path = '<inline:pi-runner-compaction>'
  let failed = false
  const handle = async (raw: unknown): Promise<SessionBeforeCompactResult> => {
    if (failed) return { cancel: true }
    const event = raw as SessionBeforeCompactEvent
    let usage: Usage | undefined
    let status: CompactionFailure['status'] = 'error'
    try {
      const signal = AbortSignal.any([requestSignal, event.signal])
      signal.throwIfAborted()
      const { firstKeptEntryId, tokensBefore, previousSummary, messagesToSummarize, isSplitTurn, turnPrefixMessages } = event.preparation
      const { model, runtime, thinkingLevel } = provider
      const system = compactionInstruction(lang)
      const labels = attachmentLabels(event.branchEntries)
      const clean = (value: string) => value.replace(/\[pi-runner-files:([\w-]+)\]/g, (marker, id: string) => labels.get(id) ?? marker)
      const history = clean(serializeHistory(messagesToSummarize))
      const prefix = isSplitTurn ? clean(serializeHistory(turnPrefixMessages)) : ''
      const prefixLabel = pick(lang, '[当前未结束轮次的前半段，后续消息另行保留]', '[Earlier part of the ongoing turn; later messages are retained separately]')
      let text = [history, prefix && `${prefixLabel}\n${prefix}`].filter(Boolean).join('\n\n')
      if (!firstKeptEntryId || !text.trim()) throw new ModelError('没有可安全压缩的历史内容，原对话记录已保留')
      const last = getLatestCompactionEntry(event.branchEntries)
      const prior = last && last.summary === previousSummary ? last.details as Partial<FileLists> | undefined : undefined
      const details = fileLists(event.preparation, prior)
      const reserve = Math.min(model.maxTokens, Math.floor(model.contextWindow / 4))
      // 索引是本地生成的附录，不重复送给模型改写。旧版没有长度元数据时保留原文。
      const suffix = prior?.indexLength ?? 0
      const body = previousSummary && last?.fromHook && Number.isSafeInteger(suffix) && suffix > 0 && suffix < previousSummary.length
        ? previousSummary.slice(0, -suffix) : previousSummary
      const inputBudget = model.contextWindow - reserve - estimateTextTokens(system) - 128
      const minimum = Math.min(256, Math.ceil(model.contextWindow / 8))
      const previousBlock = (summary: string) => summary ? `<previous-summary>\n${summary}\n</previous-summary>\n\n` : ''
      let previous = previousBlock(clean(body ?? ''))
      // 换用小窗口模型时，旧摘要本身也可能放不下。按时间顺序参与分批，不丢弃旧摘要。
      if (previous && inputBudget - estimateTextTokens(previous) < minimum) {
        text = previous + text
        previous = ''
      }
      let summary = '', start = 0
      while (start < text.length) {
        signal.throwIfAborted()
        const budget = inputBudget - estimateTextTokens(previous)
        if (budget < minimum) throw new ModelError('可用上下文不足以生成摘要，请切换更大上下文的模型。原对话记录已保留')
        const end = chunkEnd(text, start, budget)
        const input = `${previous}<conversation>\n${text.slice(start, end)}\n</conversation>`
        const reply = await runtime.completeSimple(model, { messages: [
          { role: 'system', content: system, timestamp: 0 },
          { role: 'user', content: [{ type: 'text', text: input }], timestamp: Date.now() }
        ] }, { signal, sessionId: uuidv7(), cacheRetention: 'none', reasoning: thinkingLevel === 'off' ? undefined : thinkingLevel,
          maxTokens: Math.min(model.maxTokens, model.contextWindow - estimateTextTokens(system + input) - 64) })
        usage = addUsage(usage, reply.usage)
        signal.throwIfAborted()
        if (reply.stopReason === 'length') {
          status = 'truncated'
          throw new ModelError('上下文摘要被截断，请降低推理强度或调整输出额度后重试。原对话记录已保留')
        }
        if (reply.errorMessage || reply.stopReason !== 'stop' || reply.content.some(block => block.type !== 'text' && block.type !== 'thinking')) {
          throw new ModelError('上下文摘要未正常生成，请检查模型服务后重试。原对话记录已保留')
        }
        summary = clean(contentText(reply.content)).trim()
        if (!summary) throw new ModelError('上下文摘要为空，原对话记录已保留')
        previous = previousBlock(summary)
        start = end
      }
      const index = fileIndex(details, Math.min(512, Math.floor(model.contextWindow / 16)))
      if (index) details.indexLength = index.length
      const compaction: CompactionResult<FileLists> = { firstKeptEntryId, tokensBefore, summary: summary + index, details, usage }
      return { compaction }
    } catch (error) {
      // 扩展抛错会被 SDK 吞掉并回退至内置提示词，必须明确取消且不能写入半成品。
      failed = true
      if (requestSignal.aborted || event.signal.aborted) {
        // 取消不会写入半份摘要，但前面已经完成的分批请求仍有用量。
        onFailure({ error: new ModelError('上下文压缩已取消，原对话记录已保留'), status: 'aborted', usage })
      } else {
        onFailure({ error: error instanceof ModelError ? error : new ModelError('上下文压缩失败，原对话记录已保留，请检查模型服务后重试'), status, usage })
      }
      return { cancel: true }
    }
  }
  return {
    path, resolvedPath: path, sourceInfo: createSyntheticSourceInfo(path, { source: 'inline' }),
    handlers: new Map([['session_before_compact', [handle]]]),
    commands: new Map(), flags: new Map(), shortcuts: new Map(), tools: new Map(), messageRenderers: new Map()
  }
}
