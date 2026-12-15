import { useState } from 'react'
import { ArrowLeft, Plus, RefreshCw, Search } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Modal } from '@/components/ui/modal'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { compatibleConnectionName } from '../../../shared/compatible-connection-name'
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { thinkingLabel, type CompatibleConnection, type CompatibleConnectionCommand, type ModelProfileView, type ModelResult, type ModelSettings } from '../../../shared/models'
import { compatibleThinking } from '../../../shared/compatible-thinking'
import { ThinkingOptions } from './ThinkingOptions'
import { unwrapModelResult } from '../model-result'
import { OpenrouterCatalog } from './OpenrouterCatalog'
import { CompatibleConnectionIcon } from './CompatibleConnectionIcon'
import { CompatibleApiSelect } from './CompatibleModelConnection'
import { ModelIcon } from './chat/ModelIcon'

const blank = (): CompatibleConnection => ({ id: crypto.randomUUID(), name: '', baseUrl: '', compatibleApi: 'chat-completions', models: [] })
export function CompatibleConnections({ settings, onChange, onConfigure, creating, onCloseCreate, onBack, onBusyChange }: {
  settings: ModelSettings; onChange: (settings: ModelSettings) => void; onConfigure: (profile: ModelProfileView) => void
  creating: boolean; onCloseCreate: () => void; onBack: () => void; onBusyChange?: (busy: boolean) => void
}): React.JSX.Element {
  const connections = settings.compatibleConnections ?? []
  const [selected, setSelected] = useState('')
  const current = connections.find(c => c.id === selected) ?? connections[0]
  const [draft, setDraft] = useState<CompatibleConnection>(blank)
  const [editOpen, setEditOpen] = useState(false)
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [initialModel, setInitialModel] = useState('')
  const [initialLevel, setInitialLevel] = useState<ModelProfileView['thinkingLevel']>(null)
  const initialThinking = compatibleThinking(initialModel.trim())
  const [manual, setManual] = useState('')
  const [remove, setRemove] = useState<CompatibleConnectionCommand | null>(null)
  const open = creating || editOpen
  const original = connections.find(c => c.id === draft.id)
  const url = URL.canParse(draft.baseUrl) ? new URL(draft.baseUrl) : null
  const addressChanged = original && url && original.baseUrl !== url.href.replace(/[?#]+$/, '').replace(/\/+$/, '')
  const keepKey = original?.hasApiKey && !addressChanged
  const profiles = settings.profiles.filter(p => p.compatibleConnectionId === current?.id)
  const modelCount = new Set([...(current?.models.map(m => m.id) ?? []), ...profiles.map(p => p.model)]).size

  const run = async (operation: () => Promise<ModelResult<ModelSettings>>): Promise<boolean> => {
    setBusy(true); onBusyChange?.(true); setError('')
    try {
      onChange(unwrapModelResult(await operation()))
      return true
    } catch (e) {
      const message = e instanceof Error ? e.message : '操作失败，请重试'
      if (open || remove) setError(message)
      else toast.error('操作失败', { description: message, duration: 8000 })
      return false
    } finally { setBusy(false); onBusyChange?.(false) }
  }
  const manage = (command: CompatibleConnectionCommand): Promise<boolean> => run(() => window.piRunner.manageCompatibleConnection(command))
  const select = (id: string): void => { setSelected(id); setQuery(''); setManual(''); setError('') }
  const edit = (c?: CompatibleConnection): void => { setDraft(c ?? blank()); setKey(''); setError(''); setEditOpen(true) }
  const close = (): void => {
    setEditOpen(false); setInitialModel(''); setInitialLevel(null); setDraft(blank()); setKey(''); setError(''); onCloseCreate()
  }
  const save = async (): Promise<void> => {
    const model = initialModel.trim()
    const ok = await manage({
      action: 'save', id: draft.id, name: draft.name.trim(), baseUrl: draft.baseUrl.trim(), compatibleApi: draft.compatibleApi,
      ...(!original && model ? { model, manuallyAdded: true, thinkingLevel: initialLevel } : {}), ...(key.trim() ? { apiKey: key.trim() } : {})
    })
    if (ok) {
      if (!original || addressChanged) select(draft.id)
      close()
    }
  }
  const addManual = async (): Promise<void> => {
    const model = manual.trim()
    if (!model || busy) return
    const saved = profiles.find(item => item.model === model)
    if (saved && saved.enabled !== false) {
      setManual(''); setQuery(model); toast.info('该模型已启用'); return
    }
    if (await manage({ action: 'add-model', id: current.id, model, manuallyAdded: true })) {
      setManual(''); setQuery(''); toast.success(saved ? '已重新启用模型' : '已添加并启用模型')
    }
  }
  const toggleModel = (profile: ModelProfileView): void => {
    const saved = profiles.find(item => item.model === profile.model)
    if (!saved) { void manage({ action: 'add-model', id: current.id, model: profile.model }); return }
    void run(() => window.piRunner.saveModelProfile({ profile: { ...saved, enabled: saved.enabled === false }, credential: { action: 'keep' } }))
  }
  const confirmRemove = async (): Promise<void> => {
    if (!remove || !await manage(remove)) return
    if (remove.action === 'remove') select('')
    setRemove(null)
  }
  return <div className="compatible-connections">
    <header className="provider-detail-heading"><span className="provider-icon" aria-hidden="true"><ModelIcon provider="custom" size={19} /></span><div><h3>OpenAI 兼容接口</h3></div><Button variant="outline" className="provider-remove" disabled={busy} onClick={() => edit()}><Plus size={15} />添加连接</Button></header>
    {current ? <Tabs value={current.id} onValueChange={select}>
      <TabsList variant="line" className="compatible-connection-tabs" aria-label="兼容服务连接">{connections.map(c => <TabsTrigger key={c.id} value={c.id} disabled={busy} className="gap-2"><CompatibleConnectionIcon baseUrl={c.baseUrl} />{c.name}</TabsTrigger>)}</TabsList>
      <TabsContent value={current.id}>
        <div className="openrouter-connection compatible-connection-actions">
          <span className="hint compatible-connection-url">{current.baseUrl}</span>
          <Button variant="ghost" className="compatible-remove-connection" disabled={busy} onClick={() => setRemove({ action: 'remove', id: current.id })}>移除连接</Button>
          <Button variant="outline" disabled={busy} onClick={() => edit(current)}>配置连接</Button>
          <Button variant="outline" disabled={busy} onClick={() => { void manage({ action: 'refresh', id: current.id }) }}><RefreshCw size={15} />更新模型</Button>
        </div>
        <div className="provider-model-toolbar"><div><h4>模型 <span>{modelCount}</span></h4></div></div>
        <div className="search-field provider-model-search"><Search size={15} /><Input aria-label="搜索兼容模型" placeholder="搜索模型名称或 ID" value={query} onChange={e => setQuery(e.target.value)} /></div>
        <form className="compatible-manual-model" onSubmit={event => { event.preventDefault(); void addManual() }}>
          <Input aria-label="手动填写模型 ID" placeholder="手动填写模型 ID，无需先更新模型" disabled={busy} value={manual} onChange={e => setManual(e.target.value)} maxLength={200} />
          <Button type="submit" variant="outline" disabled={busy || !manual.trim()}>添加模型</Button>
        </form>
        <OpenrouterCatalog key={current.id} settings={settings} connection={current} query={query} busy={busy} getThinkingLabel={profile => thinkingLabel(profile.thinkingLevel)} onConfigure={onConfigure} onToggle={toggleModel} onRemoveManual={model => setRemove({ action: 'remove-model', id: current.id, model })} />
      </TabsContent>
    </Tabs> : <p className="provider-no-results">还没有兼容连接，添加连接时可直接填写模型 ID。</p>}
    <Modal open={open} onOpenChange={value => { if (!value && !busy) close() }} title={original ? '配置兼容连接' : '添加兼容连接'} contentClassName="provider-dialog" closeDisabled={busy}>
      <div className="provider-dialog-body model-settings"><fieldset disabled={busy}>
        <Label>连接名称（可选）<Input value={draft.name} maxLength={80} placeholder={compatibleConnectionName(draft.baseUrl) || '留空时根据服务域名自动命名'} onChange={e => setDraft({ ...draft, name: e.target.value })} /></Label>
        <Label>Base URL<Input type="url" value={draft.baseUrl} placeholder="https://example.com/v1 或 http://gateway.internal/v1" onChange={e => setDraft({ ...draft, baseUrl: e.target.value })} /></Label>
        {url?.protocol === 'http:' && <p className="hint">HTTP 会明文传输 API Key 和对话内容，请仅在可信网络使用。</p>}
        <Label>API Key<Input type="password" autoComplete="off" value={key} disabled={!settings.encryptionAvailable} placeholder={keepKey ? '留空保留原密钥' : '请输入 API Key'} onChange={e => setKey(e.target.value)} /></Label>
        {!settings.encryptionAvailable && <p className="error" role="status">系统安全存储不可用，暂时不能保存或读取 API Key。</p>}
        {addressChanged && <p className="hint">地址已更改，请重新输入 API Key。保存后，关联模型将改用新地址。</p>}
        <CompatibleApiSelect value={draft.compatibleApi} onChange={compatibleApi => setDraft({ ...draft, compatibleApi })} />
        {!original && <Label>模型 ID（可选）<Input value={initialModel} maxLength={200} placeholder="填写后自动启用，留空可稍后添加" onChange={e => { setInitialModel(e.target.value); setInitialLevel(null) }} /></Label>}
        {!original && initialThinking && <div className="model-thinking-field">
          <p>推理强度</p>
          <ThinkingOptions label="推理强度" values={initialThinking.values} selected={initialLevel ?? null} automatic onChange={value => setInitialLevel(value as ModelProfileView['thinkingLevel'])} />
          {initialThinking.manualOnly && <p className="hint">未获取到支持的档位。请按服务商说明选择，不确定时保留“自动”。</p>}
        </div>}
        {error && <p className="error" role="alert">{error}</p>}
      </fieldset></div>
      <footer className="provider-dialog-footer" style={{ justifyContent: 'flex-end' }}>
        {creating && <Button variant="ghost" className="mr-auto" disabled={busy} onClick={() => { close(); onBack() }}><ArrowLeft size={15} />上一步</Button>}
        <Button className="primary" disabled={busy || !draft.baseUrl.trim() || (!keepKey && !key.trim())} onClick={() => { void save() }}>保存连接</Button>
      </footer>
    </Modal>
    <AlertDialog open={Boolean(remove)} onOpenChange={open => { if (!open && !busy) { setRemove(null); setError('') } }}>
      <AlertDialogContent>
        <AlertDialogTitle>{remove?.action === 'remove' ? '移除该连接？' : '移除该模型？'}</AlertDialogTitle>
        <AlertDialogDescription>{remove?.action === 'remove' ? '将删除此连接、已保存的密钥及关联模型，不影响其他连接。此操作无法撤销。' : '将删除本地模型配置，之后可重新填写模型 ID 添加。已有对话不会删除。'}</AlertDialogDescription>
        {error && <p className="error" role="alert">{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel asChild><Button variant="outline" disabled={busy}>取消</Button></AlertDialogCancel>
          <Button variant="destructive" disabled={busy} onClick={() => { void confirmRemove() }}>确认移除</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>
}
