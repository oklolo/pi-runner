import type { ModelProfile } from '../../shared/models'

/** 两条调用链使用相同合并顺序；null 可用于省略服务不支持的可选字段。 */
export function applyCompatibleParameters(body: Record<string, unknown>, profile: ModelProfile): void {
  if (profile.provider !== 'custom') return
  for (const [key, value] of Object.entries(profile.compatibleParameters ?? {})) {
    if (['max_tokens', 'max_completion_tokens', 'max_output_tokens'].includes(key)) {
      // 只允许缩小当前接口的输出预算；旧配置的 null 不能删除预算或引入其它接口字段。
      const budget = body[key]
      if (typeof budget === 'number' && typeof value === 'number') body[key] = Math.min(value, profile.maxTokens, budget)
    } else if (value === null) delete body[key]
    else body[key] = value
  }
  // 自动沿用原请求；显式选择优先于扩展参数和 SDK 映射（尤其是 xhigh / max）。
  if (profile.protocol !== 'openai-compatible' || profile.thinkingLevel == null) return
  const effort = profile.thinkingLevel === 'off' ? 'none' : profile.thinkingLevel
  const reasoning = body.reasoning && typeof body.reasoning === 'object' && !Array.isArray(body.reasoning) ? body.reasoning : undefined
  if (profile.compatibleApi === 'responses') {
    delete body.reasoning_effort
    body.reasoning = { ...reasoning, effort }
  } else {
    // 切换接口后，旧的 Responses 扩展参数不能再指定第二个档位。
    if (reasoning && 'effort' in reasoning) {
      const { effort: _old, ...rest } = reasoning
      if (Object.keys(rest).length) body.reasoning = rest
      else delete body.reasoning
    }
    body.reasoning_effort = effort
  }
}
