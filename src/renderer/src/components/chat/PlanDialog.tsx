import { useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { Check, ListTodo, Minus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Modal } from '@/components/ui/modal'
import { Textarea } from '@/components/ui/textarea'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import type { PlanInteraction, PlanResponse } from '../../../../shared/models'
import { isCustomPlanOption } from '../../../../shared/models'

import { PlanContent, parsePlan } from './PlanContent'

export function PlanDialog({ interaction, open = true, onRespond, onDismiss, onCancel, modelPicker, modelSettingsBusy = false, stopping = false, approvalError }: { open?: boolean; modelSettingsBusy?: boolean; stopping?: boolean; approvalError?: string; modelPicker?: (disabled: boolean) => ReactNode; interaction: PlanInteraction; onRespond(response: PlanResponse): Promise<void>; onDismiss(): void; onCancel(): Promise<void>; }): React.JSX.Element {
  const [step, setStep] = useState(0)
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [custom, setCustom] = useState<Record<string, string>>({})
  const [feedback, setFeedback] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const inFlight = useRef(false)
  const [error, setError] = useState('')
  const locked = submitting || stopping
  const documentId = useId()
  const questionTitleId = `${documentId}-question`
  const questionDescriptionId = `${documentId}-description`
  const feedbackId = `${documentId}-feedback`
  const questions = interaction.questions ?? []
  const question = questions[step]
  const options = question?.options.filter(option => !isCustomPlanOption(option.label)) ?? []
  const answer = question ? answers[question.id] === '__custom__' ? custom[question.id]?.trim() : answers[question.id] : ''
  const perform = async (action: () => Promise<void>, fallback: string): Promise<void> => {
    if (locked || inFlight.current) return
    inFlight.current = true
    setSubmitting(true); setError('')
    try { await action() }
    catch (e) { setError(e instanceof Error ? e.message : fallback) }
    finally { inFlight.current = false; setSubmitting(false) }
  }
  const submit = (response: PlanResponse): void => { void perform(() => onRespond(response), '计划回应失败，请重试') }
  const cancel = (): void => { void perform(onCancel, '取消计划失败，请重试') }
  const { tokens, sections, plain } = useMemo(() => parsePlan(interaction.content ?? '', documentId), [interaction.content, documentId])
  const stopButton = <Button className="plan-cancel" variant="ghost" onClick={cancel} disabled={locked}>{stopping ? '正在停止…' : '停止计划'}</Button>
  return <Modal open={open} onOpenChange={open => { if (!open) onDismiss() }} closeExtra={<Button type="button" variant="ghost" className="modal-close plan-minimize" aria-label={interaction.kind === 'questions' ? '最小化确认需求' : '最小化审阅计划'} title={interaction.kind === 'questions' ? '最小化确认需求' : '最小化审阅计划'} disabled={locked} onClick={onDismiss}><Minus size={16} aria-hidden="true" /></Button>} closeDisabled={locked} closeLabel="收起计划对话框" title={interaction.kind === 'questions' ? '确认需求' : '审阅计划'} contentClassName={`plan-dialog ${interaction.kind === 'review' ? 'plan-review-dialog' : ''}`}>
    {interaction.kind === 'questions' && question ? <div className="plan-question-body">
      <div className="plan-question-meta"><h2 id={questionTitleId}>{question.header || '需求问题'}</h2><span>{step + 1}/{questions.length}</span></div>
      <p id={questionDescriptionId} className="plan-question-description">{question.question}</p>
      <RadioGroup aria-labelledby={questionTitleId} aria-describedby={questionDescriptionId} value={answers[question.id] ?? ''} onValueChange={value => setAnswers(previous => ({ ...previous, [question.id]: value }))} disabled={locked} className="plan-options">
        {options.map((option, index) => <RadioGroupItem variant="segmented" value={option.label} key={index} className="plan-option"><span><strong>{option.label}{(option.recommended || (!options.some(item => item.recommended) && index === 0)) && <small>推荐</small>}</strong>{option.description && <span className="plan-option-description">{option.description}</span>}</span><span className="plan-option-check" aria-hidden="true">{answers[question.id] === option.label && <Check size={16} />}</span></RadioGroupItem>)}
        <RadioGroupItem variant="segmented" value="__custom__" className="plan-option"><strong>输入自己的回答</strong><span className="plan-option-check" aria-hidden="true">{answers[question.id] === '__custom__' && <Check size={16} />}</span></RadioGroupItem>
      </RadioGroup>
      {answers[question.id] === '__custom__' && <Textarea autoFocus aria-label="自己的回答" placeholder="说说你的想法…" maxLength={8000} value={custom[question.id] ?? ''} disabled={locked} onChange={event => setCustom(previous => ({ ...previous, [question.id]: event.target.value }))} />}
      {error && <p className="error" role="alert">{error}</p>}
      <footer className="plan-dialog-actions">{stopButton}<div><Button variant="outline" disabled={step === 0 || locked} onClick={() => setStep(previous => Math.max(0, previous - 1))}>上一步</Button><Button className="plan-submit-answer" disabled={!answer || locked} onClick={() => {
        if (step < questions.length - 1) { setStep(previous => Math.min(questions.length - 1, previous + 1)); return }
        const completed = Object.fromEntries(questions.map(item => [item.id, answers[item.id] === '__custom__' ? custom[item.id]?.trim() ?? '' : answers[item.id]]))
        submit({ answers: completed })
      }}>{submitting ? '正在提交…' : step === questions.length - 1 ? '提交回答' : '下一步'}</Button></div></footer>
    </div> : interaction.kind === 'review' ? <>
      <div className="plan-review-body">
        {sections.length > 0 && <nav className="plan-contents" aria-label="计划目录"><span>目录</span>{sections.map(section => <a href={`#${section.id}`} key={section.id} onClick={event => {
          event.preventDefault(); document.getElementById(section.id)?.scrollIntoView({ block: 'start' })
        }}>{section.text}</a>)}</nav>}
        <div className="plan-review-content"><h1><ListTodo size={20} />{interaction.title}</h1>
          {interaction.delivery === 'text' && <p className="hint">此计划仅在对话中交付文字，不会修改文件、下载或运行命令。</p>}
          {plain !== undefined ? <p className="whitespace-pre-wrap break-words">{plain}</p> : <PlanContent tokens={tokens} prefix={documentId} />}
        </div>
      </div>
      <div className="plan-review-footer">
        <label htmlFor={feedbackId}>修改意见</label>
        <Textarea id={feedbackId} placeholder="告诉助手应该如何调整计划…" value={feedback} maxLength={8000} disabled={locked} onChange={event => setFeedback(event.target.value)} />
        {approvalError && <p className="hint" role="status">{approvalError}</p>}
        {error && <p className="error" role="alert">{error}</p>}
        <footer className="plan-dialog-actions">{stopButton}<div><Button className="plan-revise" variant="outline" disabled={!feedback.trim() || locked} onClick={() => submit({ decision: 'revise', feedback })}>修改计划</Button>{modelPicker?.(locked || !!feedback.trim())}<Button className="plan-approve" disabled={locked || modelSettingsBusy || !!approvalError || !!feedback.trim()} onClick={() => submit({ decision: 'approve' })}><Check size={15} />批准计划并开始执行</Button></div></footer>
      </div>
    </> : <div className="plan-question-body"><p className="error" role="alert">未收到有效的需求问题。</p>{stopButton}</div>}
  </Modal>
}
