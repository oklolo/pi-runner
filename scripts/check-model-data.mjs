import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parseSync } from 'vite'

// 只读检查，不执行模型模块，不下载资料，也不自动签署核对记录。
const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const files = ['model-pricing', 'model-specs', 'compatible-thinking', 'google', 'deepseek', 'deepseek-pricing-period', 'siliconflow-cn-data', 'siliconflow-global-data', 'output-tokens']
const data = new Map(files.map(name => [name, read(`src/shared/${name}.ts`)]))
const review = JSON.parse(read('docs/model-data-review.json'))
const topics = ['价格与缓存', '上下文与输出', '默认参数', '推理档位', '模型能力', '新增与下线型号']
const errors = []
const nonempty = value => typeof value === 'string' && value.trim().length > 0
function validSource(value) {
  if (!nonempty(value) || !value.startsWith('https://') || /\s/.test(value)) return false
  try {
    const url = new URL(value)
    return Boolean(url.hostname && !url.username && !url.password)
  } catch { return false }
}
function parse(name) {
  const { program, errors } = parseSync(`${name}.ts`, data.get(name))
  if (errors.length) throw new Error(errors[0].message)
  return program.body
}
const prices = parse('model-pricing')
function priceIds(name, minCount, maxCount = minCount) {
  const entry = prices.flatMap(s => s.declarations ?? []).find(d => d.id.name === name)?.init
  if (entry?.type !== 'ObjectExpression' || !entry.properties.length) throw new Error(`请更新价格表检查规则：${name}`)
  const ids = new Set()
  for (const property of entry.properties) {
    const id = property.key?.value ?? property.key?.name
    if (property.computed || !nonempty(id) || id !== id.trim().toLowerCase() || ids.has(id)) errors.push(`${name} 无效或重复型号：${id}`)
    ids.add(id)
    const values = property.value?.elements?.map(item => item?.value) ?? []
    if (name === 'openaiPrices' && values.length === 3 && !validSource(values.pop())) errors.push(`${id} 价格来源无效`)
    if (values.length < minCount || values.length > maxCount || values.some(value => !Number.isFinite(value) || value < 0)) errors.push(`${name} ${id} 价格字段无效`)
  }
  return [...ids]
}
const openai = priceIds('openaiPrices', 2)
const google = priceIds('googlePrices', 3)
priceIds('ollamaPrices', 3)
priceIds('zaiPrices', 3)
for (const id of priceIds('openaiCachePrices', 1, 2)) if (!openai.includes(id)) errors.push(`${id} 缺少基础价格`)
for (const id of priceIds('googleRaisedPrices', 3)) if (!google.includes(id)) errors.push(`${id} 缺少调价前价格`)
const specs = new Set()
for (const stmt of parse('model-specs')) {
  if (stmt.expression?.callee?.name !== 'register') continue
  const [, ids, context, output] = stmt.expression.arguments
  if (ids?.type !== 'ArrayExpression' || !ids.elements.length || !context) throw new Error('无法检查规格列表')
  const window = context.value
  if (!Number.isSafeInteger(window) || window < 1 || window > 2097152 || (output && (!Number.isSafeInteger(output.value) || output.value < 1 || output.value > window))) errors.push(`规格超出范围：${ids.elements[0]?.value}`)
  for (const entry of ids.elements) {
    const id = entry?.value
    if (!nonempty(id) || id !== id.trim().toLowerCase() || specs.has(id)) errors.push(`无效或重复型号：${id}`)
    specs.add(id)
  }
}
const missing = [...openai, ...google].filter(id => !specs.has(id))
for (const id of missing) if (!nonempty(review.unknownSpecs?.[id])) errors.push(`${id} 已定价但未补规格，请核对官方资料或记录缺失原因`)
for (const id of Object.keys(review.unknownSpecs ?? {})) if (!missing.includes(id)) errors.push(`请删除过期的规格例外：${id}`)
const hash = createHash('sha256').update(JSON.stringify([...data])).digest('hex')
console.log(`模型数据指纹：${hash}\nOpenAI / Google 基础价格 ${openai.length + google.length} 项，静态规格 ${specs.size} 项（不含共用 DeepSeek 表），待补规格：${missing.join('、') || '无'}`)
if (review.fingerprint !== hash) errors.push('模型数据发生变化，请按 skills/update-model-catalog/SKILL.md 联合核对后更新 docs/model-data-review.json')
if (!/^\d{4}-\d\d-\d\d$/.test(review.date) || !Number.isFinite(Date.parse(review.date)) || new Date(review.date).toISOString().slice(0, 10) !== review.date) errors.push('核对日期无效')
for (const topic of topics) {
  const item = review.items?.[topic]
  const sources = Array.isArray(item?.sources) ? item.sources : []
  if (!nonempty(item?.result) || !sources.length || !sources.every(validSource)) errors.push(`${topic} 缺少核对结论或有效来源`)
  if (process.argv.includes('--report') || hash !== review.fingerprint) console.log(`${topic}：${item?.result ?? '未记录'}\n  ${sources.join(' ')}`)
}
if (errors.length) {
  console.error(errors.join('\n'))
  process.exitCode = 1
}
