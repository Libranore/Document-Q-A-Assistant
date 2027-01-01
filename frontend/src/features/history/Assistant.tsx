import { useRemoval } from './Privacy'
import { useSyncExternalStore, createContext, useContext, useLayoutEffect, useReducer, useRef, useState, type ReactNode } from 'react'
import { MessagesSquare, PanelRightClose, Expand } from 'lucide-react'
import { useWorkspace } from '@/app/session'
import { ProjectHistory } from './Project'
import type { PageObject, ProjectDraft } from './ContextPanel'
import type { Selection } from './Materials'
import type { Identity, Project } from '@/transport/api'
import { Button } from '@/ui/button'
import { PersonalHistory, type Draft } from './Personal'

const bookmark = 'assistant-turn'
export function forgetAssistant() {
  try { sessionStorage.removeItem(bookmark) } catch { /* Storage may be disabled. */ }
}
type Bookmark = { generation: string; id: string; project?: string; revision?: string; pinned?: boolean }
function restore(generation: string): Bookmark | undefined {
  try {
    const value = JSON.parse(sessionStorage.getItem(bookmark) ?? 'null')
    if (value?.generation === generation && /^[a-f0-9-]{36}$/.test(value.id)) return value
    forgetAssistant()
  } catch { forgetAssistant() }
}

type State = {
  mode: 'closed' | 'side' | 'page'
  width: number
  started?: boolean
  pinned?: string
  detail: boolean
  page?: PageObject
}
type Session = Identity & {
  state: State
  personal?: string
  draft?: Draft
  projects: Map<string, ProjectDraft>
  parked: Map<string, ProjectDraft[]>
  personalDrafts: { id?: string; draft: Draft }[]
}
export type AssistantMemory = { current?: Session }
export type Destination = {
  conversationId?: string
  afterTurn?: string
  existing?: Selection
  apply: (materials: Selection) => boolean
}
const Context = createContext<{
  state: State
  compose: (project: Project | undefined, question: string) => boolean
  prepare: (project: Project | undefined, join: boolean) => Destination | undefined
  current?: Project
  owner?: Project
  update: (patch: Partial<State>) => void
  mount: (host: HTMLDivElement | null) => void
} | null>(null)

export function useAssistant() {
  const value = useContext(Context)
  if (!value) throw new Error('缺少助手')
  return value
}

function resume(identity: Identity, memory: AssistantMemory, joined: Project[], current?: Project): Session {
  const last = memory.current
  const mark = restore(identity.generation)
  const valid = (id: string, revision?: string) => joined.some(p => p.id === id && p.membershipRevision === revision)
  if (mark?.project && !valid(mark.project, mark.revision)) forgetAssistant()
  if (last?.generation === identity.generation && last.account === identity.account) {
    const projects = new Map([...last.projects].filter(([id, entry]) => valid(id, entry.revision)))
    const parked = new Map([...last.parked].filter(([id]) => projects.has(id)))
    const pinned = last.state.pinned
    return { ...last, projects, parked, state: { ...last.state, detail: false, page: undefined,
      pinned: pinned === 'me' || pinned && projects.has(pinned) ? pinned : undefined } }
  }
  const open = !!mark && (mark.pinned || mark.project === current?.id) && (!mark.project || valid(mark.project, mark.revision))
  const projects = new Map<string, ProjectDraft>()
  if (open && mark.project && mark.revision) projects.set(mark.project, { revision: mark.revision, selected: mark.id })
  return { ...identity, personal: mark && !mark.project ? mark.id : undefined, projects, parked: new Map(), personalDrafts: [],
    state: { pinned: open && mark.pinned ? mark.project ?? 'me' : undefined, mode: open ? 'side' : 'closed', started: open, width: 392, detail: false } }
}

// Mounted only inside CheckedShell, after identity and membership have been revalidated.
function observeVisibility(change: () => void) {
  document.addEventListener('visibilitychange', change)
  return () => document.removeEventListener('visibilitychange', change)
}

export function AssistantProvider({ identity, memory, children, current, joined }: {
  identity: Identity; memory: AssistantMemory; children: ReactNode; current?: Project; joined: Project[]
}) {
  const visible = useSyncExternalStore(observeVisibility, () => document.visibilityState !== 'hidden')
  const [session] = useState(() => resume(identity, memory, joined, current))
  const [state, update] = useReducer((s: State, patch: Partial<State>) => ({ ...s, ...patch }), session.state)
  const [revision, remount] = useReducer(n => n + 1, 0)
  const [host, mount] = useState<HTMLDivElement | null>(null)
  useRemoval(ids => {
    if (session.personal && ids.includes(session.personal)) {
      session.personal = undefined
      session.draft = undefined
    }
    for (const [project, draft] of session.projects)
      if (draft.selected && ids.includes(draft.selected)) session.projects.delete(project)
    session.personalDrafts = session.personalDrafts.filter(item => !item.id || !ids.includes(item.id))
    for (const [project, drafts] of session.parked)
      session.parked.set(project, drafts.filter(draft => !draft.selected || !ids.includes(draft.selected)))
    const saved = restore(identity.generation)
    if (saved && ids.includes(saved.id)) forgetAssistant()
  })
  const owner = state.pinned ? joined.find(p => p.id === state.pinned) : current
  const page = owner?.id === current?.id ? state.page : undefined
  useLayoutEffect(() => {
    session.state = state
    memory.current = session
    if (state.started && owner && !session.projects.has(owner.id))
      session.projects.set(owner.id, { revision: owner.membershipRevision })
  }, [state, memory, session, owner])
  function remember(id?: string) {
    if (!owner) session.personal = id
    if (!id) return forgetAssistant()
    try { sessionStorage.setItem(bookmark, JSON.stringify({ generation: identity.generation, id,
      project: owner?.id, revision: owner?.membershipRevision, pinned: !!state.pinned })) }
    catch { /* Reopen history on the server. */ }
  }
  useLayoutEffect(() => {
    if (!state.started) return
    const id = owner ? session.projects.get(owner.id)?.selected : session.personal
    if (id) remember(id)
    else forgetAssistant()
  }, [state.pinned, state.started, owner, session, revision])
  function park(id: string, draft?: ProjectDraft) {
    if (draft?.fields?.question) session.parked.set(id, [...session.parked.get(id) ?? [], draft])
  }
  function resumeDraft() {
    if (!owner) return
    const draft = session.parked.get(owner.id)?.pop()
    if (!draft) return
    park(owner.id, session.projects.get(owner.id))
    session.projects.set(owner.id, draft)
    remount()
  }
  function parkPersonal() {
    if (session.draft?.text) session.personalDrafts.push({ id: session.personal, draft: session.draft })
  }
  function resumePersonal() {
    const previous = session.personalDrafts.pop()
    if (!previous) return
    parkPersonal()
    session.personal = previous.id
    session.draft = previous.draft
    remount()
  }
  function preparePersonal(join: boolean): Destination | undefined {
    const draft = session.draft
    if (draft?.queued || draft?.busy || join && (owner || !draft || session.personal && !draft.afterTurn)) return
    const snapshot = () => JSON.stringify([session.state.pinned, session.personal, session.draft])
    const before = snapshot()
    const pages = Object.entries(draft?.versions ?? {}).map(([document, version]) => ({ document, version }))
    return {
      conversationId: join ? session.personal : undefined,
      afterTurn: join ? draft?.afterTurn : undefined,
      existing: join && pages.length ? { mode: 'strict', pages, merges: [] } : undefined,
      apply(materials) {
        if (snapshot() !== before) return false
        if (!join) {
          parkPersonal()
          session.personal = undefined
        }
        const versions = Object.fromEntries(materials.pages.map(p => [p.document, p.version]))
        session.draft = { text: '', ...join && draft, choice: { ids: Object.keys(versions), versions } }
        remount()
        update({ started: true, mode: 'side', pinned: join ? state.pinned : current ? 'me' : undefined })
        return true
      },
    }
  }
  function prepare(project: Project | undefined, join: boolean): Destination | undefined {
    if (!project) return preparePersonal(join)
    const draft = session.projects.get(project.id)
    const fields = draft?.fields
    if (draft?.queued || join && (owner?.id !== project.id || !draft ||
      fields?.repository || fields?.mr || fields?.issue || fields?.branch || fields?.business || fields?.asOf ||
      draft.choice?.page)) return
    const snapshot = () => JSON.stringify([session.state.pinned, session.projects.get(project.id)])
    const before = snapshot()
    return {
      conversationId: join ? draft?.selected : undefined,
      existing: join ? draft?.materials : undefined,
      apply(materials) {
        if (snapshot() !== before) return false
        if (!join) park(project.id, draft)
        session.projects.set(project.id, { ...(join ? draft : { fresh: true }),
          revision: project.membershipRevision, materials })
        remount()
        update({ started: true, mode: 'side', pinned: join ? state.pinned : project.id !== current?.id ? project.id : undefined })
        return true
      },
    }
  }

  function compose(project: Project | undefined, question: string) {
    if (project) {
      const draft = session.projects.get(project.id)
      if (draft?.queued) return false
      park(project.id, draft)
      session.projects.set(project.id, { fresh: true, revision: project.membershipRevision,
        fields: { question }, choice: {} })
    } else {
      if (session.draft?.queued || session.draft?.busy) return false
      parkPersonal()
      session.personal = undefined
      session.draft = { text: question }
    }
    remount()
    update({ started: true, mode: 'side',
      pinned: project?.id === current?.id ? undefined : project?.id ?? 'me' })
    return true
  }

  return <Context.Provider value={{ state, update, mount, owner, current, prepare, compose }}>
    {children}
    {visible && state.started && (owner
      ? <ProjectHistory key={revision} identity={identity} project={owner} assistant={{ host, page,
        draft: session.projects.get(owner.id), remember,
        resumeDraft: session.parked.get(owner.id)?.length ? resumeDraft : undefined,
        save: draft => session.projects.set(owner.id, draft) }} />
      : <PersonalHistory key={revision} identity={identity} assistant={{ host, remember, conversation: session.personal,
        resumeDraft: session.personalDrafts.length ? resumePersonal : undefined,
        manual: page?.kind === 'manual' ? page : undefined, draft: session.draft,
        save: value => { session.draft = value } }} />)}
  </Context.Provider>
}

export function AssistantFrame({ children, detail = false, page }: {
  children: ReactNode; detail?: boolean; page?: PageObject
}) {
  const context = useContext(Context)
  if (!context) return children
  return <Frame {...context} detail={detail} page={page}>{children}</Frame>
}

function Frame({ children, detail, page, current, owner, state, update, mount }: NonNullable<React.ContextType<typeof Context>> & {
  children: ReactNode; detail: boolean; page?: PageObject
}) {
  const { narrow, go } = useWorkspace()
  const title = owner ? '项目助手' : '个人手册助手'
  const active = detail === state.detail
  const open = active && state.mode !== 'closed'
  const full = open && (state.mode === 'page' || narrow)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  const wasOpen = useRef(false)
  useLayoutEffect(() => {
    if (!detail) return
    update({ detail: true, page })
    return () => update({ detail: false, page: undefined })
  }, [detail, update, page])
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
      onClick={() => update({ mode: 'side', started: true })}>
      <MessagesSquare size={21} />
    </Button>}
    {open && <section aria-label={title} ref={panel}
      style={full ? undefined : { width: 'min(' + state.width + 'px, 46vw)' }}
      className={'relative flex h-full shrink-0 flex-col border-l bg-background [overflow-wrap:anywhere] ' + (full ? 'w-full' : '')}>
      <div className={'flex flex-wrap items-center gap-2 border-b py-3 pl-4 ' + (detail ? 'pr-12' : 'pr-3')}>
        <b className="mr-auto text-sm">{title}</b>
        {!narrow && <Button variant="ghost" size="sm" onClick={() => update({ mode: full ? 'side' : 'page' })}>
          <Expand size={15} />{full ? '返回原页' : '独立会话'}
        </Button>}
        <Button variant="outline" size="sm" onClick={close}><PanelRightClose size={15} />{narrow ? '返回原页' : '收起助手'}</Button>
      </div>
      {!full && <label className="flex items-center gap-3 border-b px-4 py-2 text-xs text-muted">
        <span className="shrink-0">助手宽度</span><input type="range" min={320} max={720} step={8} value={state.width}
          className="min-w-0 flex-1 accent-link" onChange={e => update({ width: +e.target.value })} />
      </label>}
      <div ref={mount} className="min-h-0 grow overflow-auto" />
      <div className="flex max-h-[30dvh] flex-wrap items-center gap-x-3 overflow-auto border-t bg-sidebar px-4 py-2 text-xs">
        <div className="min-w-0 grow space-y-1">
          <p>浏览空间 · {current?.name ?? '个人空间'}</p>
          <p className="font-medium text-link">私人会话 · {owner?.name ?? '个人空间'}{state.pinned && ' · 已固定'}</p>
          <p>当前对象 · {page?.label ?? '无'}</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => update({ pinned: state.pinned ? undefined : owner?.id ?? 'me' })}>
          {state.pinned ? '取消固定' : '固定会话'}
        </Button>
        {owner?.id !== current?.id && <p className="w-full">当前页面不会加入此会话。
          <Button variant="link" size="sm" onClick={() => go(owner?.id)}>切回原空间</Button></p>}
      </div>
    </section>}
  </div>
}
