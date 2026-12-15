import type { ModelProfile } from '../../shared/models'

/** 两条调用链使用相同合并顺序；null 可用于省略服务不支持的可选字段。 */
export function applyCompatibleParameters(body: Record<string, unknown>, profile: ModelProfile): void {
  if (profile.provider !== 'custom' || !profile.compatibleParameters) return
  for (const [key, value] of Object.entries(profile.compatibleParameters)) {
    if (['max_tokens', 'max_completion_tokens', 'max_output_tokens'].includes(key)) {
      // 只允许缩小当前接口的输出预算；旧配置的 null 不能删除预算或引入其它接口字段。
      const budget = body[key]
      if (typeof budget === 'number' && typeof value === 'number') body[key] = Math.min(value, profile.maxTokens, budget)
    } else if (value === null) delete body[key]
    else body[key] = value
  }
}
