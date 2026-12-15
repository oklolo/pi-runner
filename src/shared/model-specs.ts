import { DEEPSEEK_CONTEXT_TOKENS, DEEPSEEK_MAX_OUTPUT_TOKENS, deepseekSpec } from './deepseek'

/** 兼容接口规格快照，2026-12-15 核对。与 model-pricing.ts 一起维护，来源见 docs/model-data-sources.md。 */
interface TokenSpec {
  readonly maxContextTokens: number
  readonly maxOutputTokens?: number
}

// 只展开明确的厂商前缀，不去掉未知前缀、日期或路由后缀，也不改写请求 ID。
const specs = new Map<string, TokenSpec>()
function register(vendors: string[], ids: string[], maxContextTokens: number, maxOutputTokens?: number): void {
  const spec = { maxContextTokens, maxOutputTokens }
  for (const id of ids) {
    specs.set(id, spec)
    for (const vendor of vendors) specs.set(`${vendor}/${id}`, spec)
  }
}

// https://developers.openai.com/api/docs/models/{id}
register(['openai'], [
  'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna',
  'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4',
], 1_050_000, 128_000)
register(['openai'], [
  'gpt-5.6-cyber', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.3-codex', 'gpt-5.2', 'gpt-5.1', 'gpt-5', 'gpt-5-mini', 'gpt-5-nano',
], 400_000, 128_000)
register(['openai'], ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano'], 1_047_576, 32_768)
register(['openai'], ['gpt-4o', 'gpt-4o-mini'], 128_000, 16_384)
register(['openai'], ['o3', 'o4-mini'], 200_000, 100_000)

// https://platform.claude.com/docs/en/about-claude/models/overview 同步 Messages API，不含批处理测试额度。
register(['anthropic'], [
  'claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5', 'claude-mythos-5-2', 'claude-mythos-5-1', 'claude-mythos-5',
  'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5', 'claude-sonnet-5',
  'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6',
], 1_000_000, 128_000)
register(['anthropic'], [
  'claude-opus-4-5', 'claude-opus-4-5-20251101', 'claude-haiku-4-5', 'claude-haiku-4-5-20251001',
  'claude-sonnet-4-5', 'claude-sonnet-4-5-20250929', 'claude-sonnet-4-0', 'claude-sonnet-4-20250514',
], 200_000, 64_000)
register(['anthropic'], ['claude-opus-4-1', 'claude-opus-4-1-20250805', 'claude-opus-4-0', 'claude-opus-4-20250514'], 200_000, 32_000)

// https://ai.google.dev/gemini-api/docs/models/{id} 2.5/3 以输入限制作保守窗口，4 使用统一窗口及同步输出。
register(['google'], [
  'gemini-4-carbon', 'gemini-4-neon', 'gemini-4-argon', 'gemini-4-hydrogen',
  'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.1-pro-preview', 'gemini-3-flash-preview',
  'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite',
], 1_048_576, 65_536)

// https://help.aliyun.com/zh/model-studio/ 各型号参数页。思考与非思考上限不同时取共同可用值。
const qwen = ['qwen', 'alibaba']
register(qwen, ['qwen4-max', 'qwen3.8-flash', 'qwen3.7-plus'], 1_000_000, 131_072)
register(qwen, ['qwen3.6-plus', 'qwen3.5-plus', 'qwen3-coder-flash'], 1_000_000, 65_536)
register(qwen, ['qwen-plus', 'qwen-plus-2025-12-01', 'qwen-flash', 'qwen-flash-2025-07-28'], 1_000_000, 32_768)
register(qwen, ['qwen-max', 'qwen-max-2025-01-25'], 32_768, 8_192)

// https://docs.z.ai/guides/llm/{id} 按 API 公布的 1M / 200K / 128K 保守换算，不用权重的位置编码长度替代 API 限制。
const zai = ['z-ai', 'zai-org', 'zhipuai']
// https://docs.z.ai/guides/llm/glm-5.3-flash（2026-12-15）
register(zai, ['glm-5.3-flash'], 1_000_000, 128_000)
register(zai, ['glm-5.4', 'glm-5.3', 'glm-5.2'], 1_000_000, 128_000)
register(zai, ['glm-5.1', 'glm-5', 'glm-4.7'], 200_000, 128_000)

// https://platform.moonshot.ai/docs/pricing/chat 未声明独立的最大输出。
const moonshot = ['moonshotai', 'moonshot']
register(moonshot, ['kimi-k3.1-pro', 'kimi-k3'], 1_048_576)
register(moonshot, ['kimi-k2.7-code', 'kimi-k2.6', 'kimi-k2.5', 'kimi-k2-thinking', 'kimi-k2-instruct-0905'], 262_144)

// 官方开放权重 config.json 的 max_position_embeddings，仅兜底原始型号上下文，不推出最大输出。
register(qwen, [
  'qwen3.6-27b', 'qwen3.6-35b-a3b', 'qwen3.5-397b-a17b', 'qwen3-next-80b-a3b-instruct',
  'qwen3-coder-480b-a35b-instruct', 'qwen3-coder-30b-a3b-instruct', 'qwen3-235b-a22b-instruct-2507', 'qwen3-235b-a22b-thinking-2507',
], 262_144)
register(zai, ['glm-4.6'], 202_752)
register(zai, ['glm-4.5'], 131_072)
register(['minimax', 'minimaxai'], ['minimax-m3'], 1_048_576)
register(['minimax', 'minimaxai'], ['minimax-m2.5'], 196_608)

// https://huggingface.co/deepseek-ai/DeepSeek-R1 模型卡中的 128K，不使用位置编码理论值。
register(['deepseek', 'deepseek-ai'], ['deepseek-r1', 'deepseek-r1-zero'], 128_000)

// DeepSeek 官方 API 复用定价表的型号与别名，避免两处更新不同步。
const deepseek = { maxContextTokens: DEEPSEEK_CONTEXT_TOKENS, maxOutputTokens: DEEPSEEK_MAX_OUTPUT_TOKENS }
export function compatibleTokenDefaults(id: string): TokenSpec | undefined {
  const name = id.toLowerCase()
  if (deepseekSpec(name.replace(/^deepseek(?:-ai)?\//, ''))) return deepseek
  return specs.get(name)
}

/** 未确认的大输出额度仍沿用应用原有限制，已核对的大窗口型号可用完整输出上限。 */
export function compatibleOutputCeiling(id: string): number {
  return Math.max(131_072, compatibleTokenDefaults(id)?.maxOutputTokens ?? 0)
}
