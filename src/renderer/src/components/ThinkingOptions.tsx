import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { thinkingLabel } from '../../../shared/models'

type Choice = boolean | string | null
const keyFor = (value: Choice): string => value === null ? 'auto' : `${typeof value === 'boolean' ? 'boolean' : 'level'}:${value}`

/** 兼容接口的「自动」只清除显式档位，保留用户的扩展参数与服务默认行为。 */
export function ThinkingOptions({ values, selected, automatic, label, compact, disabled, onChange }: {
  values: (string | boolean)[]; selected: Choice; automatic?: boolean; label: string; compact?: boolean; disabled?: boolean
  onChange: (value: Choice) => void
}): React.JSX.Element {
  const options = automatic ? [null, ...values] : values
  return <RadioGroup className={compact ? 'conversation-model-thinking' : 'model-thinking-options'} aria-label={label} value={keyFor(selected)} disabled={disabled} onValueChange={key => {
    const value = options.find(option => keyFor(option) === key)
    if (value !== undefined) onChange(value)
  }}>
    {options.map(value => <RadioGroupItem key={keyFor(value)} variant="segmented" className={compact ? 'conversation-model-thinking-option disabled:opacity-100' : 'model-thinking-option'} value={keyFor(value)}>{thinkingLabel(value) ?? '自动'}</RadioGroupItem>)}
  </RadioGroup>
}
