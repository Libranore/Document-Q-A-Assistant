import { Remember, useResume } from '@/app/Recent'
import { DetailSelect, detailLabel } from './Detail'
import { Feedback } from './Feedback'
import { Organization } from './Organization'
import { HistoryPicker, Privacy, personalSummary, useRemoval } from './Privacy'
import { createPortal } from 'react-dom'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUp, BookOpen, Plus } from 'lucide-react'
import { type Identity, RequestError } from '@/transport/api'
import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { libraryApi, type Manual } from '@/features/library/api'
import { ask, ordered, stopAnswer, type Entry, type Quote, type Turn } from './api'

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

function Answer({ turn, identity, conversation }: { turn: Turn; identity: Identity; conversation?: string }) {
  const events = ordered(turn)
  const detail = events.find(event => event.type === 'scope')?.detail
  return (
    <article className={detail === 'concise' ? 'grid gap-1 border-b py-3' : 'grid gap-3 border-b py-5'}>
      <h3 className="justify-self-end rounded-xl bg-tint px-4 py-3 font-medium">{turn.question}</h3>
      {detail && <p className="text-xs text-muted">{detailLabel(detail)}</p>}
      {events.map((event, i) => {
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
                <div key={index} className={detail === 'concise' ? 'flex flex-wrap items-center gap-x-2' : undefined}>
                  <p>{quote.text}</p><Original identity={identity} quote={quote} />
                  {detail === 'detailed' && <p className="text-xs text-muted">
                    原文定位 · 第 {quote.citation.position + 1} 段 · 段内偏移 [{quote.citation.start}, {quote.citation.end})
                  </p>}
                </div>)}
            </div>
          }
        }
      })}
      {conversation && turn.status === 'COMPLETE' &&
        <Feedback generation={identity.generation} conversation={conversation} turn={turn.id} />}
      {turn.status === 'RUNNING' && <p role="status">正在查找手册…</p>}
      {turn.status === 'STOPPED' && <p role="status">已停止，仅保留本轮已核实的依据。</p>}
      {turn.status === 'INTERRUPTED' && <p role="alert">回答已中断，仅显示已保存的依据。</p>}
    </article>
  )
}

type Choice = { ids: string[] | 'all'; versions: Record<string, number> }
type Submission = { question: string; detail?: string; versions: Choice['versions']; retryOf?: string }
type Queued = { blocked?: boolean; after: string; status: 'STOPPED' | 'COMPLETE'; input: Submission }
function sameSubmission(turn: Turn, input: Submission) {
  const selected = turn.events.find(event => event.type === 'scope')?.scope
  if (!selected || turn.question !== input.question) return false
  const versions = new Map(selected.map(item => [item.id, item.version ?? 1]))
  const expected = Object.entries(input.versions)
  return expected.length === versions.size && expected.every(([id, version]) => versions.get(id) === version)
}

export type Draft = { afterTurn?: string; versions?: Choice['versions']; busy?: boolean; text: string; detail?: string; choice?: Choice; queued?: Queued }
type Assistant = {
  draft?: Draft
  resumeDraft?: () => void
  save?: (value: Draft) => void
  host: HTMLElement | null
  conversation?: string
  manual?: { id: string; version: number }
  remember: (id?: string) => void
}

export function PersonalHistory({ identity, assistant, initial }: { identity: Identity; assistant?: Assistant; initial?: string }) {
  const [id, select] = useState(assistant?.conversation ?? initial)
  const [text, type] = useState(assistant?.draft?.text ?? '')
  const [detail, setDetail] = useState(assistant?.draft?.detail ?? '')
  const [choice, setChoice] = useState<Choice | undefined>(() => {
    const manual = assistant?.manual
    return assistant?.draft ? assistant.draft.choice : manual
      ? { ids: [manual.id], versions: { [manual.id]: manual.version } } : undefined
  })
  const page = assistant?.manual
  useLayoutEffect(() => {
    if (page && !id && !text && !choice)
      setChoice({ ids: [page.id], versions: { [page.id]: page.version } })
  }, [page, id, text, choice])
  const selection = choice?.ids
  const [pending, show] = useState<Turn>()
  const [error, fail] = useState('')
  const controller = useRef<AbortController | null>(null)
  const stopping = useRef<AbortController | null>(null)
  const [savingStop, setSavingStop] = useState(false)
  const resume = useResume()
  const [favorites, filterFavorites] = useState(!assistant && !!resume?.filtered)
  const [queued, queue] = useState<Queued | undefined>(assistant?.draft?.queued)
  const [disconnected, setDisconnected] = useState(false)
  useEffect(() => () => {
    controller.current?.abort()
    stopping.current?.abort()
  }, [])
  const client = useQueryClient()
  const refreshLibrary = () => client.invalidateQueries({
    queryKey: [identity.generation, 'me', 'manuals'], exact: true,
  })
  const manuals = usePersonal<Manual[]>(identity, 'manuals', !assistant || !!assistant.host)
  const entries = usePersonal<Entry[]>(identity, 'conversations', true, () => true)
  const history = usePersonal<Turn[]>(identity, 'conversations/' + (id ?? ''), !!id,
    turns => turns.at(-1)?.status === 'RUNNING')
  const turns = history.isError ? [] : history.data ?? []
  const last = turns.at(-1)
  const active = pending ?? last
  const scope = active?.events.find(event => event.type === 'scope') ?? last?.events.find(event => event.type === 'scope')
  const accepted = active && active.id !== 'live'

  const chosen = selection ?? scope?.scope.map(m => m.id) ?? []
  const available = manuals.isError ? [] : manuals.data?.filter(m => m.latestAvailableVersion) ?? []
  const busy = !!pending || last?.status === 'RUNNING'
  const ready = chosen === 'all' ? available.length > 0
    : chosen.length > 0 && chosen.every(key => available.some(m => m.id === key))
  const versions = choice?.versions ?? Object.fromEntries(scope?.scope.map(m => [m.id, m.version ?? 1]) ?? [])
  useLayoutEffect(() => {
    assistant?.save?.({ text, detail, choice, queued, versions, busy, afterTurn: last?.id })
  }, [assistant, text, detail, choice, queued, versions, busy, last?.id])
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
  function addPage(fresh = false) {
    if (!page) return
    const ids = fresh || chosen === 'all' ? [] : chosen
    setChoice({ ids: [...ids, page.id], versions: { ...(fresh ? {} : versions), [page.id]: page.version } })
  }
  const changed = !manuals.isPending && differs(available)
  const canAsk = !busy && !savingStop && !queued && !changed && ready && !!text.trim() && (!id || !!last)
  const canReplace = !!accepted && !savingStop && !queued && !changed && ready
  const [editingAfter, editAfter] = useState<string>()
  const restored = !!assistant && !pending && last?.status === 'RUNNING' && editingAfter !== last.id
  const editing = restored || (!!pending && !accepted)
  const retryable = !!last && ['INTERRUPTED', 'FAILED', 'STOPPED'].includes(last.status)

  function open(key?: string) {
    setDisconnected(false)
    queue(undefined)
    assistant?.remember(key)
    select(key)
    setDetail('')
    choose(undefined)
    type('')
    fail('')
  }

  const focused = scope?.conversationId ?? id
  const listed = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    if (!id || !entries.data) return
    if (entries.data.some(entry => entry.id === id)) listed.current = id
    else if (listed.current === id || history.error instanceof RequestError && history.error.status === 404) {
      controller.current?.abort()
      stopping.current?.abort()
      show(undefined)
      setSavingStop(false)
      open()
    }
  }, [id, entries.data, history.error])
  useRemoval(ids => {
    if (focused && ids.includes(focused)) {
      controller.current?.abort()
      stopping.current?.abort()
      setSavingStop(false)
      show(undefined)
      open()
    }
    void entries.refetch()
  })

  function retainQuestion(item: Queued) {
    // Keep a separate draft intact if the user started typing while this question was queued.
    if (text) queue({ ...item, blocked: true })
    else {
      type(item.input.question)
      setDetail(item.input.detail ?? '')
      queue(undefined)
    }
  }

  async function send(input?: Submission) {
    if ((!input && !canAsk) || controller.current || stopping.current) return
    const abort = new AbortController()
    controller.current = abort
    const question = input?.question ?? text.trim()
    const snapshot = input?.versions ?? versions
    let conversationId: string | undefined
    let finished = false
    fail('')
    setDisconnected(false)
    show({ id: 'live', question, status: 'RUNNING', events: [] })
    try {
      const current = await manuals.refetch()
      if (abort.signal.aborted) return
      if (current.isError || !current.data || !Object.keys(snapshot).length ||
        Object.entries(snapshot).some(([key, number]) =>
          current.data.find(m => m.id === key)?.latestAvailableVersion?.number !== number)) {
        fail('请重新核对手册和版本。')
        if (!current.isError) await refreshLibrary()
        return
      }
      const override = input && input === queued?.input ? input.detail : detail
      await ask(identity.generation, { question, detail: override || undefined, conversationId: id, all: false,
        manualIds: Object.keys(snapshot), versions: snapshot, retryOf: input?.retryOf, afterTurn: last?.id }, abort.signal, event => {
        if (abort.signal.aborted) return
        if (event.type === 'scope') {
          conversationId = event.conversationId
          if (input && input === queued?.input) queue(undefined)
          else setDetail('')
          if (!input) type('')
          assistant?.remember(conversationId)
        }
        if (event.type === 'complete' || event.type === 'error') finished = true
        show(previous => previous && { ...previous, id: event.turnId ?? previous.id, events: [...previous.events, event] })
      })
      if (!finished || !conversationId) throw new Error('未收到完成事件')
    } catch (e) {
      if (abort.signal.aborted) return
      if (conversationId) setDisconnected(true)
      else if (e instanceof RequestError && e.status === 409) {
        fail(queued && input === queued.input
          ? '手册或会话状态已变化，排队问题未发送。'
          : '手册或会话状态已变化，请核对版本和会话后再发送。')
        await Promise.all([manuals.refetch(), refreshLibrary(), id && history.refetch()])
      } else fail('回答未完成，请从历史核实结果后再试。')
    } finally {
      if (!abort.signal.aborted) {
        if (conversationId) {
          if (conversationId === id) await history.refetch()
          else select(conversationId)
        }
        if (!conversationId && queued && input === queued.input) retainQuestion(queued)
        void entries.refetch()
        show(undefined)
      }
      if (controller.current === abort) controller.current = null
    }
  }

  function stage(status: Queued['status']) {
    if (!active || !canReplace) return
    queue({ after: active.id, status, input: { question: text.trim() || active.question, detail, versions } })
    setDetail('')
    type('')
  }

  async function stop(regenerate = false) {
    const conversation = scope?.conversationId ?? id
    if (!accepted || !conversation || stopping.current) return
    const abort = new AbortController()
    stopping.current = abort
    setSavingStop(true)
    try {
      await stopAnswer(identity.generation, conversation, active.id, abort.signal)
      if (abort.signal.aborted) return
      controller.current?.abort()
      controller.current = null
      if (regenerate) stage('STOPPED')
      else queue(undefined)
      if (conversation === id) await history.refetch()
      else select(conversation)
      if (!assistant) void entries.refetch()
      show(undefined)
      setDisconnected(false)
      fail('')
    } catch {
      if (!abort.signal.aborted) {
        fail('停止未确认，请核对会话状态。')
        if (id) void history.refetch()
      }
    } finally {
      stopping.current = null
      setSavingStop(false)
    }
  }

  // One confirmed follow-up at a time. Never submit a queue against a different turn or after an interruption.
  useEffect(() => {
    if (!queued || queued.blocked || pending || savingStop || !last || last.status === 'RUNNING') return
    // Keep the queue across remounts until the server acknowledges a scope event.
    if (last.id === queued.after && last.status === queued.status) void send(queued.input)
    else if (turns.at(-2)?.id === queued.after && sameSubmission(last, queued.input)) queue(undefined)
    else {
      retainQuestion(queued)
      fail('上轮未按预期结束，排队问题未发送。')
    }
  }, [queued, pending, savingStop, last])

  if (assistant && !assistant.host) return null
  const content = (
    <div className={assistant ? 'mx-auto max-w-3xl' : "grid gap-6 lg:grid-cols-[220px_minmax(0,1fr)]"}>
      {!assistant && <section aria-label="个人问答历史" className="min-w-0">
        <Button variant="outline" className="w-full" disabled={!!pending || !!queued || savingStop} onClick={() => open()}><Plus size={16} />新对话</Button>
        <h2 className="mt-5 mb-2 font-medium">历史问答</h2>
        {entries.isError ? <p role="alert">无法获取会话</p>
          : <Organization favorites={favorites} filterFavorites={filterFavorites} identity={identity} entries={entries.data ?? []} selected={id}
            disabled={!!pending || !!queued || savingStop} open={open} />}
        {!entries.isError && !entries.data?.length && !entries.isPending && <p className="text-sm text-muted">暂无历史问答</p>}
      </section>}
      <div className={assistant ? 'min-w-0 p-4' : 'min-w-0 rounded-xl border p-4 sm:p-6'}>
        {assistant && <Button variant="outline" size="sm" disabled={busy || !!queued || !!text} onClick={() => open()}>新对话</Button>}
        {assistant?.resumeDraft && <Button variant="link" size="sm" disabled={busy || !!queued}
          onClick={assistant.resumeDraft}>切回原草稿</Button>}
        {assistant && <HistoryPicker identity={identity} entries={entries.isError ? [] : entries.data ?? []}
          disabled={busy || !!queued || savingStop || !!text} open={open} />}
        {focused && <Privacy key={focused} id={focused} identity={identity}
          summary={turns.length ? personalSummary(turns) : undefined} />}
        {page && !busy && !queued && chosen !== 'all' && !chosen.includes(page.id) && (
          <div className="mt-3 flex flex-wrap gap-1 text-sm">
            <p className="w-full">当前页面尚未加入，原范围保持不变。</p>
            <Button size="sm" variant="outline" onClick={() => addPage()}>加入当前页面</Button>
            <Button size="sm" variant="outline" disabled={!chosen.length} onClick={() => {
              addPage()
              type(value => value || '对比两份手册中的')
            }}>对比</Button>
            <Button size="sm" variant="outline" onClick={() => {
              open()
              addPage(true)
            }}>新开会话</Button>
          </div>
        )}
        <section aria-label={assistant ? '助手会话' : '当前会话'} aria-live="polite" className="max-h-[46dvh] overflow-y-auto">
          {id && turns.length > 0 && <Remember generation={identity.generation} kind="conversation" id={id} filtered={favorites} />}
          {id && history.isPending && <p role="status">正在读取会话…</p>}
          {id && history.isError && <p role="alert">无法读取此会话。</p>}
          {turns.filter(turn => turn.id !== pending?.id).map(turn => <Answer key={turn.id} turn={turn} identity={identity} conversation={id} />)}
          {pending && <Answer turn={pending} identity={identity} />}
        </section>
        {disconnected && busy && <p role="status">连接断线，正在从历史回读本轮进度。</p>}
        {busy && accepted && <div className="mt-2 flex flex-wrap gap-2">
          <Button variant="outline" disabled={savingStop} onClick={() => void stop()}>停止回答</Button>
          {restored && <Button variant="link" onClick={() => editAfter(last.id)}>编辑下一条草稿</Button>}
          <span className="text-sm text-muted">可先留草稿，离开页面不会停止本轮。</span>
        </div>}
        {queued && <p role="status" className="mt-2">{queued.blocked ? '未发送' : '已排队'} · {queued.input.question}
          {queued.blocked && <Button variant="link" disabled={!!text} onClick={() => retainQuestion(queued)}>恢复到空白草稿</Button>}
          <Button variant="link" disabled={!!pending && !accepted} onClick={() => queue(undefined)}>
            {queued.blocked ? '丢弃未发问题' : '取消排队'}</Button></p>}
        {!busy && retryable && scope && <Button variant="outline" disabled={savingStop || !!queued}
          onClick={() => void send({ question: last.question, retryOf: last.id,
            versions: Object.fromEntries(scope.scope.map(m => [m.id, m.version ?? 1])) })}>按原范围重试</Button>}
        <fieldset disabled={editing || savingStop} className="my-4 grid gap-2 text-sm">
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
          <DetailSelect identity={identity} value={detail} change={setDetail} disabled={editing || savingStop} />
          <textarea autoComplete="off" aria-label={assistant ? '向助手提问' : '你的问题'} className="min-h-24 w-full rounded-lg border bg-background p-3"
            placeholder="根据所选手册提问…" maxLength={500} value={text} disabled={editing || savingStop} onChange={e => type(e.target.value)} />
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted">使用当前可提问版本 · {text.length}/500</span>
            {busy && <>
              <Button type="button" variant="outline" disabled={!canReplace || !text.trim()}
                onClick={() => stage('COMPLETE')}>排队发送</Button>
              <Button type="button" variant="outline" disabled={!canReplace}
                onClick={() => void stop(true)}>停止并重新生成</Button>
            </>}
            {!busy && last && <Button type="button" variant="outline" disabled={!canReplace}
              onClick={() => {
                if (text.trim()) void send()
                else void send({ question: last.question, versions })
              }}>按当前条件重新生成</Button>}
            <Button disabled={!canAsk}><ArrowUp size={16} />发送问题</Button>
          </div>
        </form>
        {error && <p role="alert">{error}</p>}
      </div>
    </div>
  )
  return assistant?.host ? createPortal(content, assistant.host) : content
}
