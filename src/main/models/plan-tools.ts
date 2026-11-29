import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { PlanDelivery, PlanInteraction, PlanQuestion, PlanResponse } from '../../shared/models'
import { isCustomPlanOption } from '../../shared/models'
import { ModelError } from './model-validation'
import { pick, type PromptLang } from '../../shared/prompt-lang'

const PLAN_INSTRUCTION: Record<PromptLang, string> = {
  zh: [
    '当前为计划模式：仅可只读查看资料、使用技能和计划工具；即使完全访问，也不可运行命令（含只读命令）、下载或修改文件。',
    '只有未决问题会影响方案、范围或验收时，才用 ask_user_question 并等待回答；否则直接用 submit_plan 提交目标、步骤和验证方法。不要用正文代替工具。',
    '有修改意见就调整后重新提交。仅在 submit_plan 返回批准后执行；技能和纯文字任务也不例外。'
  ].join('\n'),
  en: [
    'Currently in plan mode: use only read-only file tools, skills, and plan tools. Do not run commands (even read-only ones), download, or modify files, even with full access.',
    'Use ask_user_question and wait only if an unresolved issue affects the approach, scope, or acceptance criteria. Otherwise use submit_plan with goals, steps, and verification. Do not substitute prose for tools.',
    'Revise and resubmit after feedback. Execute only if submit_plan returns approval, including for text-only or skill tasks.'
  ].join('\n')
}

/** 计划模式指令，按模型语言选取。 */
export function planInstruction(lang: PromptLang): string {
  return PLAN_INSTRUCTION[lang]
}
/** 计划模式的可执行文件工具；批量下载不得借内部单项调用绕过外层守卫。 */
export const PLAN_READ_TOOLS = ['read', 'read_many', 'ls', 'find', 'grep', 'stat'] as const

const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }], details: {} })
// SDK 接受标准 JSON Schema，模型参数也由 SDK 在执行前校验。
const schema = (properties: Record<string, unknown>, required: string[]): ToolDefinition['parameters'] => ({ type: 'object', properties, required, additionalProperties: false }) as ToolDefinition['parameters']

export function planTools(ask: (interaction: Omit<PlanInteraction, 'id'>, signal?: AbortSignal) => Promise<PlanResponse>, approve: (title: string, content: string, delivery: PlanDelivery) => void, isPlanning: () => boolean, lang: PromptLang): ToolDefinition[] {
  return [{
    name: 'ask_user_question', label: pick(lang, '澄清计划需求', 'Clarify plan requirements'), description: pick(lang, '只询问会实质影响计划的未决问题。每题提供具体方案并标记推荐项；界面自动提供“其他”选项，不要重复生成。等待回答后再继续，可多轮调用。', 'Ask only unresolved questions that would materially affect the plan. Provide concrete options per question and mark the recommended one. The UI provides an "Other" option automatically; do not add one yourself. Wait for the answer before continuing; may be called multiple times.'), executionMode: 'sequential',
    parameters: schema({ questions: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: 80 }, header: { type: 'string', maxLength: 80 }, question: { type: 'string', minLength: 1, maxLength: 2000 }, options: { type: 'array', minItems: 2, maxItems: 4, items: { type: 'object', properties: { label: { type: 'string', minLength: 1, maxLength: 200 }, description: { type: 'string', maxLength: 1000 }, recommended: { type: 'boolean' } }, required: ['label'], additionalProperties: false } } }, required: ['id', 'header', 'question', 'options'], additionalProperties: false } } }, ['questions']),
    execute: async (_id, args, signal) => {
      if (!isPlanning()) throw new ModelError('当前任务已进入执行模式')
      const questions = (args as { questions: PlanQuestion[] }).questions.map(question => ({ ...question, id: question.id.trim(), header: question.header.trim(), question: question.question.trim(), options: question.options.map(option => ({ ...option, label: option.label.trim() })).filter(option => option.label && !isCustomPlanOption(option.label)) }))
      if (new Set(questions.map(question => question.id)).size !== questions.length) throw new ModelError('问题编号不能重复')
      if (questions.some(question => !question.id || !question.question)) throw new ModelError('问题编号和问题正文不能为空')
      if (questions.some(question => ['__proto__', 'constructor', 'prototype'].includes(question.id) || question.options.some(option => option.label === '__custom__') || new Set(question.options.map(option => option.label)).size !== question.options.length)) throw new ModelError('问题编号和选项名称必须唯一且不能使用保留名称')
      if (questions.some(question => question.options.length < 2)) throw new ModelError('每个问题至少需要两个具体方案选项；界面会自动提供自定义回答入口')
      return result(await ask({ kind: 'questions', questions }, signal))
    }
  }, {
    name: 'submit_plan', label: pick(lang, '审阅计划', 'Review plan'), description: pick(lang, '提交目标、步骤和验证方法供审阅。若交付仅是聊天文字（可读取资料，不写文件、不下载、不运行命令），设 delivery 为 text；否则用 project。', 'Submit goals, steps, and verification for review. Set delivery to text only for a reply in chat (reading is allowed; no writes, downloads, or commands); otherwise use project.'), executionMode: 'sequential',
    parameters: schema({ title: { type: 'string', minLength: 1, maxLength: 200 }, content: { type: 'string', minLength: 1, maxLength: 32000 }, delivery: { type: 'string', enum: ['project', 'text'] } }, ['title', 'content']),
    execute: async (_id, args, signal) => {
      if (!isPlanning()) throw new ModelError('该计划已经批准，请按计划执行')
      const { title: rawTitle, content: rawContent, delivery = 'project' } = args as { title: string; content: string; delivery?: PlanDelivery }
      const title = rawTitle.trim(), content = rawContent.trim()
      if (!title || !content) throw new ModelError('计划标题和正文不能为空')
      const response = await ask({ kind: 'review', title, content, delivery }, signal)
      signal?.throwIfAborted()
      if (response.decision === 'approve') {
        approve(title, content, delivery)
        return result({ decision: 'approve', instruction: pick(lang, '已批准，应用将在执行轮次交接。', 'Approved. The app will hand off to an execution turn.') })
      }
      return result({ decision: 'revise', feedback: response.feedback, instruction: pick(lang, '根据反馈调整并重新提交。', 'Revise and resubmit based on the feedback.') })
    }
  }]
}
