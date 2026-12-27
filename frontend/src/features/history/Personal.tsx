import { createPortal } from 'react-dom'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowUp, BookOpen, Plus } from 'lucide-react'
import { type Identity, RequestError } from '@/transport/api'
import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { libraryApi, type Manual } from '@/features/library/api'
import { ask, type Entry, type Quote, type Turn } from './api'

function usePersonal<T>(identity: Identity, path: string, enabled = true, running?: (data: T) => boolean) {
  return useQuery<T>({
    queryKey: [identity.generation, identity.account, 'personal-history', path],
    enabled, gcTime: 0,
    refetchInterval: query => query.state.data && running?.(query.state.data) ? 2000 : false,
    queryFn: ({ signal }) => libraryApi(identity.generation, () => {}).read<T>(path, signal),
  })
}

type Passage = { text: string; passageStart: number; passageEnd: number }
function Original({ identity, quote }: { identity: Identity; quote: Quote }) {
  const [open, setOpen] = useState(false)
  const { manualId, filename, version = 1, position, start, end } = quote.citation
  const source = usePersonal<Passage>(identity,
    'manuals/' + encodeURIComponent(manualId) + '/versions/' + version + '/source/' + position, open)
  const passage = source.data && source.data.text.slice(source.data.passageStart, source.data.passageEnd)
  const matches = passage && start >= 0 && end > start && end <= passage.length
    && passage.slice(start, end).trim() === quote.text.trim()
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" variant="link" className="max-w-full px-0 text-left">
          <BookOpen size={15} className="shrink-0" />{filename} · V{version} · 第 {position + 1} 段
        </Button>
      </DialogTrigger>
      <DialogContent className="inset-y-0 right-0 max-h-dvh w-full max-w-[640px] p-6">
        <DialogTitle className="pr-10">{filename} · V{version}</DialogTitle>
        <p className="my-4 text-sm text-muted">作答原文 · 第 {position + 1} 段</p>
        {source.isPending ? <p role="status">正在读取…</p>
          : source.isError || !matches ? <p role="alert">无法核实该版本的引用位置。</p>
          : <p className="leading-8 whitespace-pre-wrap">{passage.slice(0, start)}<mark>{passage.slice(start, end)}</mark>{passage.slice(end)}</p>}
      </DialogContent>
    </Dialog>
  )
}

function Answer({ turn, identity }: { turn: Turn; identity: Identity }) {
  return (
    <article className="grid gap-3 border-b py-5">
      <h3 className="justify-self-end rounded-xl bg-tint px-4 py-3 font-medium">{turn.question}</h3>
      {turn.events.map((event, i) => {
        switch (event.type) {
          case 'scope': return <p key={i} className="text-xs text-muted">本轮范围 · {event.scope.map(m => m.filename + ' V' + (m.version ?? 1)).join('、')}</p>
          case 'error': return <p key={i} role="alert">{event.message}</p>
          case 'complete': return event.missing.length > 0 &&
            <p key={i} className="rounded-lg bg-sidebar p-3">本次未找到原文依据 · {event.missing.join('、')}</p>
          case 'conflict':
          case 'supported': {
            const item = event.item
            return <div key={i}>
              <h4 className="mb-1 font-semibold">{item.item}{event.type === 'conflict' && ' · 来源存在冲突'}</h4>
              {('sources' in item ? item.sources : [item]).map((quote, index) =>
                <div key={index}><p>{quote.text}</p><Original identity={identity} quote={quote} /></div>)}
            </div>
          }
        }
      })}
      {turn.status === 'RUNNING' && <p role="status">正在查找手册…</p>}
      {turn.status === 'INTERRUPTED' && <p role="alert">回答已中断，仅显示已保存的依据。</p>}
    </article>
  )
}

type Choice = { ids: string[] | 'all'; versions: Record<string, number> }
export type Draft = { text: string; choice?: Choice }
type Assistant = {
  draft?: Draft
  save?: (value: Draft) => void
  host: HTMLElement | null
  conversation?: string
  manual?: { id: string; version: number }
  remember: (id?: string) => void
}

export function PersonalHistory({ identity, assistant }: { identity: Identity; assistant?: Assistant }) {
  const [id, select] = useState(assistant?.conversation)
  const [text, type] = useState(assistant?.draft?.text ?? '')
  const [choice, setChoice] = useState<Choice | undefined>(() => {
    const manual = assistant?.manual
    return assistant?.draft ? assistant.draft.choice : manual
      ? { ids: [manual.id], versions: { [manual.id]: manual.version } } : undefined
  })
  const selection = choice?.ids
  useLayoutEffect(() => { assistant?.save?.({ text, choice }) }, [assistant, text, choice])
  const [pending, show] = useState<Turn>()
  const [error, fail] = useState('')
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  const manuals = usePersonal<Manual[]>(identity, 'manuals', !assistant || !!assistant.host)
  const entries = usePersonal<Entry[]>(identity, 'conversations', !assistant)
  const history = usePersonal<Turn[]>(identity, 'conversations/' + (id ?? ''), !!id,
    turns => turns.at(-1)?.status === 'RUNNING')
  const turns = history.isError ? [] : history.data ?? []
  const last = turns.at(-1)
  const scope = last?.events.find(event => event.type === 'scope')
  const chosen = selection ?? scope?.scope.map(m => m.id) ?? []
  const available = manuals.isError ? [] : manuals.data?.filter(m => m.latestAvailableVersion) ?? []
  const busy = !!pending || last?.status === 'RUNNING'
  const ready = chosen === 'all' ? available.length > 0
    : chosen.length > 0 && chosen.every(key => available.some(m => m.id === key))
  const versions = choice?.versions ?? Object.fromEntries(scope?.scope.map(m => [m.id, m.version ?? 1]) ?? [])
  function differs(list: Manual[]) {
    const current = list.filter(m => m.latestAvailableVersion)
    return (chosen === 'all' && current.length !== Object.keys(versions).length) ||
      Object.entries(versions).some(([key, number]) =>
        current.find(m => m.id === key)?.latestAvailableVersion?.number !== number)
  }
  function choose(ids?: string[] | 'all') {
    setChoice(ids && { ids, versions: Object.fromEntries(available.filter(m => ids === 'all' || ids.includes(m.id))
      .map(m => [m.id, m.latestAvailableVersion!.number])) })
  }
  const changed = assistant && !manuals.isPending && differs(available)
  const canAsk = !busy && !changed && ready && !!text.trim() && (!id || !!last)

  function open(key?: string) {
    assistant?.remember(key)
    select(key)
    choose(undefined)
    type('')
    fail('')
  }

  async function send() {
    if (!canAsk || controller.current) return
    const abort = new AbortController()
    controller.current = abort
    const question = text.trim()
    let conversationId: string | undefined
    let finished = false
    fail('')
    show({ id: 'live', question, status: 'RUNNING', events: [] })
    try {
      if (assistant) {
        const current = await manuals.refetch()
        if (abort.signal.aborted) return
        if (current.isError || !current.data || differs(current.data)) {
          fail('请重新核对手册和版本。')
          return
        }
      }
      await ask(identity.generation, { question, conversationId: id, all: !assistant && chosen === 'all',
        versions: assistant ? versions : undefined,
        manualIds: assistant ? Object.keys(versions) : chosen === 'all' ? [] : chosen }, abort.signal, event => {
        if (abort.signal.aborted) return
        if (event.type === 'scope') {
          conversationId = event.conversationId
          if (assistant) type('')
          assistant?.remember(conversationId)
        }
        if (event.type === 'complete' || event.type === 'error') finished = true
        show(previous => previous && { ...previous, events: [...previous.events, event] })
      })
      if (!finished || !conversationId) throw new Error('未收到完成事件')
    } catch (e) {
      if (abort.signal.aborted) return
      if (e instanceof RequestError && e.status === 409) {
        fail('手册或会话状态已变化，请核对版本和会话后再发送。')
        if (assistant) await manuals.refetch()
      } else fail('回答未完成，请从历史核实结果后再试。')
    } finally {
      if (!abort.signal.aborted) {
        if (conversationId) {
          if (conversationId === id) await history.refetch()
          else select(conversationId)
          type('')
        }
        if (!assistant) void entries.refetch()
        show(undefined)
      }
      controller.current = null
    }
  }

  if (assistant && !assistant.host) return null
  const content = (
    <div className={assistant ? 'mx-auto max-w-3xl' : "grid gap-6 lg:grid-cols-[220px_minmax(0,1fr)]"}>
      {!assistant && <section aria-label="个人问答历史" className="min-w-0">
        <Button variant="outline" className="w-full" disabled={!!pending} onClick={() => open()}><Plus size={16} />新对话</Button>
        <h2 className="mt-5 mb-2 font-medium">历史问答</h2>
        <div className="grid max-h-48 gap-1 overflow-auto lg:max-h-[60vh]">
          {entries.isError ? <p role="alert">无法获取会话</p>
            : entries.data?.map(entry =>
              <Button key={entry.id} variant="ghost" disabled={!!pending} aria-pressed={id === entry.id}
                className="min-w-0 justify-start text-left aria-pressed:bg-tint aria-pressed:text-link" onClick={() => open(entry.id)}>
                <span className="truncate">{entry.question}</span>
              </Button>)}
          {!entries.isError && !entries.data?.length && !entries.isPending && <p className="text-sm text-muted">暂无历史问答</p>}
        </div>
      </section>}
      <div className={assistant ? 'min-w-0 p-4' : 'min-w-0 rounded-xl border p-4 sm:p-6'}>
        {assistant && <Button variant="outline" size="sm" disabled={busy || !!text} onClick={() => open()}>新对话</Button>}
        <section aria-label={assistant ? '助手会话' : '当前会话'} aria-live="polite" className="max-h-[46dvh] overflow-y-auto">
          {id && history.isPending && <p role="status">正在读取会话…</p>}
          {id && history.isError && <p role="alert">无法读取此会话。</p>}
          {turns.map(turn => <Answer key={turn.id} turn={turn} identity={identity} />)}
          {pending && <Answer turn={pending} identity={identity} />}
        </section>
        <fieldset disabled={busy} className="my-4 grid gap-2 text-sm">
          <legend className="mb-2 font-medium">提问范围</legend>
          <label><input className="mt-0 inline size-4 align-middle accent-link" type="checkbox" checked={chosen === 'all'} onChange={e => choose(e.target.checked ? 'all' : [])} /> 全部可提问手册</label>
          {manuals.isError ? <p role="alert">无法核实手册范围。</p>
            : available.map(m => <label key={m.id}>
              <input className="mt-0 inline size-4 align-middle accent-link" type="checkbox" checked={chosen === 'all' || chosen.includes(m.id)} onChange={e => {
                const ids = chosen === 'all' ? available.map(item => item.id) : chosen
                choose(e.target.checked ? [...ids, m.id] : ids.filter(key => key !== m.id))
              }} /> {m.filename} · V{m.latestAvailableVersion?.number}
            </label>)}
          {!manuals.isPending && !manuals.isError && !available.length && <p className="text-muted">请先在个人资料中添加可提问的手册。</p>}
          {(changed || (!ready && chosen !== 'all' && chosen.length > 0)) &&
            <Button size="sm" variant="outline" onClick={() => choose([])}>{changed ? '原范围版本变化，请重新选择' : '原范围包含不可用手册，重新选择'}</Button>}
        </fieldset>
        <form onSubmit={e => { e.preventDefault(); void send() }}>
          <textarea autoComplete="off" aria-label={assistant ? '向助手提问' : '你的问题'} className="min-h-24 w-full rounded-lg border bg-background p-3"
            placeholder="根据所选手册提问…" maxLength={500} value={text} disabled={busy} onChange={e => type(e.target.value)} />
          <div className="mt-2 flex items-center justify-between gap-2">
            <span className="text-xs text-muted">使用当前可提问版本 · {text.length}/500</span>
            <Button disabled={!canAsk}><ArrowUp size={16} />发送问题</Button>
          </div>
        </form>
        {error && <p role="alert">{error}</p>}
      </div>
    </div>
  )
  return assistant?.host ? createPortal(content, assistant.host) : content
}
