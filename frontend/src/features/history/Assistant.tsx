import { createContext, useContext, useLayoutEffect, useReducer, useRef, useState, type ReactNode } from 'react'
import { MessagesSquare, PanelRightClose, Expand } from 'lucide-react'
import { useWorkspace } from '@/app/session'
import type { Identity } from '@/transport/api'
import { Button } from '@/ui/button'
import { PersonalHistory, type Draft } from './Personal'

const bookmark = 'assistant-turn'
export function forgetAssistant() {
  try { sessionStorage.removeItem(bookmark) } catch { /* Storage may be disabled. */ }
}
function restore(generation: string): string | undefined {
  try {
    const value = JSON.parse(sessionStorage.getItem(bookmark) ?? 'null')
    if (value?.generation === generation && /^[a-f0-9-]{36}$/.test(value.id)) return value.id
    forgetAssistant()
  } catch { forgetAssistant() }
}

type State = {
  mode: 'closed' | 'side' | 'page'
  width: number
  initial?: { manual?: { id: string; version: number }; conversation?: string }
  detail: boolean
}
export type AssistantMemory = {
  current?: { generation: string; account: string; state: State; draft?: Draft }
}

const Context = createContext<{
  state: State
  update: (patch: Partial<State>) => void
  mount: (host: HTMLDivElement | null) => void
} | null>(null)

export function AssistantProvider({ identity, memory, children }: { identity: Identity; memory: AssistantMemory; children: ReactNode }) {
  const [state, update] = useReducer((s: State, patch: Partial<State>) => ({ ...s, ...patch }), identity.generation,
    (generation): State => {
      const conversation = restore(generation)
      const previous = memory.current
      if (previous?.generation === generation && previous.account === identity.account)
        return { ...previous.state, detail: false, initial: previous.state.initial && { conversation } }
      return { mode: conversation ? 'side' : 'closed', width: 392, detail: false,
        initial: conversation ? { conversation } : undefined }
    })
  const last = memory.current
  const draft = useRef(last?.generation === identity.generation && last.account === identity.account ? last.draft : undefined)
  function save(value: Draft) {
    draft.current = value
    memory.current = { ...identity, state, draft: value }
  }
  useLayoutEffect(() => { memory.current = { ...identity, state, draft: draft.current } }, [identity, memory, state])
  const [host, mount] = useState<HTMLDivElement | null>(null)
  function remember(id?: string) {
    if (!id) return forgetAssistant()
    try { sessionStorage.setItem(bookmark, JSON.stringify({ generation: identity.generation, id })) }
    catch { /* Conversation history remains available from the server. */ }
  }
  return <Context.Provider value={{ state, update, mount }}>
    {children}
    {state.initial && <PersonalHistory identity={identity} assistant={{ ...state.initial, host, remember, draft: draft.current, save }} />}
  </Context.Provider>
}

export function AssistantFrame({ children, detail = false, manual }: {
  children: ReactNode; detail?: boolean; manual?: { id: string; version: number }
}) {
  const context = useContext(Context)
  if (!context) return children
  return <Frame {...context} detail={detail} manual={manual}>{children}</Frame>
}

function Frame({ children, detail, manual, state, update, mount }: NonNullable<React.ContextType<typeof Context>> & {
  children: ReactNode; detail: boolean; manual?: { id: string; version: number }
}) {
  const { narrow } = useWorkspace()
  const active = detail === state.detail
  const open = active && state.mode !== 'closed'
  const full = open && (state.mode === 'page' || narrow)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  const wasOpen = useRef(false)
  useLayoutEffect(() => {
    if (!detail) return
    update({ detail: true })
    return () => update({ detail: false })
  }, [detail, update])
  useLayoutEffect(() => {
    if (!active) return
    if (open) {
      const frame = requestAnimationFrame(() => {
        const input = panel.current?.querySelector('textarea:enabled') ?? panel.current?.querySelector('button')
        if (input instanceof HTMLElement) input.focus({ preventScroll: true })
      })
      wasOpen.current = true
      return () => cancelAnimationFrame(frame)
    }
    if (wasOpen.current) trigger.current?.focus({ preventScroll: true })
    wasOpen.current = false
  }, [active, open, full])

  // Capture before the reader/report's Radix dismiss handler, including portal inputs.
  useLayoutEffect(() => {
    if (!open) return
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing || !(event.target instanceof Node)
        || !panel.current?.contains(event.target)) return
      event.preventDefault()
      event.stopPropagation()
      update({ mode: 'closed' })
    }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  }, [open, update])
  const close = () => update({ mode: 'closed' })
  return <div className="relative flex h-dvh min-w-0 overflow-hidden">
    <div inert={full} className={full ? 'invisible absolute inset-0 overflow-auto' : 'min-w-0 grow overflow-auto'}>{children}</div>
    {active && !open && <Button ref={trigger} aria-label="打开助手" title="打开助手"
      className="absolute right-5 bottom-5 z-20 size-12 rounded-full shadow-lg"
      onClick={() => update({ mode: 'side', initial: state.initial ?? { manual } })}>
      <MessagesSquare size={21} />
    </Button>}
    {open && <section aria-label="个人手册助手" ref={panel}
      style={full ? undefined : { width: 'min(' + state.width + 'px, 46vw)' }}
      className={'relative flex h-full shrink-0 flex-col border-l bg-background [overflow-wrap:anywhere] ' + (full ? 'w-full' : '')}>
      <div className={'flex flex-wrap items-center gap-2 border-b py-3 pl-4 ' + (detail ? 'pr-12' : 'pr-3')}>
        <b className="mr-auto text-sm">个人手册助手</b>
        {!narrow && <Button variant="ghost" size="sm" onClick={() => update({ mode: full ? 'side' : 'page' })}>
          <Expand size={15} />{full ? '返回原页' : '独立会话'}
        </Button>}
        <Button variant="outline" size="sm" onClick={close}><PanelRightClose size={15} />{narrow ? '返回原页' : '收起助手'}</Button>
      </div>
      {!full && <label className="flex items-center gap-3 border-b px-4 py-2 text-xs text-muted">
        <span className="shrink-0">助手宽度</span><input type="range" min={320} max={720} step={8} value={state.width}
          className="min-w-0 flex-1 accent-link" onChange={e => update({ width: +e.target.value })} />
      </label>}
      <div ref={mount} className="grow overflow-auto" />
    </section>}
  </div>
}
