import { Remember, useResume } from '@/app/Recent'
import { Answer, AnswerReport, type Citation, type Report, type Source as ReportSource } from './Answer'
import { DetailSelect, detailLabel, type Detail } from './Detail'
import { ConfirmDepth, Depth, type Estimate } from './Depth'
import { Materials, type Selection } from './Materials'
import { Knowledge } from './Knowledge'
import { Feedback } from './Feedback'
import { Organization } from './Organization'
import { HistoryPicker, Privacy, useRemoval } from './Privacy'
import { createPortal } from 'react-dom'
import { usePageContext, type ProjectAssistant, type PageRef, type ProjectQueue, type QuestionBody } from './ContextPanel'
import { useLayoutEffect, useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { History, Plus, Send } from 'lucide-react'
import { RequestError, type Identity, type Project } from '@/transport/api'
import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'

type Props = { identity: Identity; project: Project; initial?: string; assistant?: ProjectAssistant }
type Entry = { id: string; question: string }
type Chat = Entry & {
  scope: string; detail?: Detail; depth?: string; selection?: Selection; answer: string; pages?: PageRef[]; previousId?: string
  citations?: Citation[]
  run?: { checkpoint?: string; status: string; reason: string; pending: string; completed: string[]; calls: number; waitMs: number }
  deliverySources?: ReportSource[]; reports?: Report[]
}
type Listing = { repositories: { id: number; path: string }[]; partial: boolean }
type Result = { id: string | null; run?: Chat['run']; candidates?: { repositoryId: number }[] }

async function request({ identity, project }: Props, path: string, signal: AbortSignal, data?: unknown) {
  const headers = new Headers({ 'X-Session-Generation': identity.generation })
  if (data) headers.set('Content-Type', 'application/json')
  const response = await fetch('/api/projects/' + encodeURIComponent(project.id) + path, {
    method: data ? 'POST' : 'GET', headers, signal, cache: 'no-store', redirect: 'error', mode: 'same-origin',
    body: data ? JSON.stringify(data) : undefined,
  })
  if (!response.ok) throw new RequestError(response.status)
  return response
}

function active(chat?: Chat) {
  return chat?.run?.status === 'running' || chat?.run?.status === 'waiting'
}

function summarize(chat: Chat) {
  const supported = chat.citations?.length || chat.deliverySources?.length
  return {
    decision: supported && !active(chat) ? chat.answer : '',
    limits: chat.scope,
    versions: [...(chat.pages ?? []).map(p => 'V' + p.version),
      ...(chat.citations ?? []).map(c => c.path + ' · ' + c.sha),
      ...(chat.deliverySources?.length ? chat.answer.match(/\b[a-f0-9]{40,64}\b/g) ?? [] : [])].join('、'),
    gaps: active(chat) || !supported || /未知|无法|未覆盖|未找到|缺少|待确认|待核实/.test(chat.answer) ? chat.question : '',
  }
}

function useRead<T>(props: Props, path?: string, live?: (data: T) => boolean, parse?: (r: Response) => Promise<T>) {
  const { identity, project } = props
  const query = useQuery<T>({
    queryKey: [props.assistant ? 'assistant-history' : 'project-history', identity.account, identity.generation, project.id, path],
    enabled: !!path, gcTime: 0, retry: false,
    // History and finished answers are re-authorized periodically. Running chats use the subscription below.
    refetchInterval: query => query.state.data && live?.(query.state.data) ? false : 5000,
    queryFn: async ({ signal }) => {
      const response = await request(props, path!, signal)
      return parse ? parse(response) : response.json()
    },
  })
  return { ...query, data: query.isError ? undefined : query.data }
}

export function ProjectHistory(props: Props) {
  const { identity, project } = props
  if (!project.accepted) return null
  if (props.assistant) return <VerifiedAssistant key={project.id} {...props} assistant={props.assistant} />
  return <Workspace key={JSON.stringify([identity.account, identity.generation, project.id])} {...props} />
}

const historyPath = (offset: number) => '/conversations?history=true' + (offset ? '&offset=' + offset : '')
async function parseHistory(response: Response) {
  const entries: Entry[] = await response.json()
  const next = Number(response.headers.get('X-History-Next'))
  return { entries, next }
}

function useHistory(props: Props, offset = 0) {
  return useRead(props, historyPath(offset), undefined, parseHistory)
}

// Only title search and favorites need older pages. Never put the user's search text in a URL.
async function allTitles(props: Props, signal: AbortSignal) {
  const rows = new Map<string, Entry>()
  let offset = 0
  for (;;) {
    const { entries, next } = await parseHistory(await request(props, historyPath(offset), signal))
    for (const entry of entries) rows.set(entry.id, entry)
    if (!next) return Array.from(rows.values())
    if (next !== offset + entries.length || next <= offset) throw new Error('历史分页无效')
    offset = next
  }
}

function VerifiedAssistant(props: Props & { assistant: ProjectAssistant }) {
  const { project, assistant } = props
  const history = useHistory(props)
  const listing = useRead<Listing>(props, '/repositories')
  const { host } = assistant
  const latest = useRef(assistant.draft)
  const draft = latest.current
  const entries = history.data?.entries.filter(entry => entry.question !== '所选资料不可读')
  const offPage = entries && draft?.selected && !history.data?.entries.some(item => item.id === draft.selected)
    ? draft.selected : undefined
  const checked = useRead<Chat>(props, offPage && '/conversations/' + encodeURIComponent(offPage), active)
  const access = JSON.stringify(listing.data?.repositories.map(r => r.id).sort())
  const revoked = draft && (draft.access && draft.access !== access ||
    draft.selected && (offPage ? checked.isError || checked.data?.question === '所选资料不可读'
      : !entries?.some(item => item.id === draft.selected)))
  const invalid = history.isError || listing.isError
  const ready = !!entries && !!listing.data && (!offPage || !checked.isPending)
  useLayoutEffect(() => {
    if (invalid || ready && revoked) {
      latest.current = { revision: project.membershipRevision }
      assistant.save(latest.current)
      assistant.remember()
    }
  }, [invalid, ready, revoked, project, assistant])
  if (!ready) return host && createPortal(invalid
    ? <p className="p-4" role="alert">暂时无法核实项目会话和仓库权限。</p>
    : <p className="p-4" role="status">正在核实项目会话和仓库权限…</p>, host)
  const safe = revoked ? undefined : draft
  const selected = safe?.fresh ? undefined : safe?.selected ?? entries[0]?.id
  return <Workspace key={JSON.stringify([access, revoked || false, history.data?.entries.filter(e => e.question === '所选资料不可读').map(e => e.id)])}
    {...props} assistant={{ ...assistant, save: value => { latest.current = value; assistant.save(value) }, draft: { ...safe, selected, revision: project.membershipRevision, access } }} />
}

function Workspace(props: Props) {
  const [offset, setOffset] = useState(0)
  const history = useHistory(props, offset)
  const paging = history.data && (offset || history.data.next) ? {
    offset, next: history.data.next, go: setOffset,
    load: (signal: AbortSignal) => allTitles(props, signal),
  } : undefined
  function newest() {
    if (offset) setOffset(0)
    else void history.refetch()
  }
  const listing = useRead<Listing>(props, '/repositories')
  const { assistant } = props
  const [selected, select] = useState<string | undefined>(assistant?.draft?.selected ?? props.initial)
  const chat = useRead<Chat>(props, selected && '/conversations/' + encodeURIComponent(selected), active)
  const [repository, setRepository] = useState(assistant?.draft?.fields?.repository ?? '')
  const [estimate, setEstimate] = useState<Estimate>()
  const filters = useRef<HTMLDetailsElement>(null)
  const [choices, setChoices] = useState<number[]>([])
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const visit = useResume()
  const [favorites, filterFavorites] = useState(!assistant && !!visit?.filtered)
  const [queued, queue] = useState<ProjectQueue | undefined>(assistant?.draft?.queued)
  const [connection, setConnection] = useState<'live' | 'polling' | 'lost'>('live')
  const [subscription, restart] = useState(0)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])

  const entries = history.data?.entries ?? []
  const sources = listing.data?.repositories ?? []
  const unavailable = !!repository && repository !== '0' && !sources.some(r => String(r.id) === repository)
  const candidates = sources.filter(repo => choices.includes(repo.id))
  const current = history.isError || chat.data?.question === '所选资料不可读' || entries.some(e => e.id === selected && e.question === '所选资料不可读')
    ? undefined : chat.data
  const context = usePageContext(assistant, props.project.id, selected, current?.pages, sources, () => open(), queued)
  useLayoutEffect(() => {
    if (assistant && current && current.question !== '所选资料不可读') assistant.remember(current.id)
  }, [assistant, current])
  const requested = context.materials ?? current?.selection
  const revoked = requested && (listing.data || listing.isError) &&
    requested.merges.some(m => !sources.some(r => r.id === m.repositoryId))
  const selection = revoked ? { mode: requested.mode, pages: [], merges: [] } : requested
  const [formRevision, resetForm] = useState(0)
  useLayoutEffect(() => {
    if (!revoked || !requested) return
    pending.current?.abort()
    queue(undefined)
    setEstimate(undefined)
    context.clear()
    context.setMaterials({ mode: requested.mode, pages: [], merges: [] })
    setChoices([])
    setRepository('')
    resetForm(n => n + 1)
    setError('选材权限已变化，请重新选择资料。')
  }, [revoked])
  const run = current?.run
  const busy = active(current)
  const version = busy && run ? [run.status, run.completed.length, run.calls].join('-') : undefined
  const { identity, project } = props
  const refresh = chat.refetch
  useEffect(() => {
    setConnection('live')
    if (!selected || !busy || !version) return
    const controller = new AbortController()
    const { signal } = controller
    const path = '/conversations/' + encodeURIComponent(selected) + '/events'
    let timer: number | undefined
    async function reconcile() {
      if (signal.aborted) return false
      const result = await refresh({ cancelRefetch: false })
      return !signal.aborted && !result.isError && active(result.data)
    }
    async function watch(first: string) {
      try {
        await watchProgress({ identity, project }, path, first, signal, reconcile)
      } catch { /* A disconnect is never a request to restart the investigation. */ }
      if (signal.aborted || !await reconcile()) return
      setConnection('polling')
      for (let attempt = 0; attempt < 12; attempt++) {
        await new Promise<void>(resolve => { timer = window.setTimeout(resolve, Math.min(5000, 1000 * 2 ** attempt)) })
        if (!await reconcile()) return
      }
      if (!signal.aborted) setConnection('lost')
    }
    void watch(version)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [selected, busy, identity.generation, identity.account, project.id, refresh, subscription])

  async function submit(path: string, body: object, onResult: (result: Result) => void) {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setError('')
    setSending(true)
    try {
      const response = await request(props, path, controller.signal, body)
      const result: Result = await response.json()
      if (!controller.signal.aborted) onResult(result)
    } catch (error) {
      if (!controller.signal.aborted) {
        const unsupported = path.startsWith('/questions/selected') && error instanceof RequestError &&
          [400, 403, 404, 405, 409, 415].includes(error.status)
        setError(unsupported ? '选材无效、范围冲突或当前服务不支持选材。已停止，请核对版本、权限或新开会话。'
          : '提交未确认，请检查历史、问题范围和项目权限。')
        void history.refetch()
        if (selected) void refresh()
      }
    } finally {
      pending.current = null
      setSending(false)
    }
  }

  function decision(id: string, question: string, range: string, budget?: string, resume = false) {
    const path = '/conversations/' + encodeURIComponent(id)
    function show() {
      setEstimate(undefined)
      if (id === selected) void refresh()
      else open(id)
      newest()
    }
    setEstimate({ question, range, budget, resume,
      later: show,
      cancel: () => void submit(path + '/stop', {}, () => {
        void history.refetch()
        if (id === selected) void refresh()
      }),
      submit: depth => {
        setEstimate(undefined)
        void submit(path + '/resume', { confirmed: true, depth, checkpoint: resume ? run?.checkpoint : undefined }, show)
      },
    })
  }

  function resume() {
    if (!selected || !current) return
    if (current.depth === 'deep') return decision(selected, current.question, current.scope,
      run?.status === 'paused' ? run.reason + '。已发出的请求可能已计费，继续将使用剩余检查点并可能产生新费用。' : run?.reason,
      run?.status === 'paused')
    void submit('/conversations/' + encodeURIComponent(selected) + '/resume', {}, () => void refresh())
  }

  function open(id?: string) {
    setEstimate(undefined)
    context.clear()
    assistant?.remember(id)
    queue(undefined)
    setChoices([])
    setRepository('')
    setError('')
    select(id)
  }

  useRemoval(ids => {
    if (selected && ids.includes(selected)) {
      pending.current?.abort()
      open()
    }
    void history.refetch()
  })
  useLayoutEffect(() => {
    if (selected && chat.error instanceof RequestError && chat.error.status === 404) open()
  }, [selected, chat.error])

  function send(form: HTMLFormElement, repositoryId?: number, action: 'send' | 'queue' | 'regenerate' = 'send') {
    if (pending.current || queued || unavailable || (busy && action === 'send')) return
    if (action !== 'regenerate' && !form.reportValidity()) return
    if (action === 'regenerate' && !form.checkValidity() && form.querySelector('textarea')?.value) return
    const data = new FormData(form)
    const field = (key: string) => String(data.get(key) ?? '').trim()
    const input = field('question') || (action === 'regenerate' ? current?.question : '')
    if (!input || input === '所选资料不可读') return
    const scope = {
      repositoryId: repositoryId ?? (field('repository') ? Number(field('repository')) : null),
      branch: field('branch'), business: field('business'),
      mr: Number(field('mr')) || null, issue: Number(field('issue')) || null,
    }
    if (selection && !selection.pages.length && !selection.merges.length)
      return setError('请至少选择一项有效资料，或新开会话。')
    if (selection && (scope.repositoryId !== null || scope.mr || scope.issue || scope.branch || scope.business))
      return setError('所选资料与其他范围限制冲突，请先核对。')
    const resolved = selection ? { scope: { ...scope, mode: selection.mode,
      references: [...selection.merges, ...selection.pages.map(({ document, version }) => ({ document, version }))] } } : context.resolve(scope, input)
    if ('error' in resolved) return setError(resolved.error!)
    const question = (!selection && context.compare ? '对比：' : '') + input
    if (question.length > 500) return setError('请缩短问题后再试。')
    const body = {
      question, conversationId: selected ?? null, asOf: field('asOf'), detail: field('detail') || undefined,
      scope: Object.values(resolved.scope).some(value => value !== '' && value !== null) ? resolved.scope : null,
    }
    function dispatch(depth: string) {
      setEstimate(undefined)
      const request = { ...body, ...(depth === 'auto' ? {} : { depth }), ...(depth === 'deep' ? { confirmed: true } : {}) }
      if (busy && selected) {
        if (action === 'queue') queue({ after: selected, status: 'complete', body: request })
        else stop(request)
      } else ask(request)
    }
    const depth = field('depth')
    const s = body.scope
    if (depth === 'deep' || depth === 'auto' && (s?.issue || /#\d/.test(question)) &&
      (s?.mr || /!\d/.test(question)) && /交付|测试|验收/.test(question)) {
      const range = [s?.repositoryId === 0 ? '本地资料' : sources.find(r => r.id === s?.repositoryId)?.path,
        s?.issue && '#' + s.issue, s?.mr && '!' + s.mr, s?.branch, s?.business, body.asOf,
        selection && (selection.mode === 'strict' ? '仅选材' : '优先选材'),
        ...selection?.merges.map(m => m.repositoryId + ' !' + m.mr + ' · ' + m.sha) ?? [],
        ...selection?.pages.map(p => p.document + ' V' + p.version) ?? [],
        !selection && current?.scope].filter(Boolean).join(' · ') || '本项目可读资料'
      if (busy) return setEstimate({ question, range, submit: dispatch })
      void submit('/questions/prepare', { ...body, depth: 'deep' }, result => {
        if (result.candidates?.length) {
          setChoices(result.candidates.map(r => r.repositoryId))
          void listing.refetch()
        } else if (result.id && result.run?.status === 'confirmation')
          decision(result.id, question, range, result.run.reason)
        else setError('未保存确认点，请查看历史后再试。')
      })
      return
    }
    dispatch(depth)
  }

  function stop(next?: QuestionBody) {
    if (!selected) return
    void submit('/conversations/' + encodeURIComponent(selected) + '/stop', {}, () => {
      queue(next ? { after: selected, status: 'stopped', body: next } : undefined)
      void refresh()
    })
  }

  function retry() {
    if (!selected) return
    const again = (confirmed: boolean) => void submit('/conversations/' + encodeURIComponent(selected) + '/retry',
      { confirmed }, result => {
        if (result.id) open(result.id)
        newest()
      })
    if (current?.depth !== 'deep') return again(false)
    setEstimate({ question: current.question, range: current.scope, submit: depth => {
      setEstimate(undefined)
      if (depth === 'deep') again(true)
      else {
        const request = { question: current.question, depth, asOf: '', scope: null, conversationId: selected }
        ask(request)
      }
    } })
  }

  useEffect(() => {
    if (!queued || busy || sending || chat.isPending || listing.isPending) return
    queue(undefined)
    if (selected === queued.after && run?.status === queued.status && !unavailable && current?.question !== '所选资料不可读')
      ask(queued.body)
    else setError('上轮状态或范围发生变化，排队问题未发送。请重新核对。')
  }, [queued, busy, sending, chat.isPending, listing.isPending, selected, run?.status, unavailable, current])

  function ask(body: QuestionBody) {
    void submit(body.scope?.mode ? '/questions/selected?background=true' : '/questions?background=true', body, result => {
      if (result.candidates?.length) {
        setChoices(result.candidates.map(r => r.repositoryId))
        void listing.refetch()
      } else if (result.id) {
        open(result.id)
        if (selection && body.scope?.mode === selection.mode) context.setMaterials(selection)
        newest()
      } else setError('未获取到会话，请查看历史后重试。')
    })
  }

  if (assistant && !assistant.host) return null
  const content = (
    <div className={assistant ? '@container mx-auto max-w-3xl space-y-3 p-4' : '@container grid min-w-0 gap-6 [overflow-wrap:anywhere] lg:grid-cols-[220px_minmax(0,1fr)]'}>
      {assistant ? <>
        <Button variant="outline" size="sm" disabled={sending || !!queued || !selected} onClick={() => open()}>新对话</Button>
        {assistant.resumeDraft && <Button variant="link" size="sm" disabled={sending || !!queued}
          onClick={assistant.resumeDraft}>切回原草稿</Button>}
        <HistoryPicker paging={paging} identity={identity} project={project.id} entries={entries.filter(item => item.question !== '所选资料不可读')}
          disabled={sending || !!queued || !!context.fields.question} open={open} />
        {!selection && !sending && !queued && context.controls}
      </> : <section aria-label="项目问答历史" className="min-w-0">
        <Button variant="outline" className="mb-5 w-full" disabled={sending || !!queued || !selected} onClick={() => open()}>
          <Plus size={16} />新对话
        </Button>
        <h2 className="mb-3 flex items-center gap-2 font-semibold"><History size={16} />项目问答历史</h2>
        {history.isPending ? <p role="status">正在读取…</p>
          : history.isError ? <p role="alert">暂时无法读取历史。</p>
          : !entries.length && <p className="text-muted">暂无历史问题。</p>}
        {!history.isError && <Organization paging={paging} favorites={favorites} filterFavorites={filterFavorites} identity={identity} project={project.id} entries={entries}
          selected={selected} disabled={sending || !!queued} open={open} />}
      </section>}
      <div className="min-w-0 space-y-4">
        {current && current.question !== '所选资料不可读' && <Remember generation={identity.generation}
          kind="conversation" project={project.id} id={current.id} filtered={favorites} />}
        {selected && chat.isPending && <p role="status">正在核对当前权限…</p>}
        {chat.isError && <p role="alert">暂时无法读取该会话，请核对所选资料、版本及权限。
          <Button variant="link" onClick={() => chat.refetch()}>重试</Button></p>}
        {current && !busy && current.question !== '所选资料不可读' && !!current.citations?.length &&
          <Knowledge key={JSON.stringify([current.id, current.citations.map(c => c.href)])}
            id={current.id} citations={current.citations} request={(path, signal, data) => request(props, path, signal, data)} />}
        {current && <Privacy key={'privacy-' + current.id} id={current.id} identity={identity} project={project.id}
          summary={current.question === '所选资料不可读' ? undefined : summarize(current)}
          earlier={selection || !current.previousId ? undefined : async signal => {
            const previous = []
            const seen = new Set([current.id])
            let id = current.previousId
            while (id && !seen.has(id) && previous.length < 20) {
              seen.add(id)
              const response = await request(props, '/conversations/' + encodeURIComponent(id), signal)
              const turn: Chat = await response.json()
              if (turn.question === '所选资料不可读') break
              previous.unshift(summarize(turn))
              id = turn.previousId
            }
            if (id) previous.unshift({ limits: '更早的问答未纳入摘要', versions: '', gaps: '', decision: '' })
            return previous
          }} />}
        {current && (
          <article aria-label="当前会话" aria-live="polite" className="space-y-3 rounded-xl border p-4">
            <h2 className="font-semibold">{current.question}</h2>
            <p className="text-xs text-muted">{detailLabel(current.detail)}</p>
            <p className="text-sm text-muted">本轮范围 · <span>{current.scope}</span></p>
            <Answer key={current.id} text={current.answer} detail={current.detail} citations={busy ? undefined : current.citations} />
            {run && run.status !== 'complete' && (
              <div role="status" className="space-y-2 rounded-lg bg-sidebar p-3 text-sm">
                <strong>{run.status === 'confirmation' ? '等待用户确认' : run.status === 'invalid' ? '需要重新核对'
                  : run.status === 'stopped' ? '已停止' : run.status === 'paused' ? '已暂停' : run.status === 'waiting' ? '等待处理' : '正在查证'}</strong>
                <p>{run.completed.join(' · ')}</p>
                {run.reason && <p>{run.reason}</p>}
                {run.pending && <p>待查事项 · {run.pending}</p>}
                {busy && connection === 'polling' && <p>进度连接中断，正在定时核对状态。</p>}
                {busy && connection === 'lost' && <p>已暂停自动核对。
                  <Button variant="link" onClick={() => { void refresh(); restart(n => n + 1) }}>重新连接</Button></p>}
                {busy && <Button variant="outline" disabled={sending} onClick={() => stop()}>停止回答</Button>}
                {run.status === 'stopped' && <Button disabled={sending || !!queued || current.question === '所选资料不可读'}
                  onClick={retry}>按原范围重试</Button>}
                {(run.status === 'paused' || run.status === 'confirmation') && <Button disabled={sending}
                  onClick={resume}>{current.depth === 'deep' ? '核对并继续' : '继续'}</Button>}
                {run.status === 'invalid' && <Button onClick={() => open()}>新开问答</Button>}
              </div>
            )}
            {!!current.citations?.length && (
              <details open className="text-sm [overflow-wrap:anywhere]">
                <summary className="cursor-pointer font-semibold">实际引用 · {current.citations.length}</summary>
                <ol aria-label="证据清单" className="mt-1 divide-y">
                  {current.citations.map(citation => (
                    <li key={citation.href} className="py-1">
                      <EvidenceLink {...props} chat={current} citation={citation} />
                        {(current.detail !== 'concise' || !current.answer.includes(citation.quote)) &&
                        <p className="px-3 pb-1 text-muted">{citation.quote}{citation.quote?.length === 160 && '…'}</p>}
                    </li>
                  ))}
                </ol>
              </details>
            )}
            {(!!current.deliverySources?.length || !!current.reports?.length) && (
              <AnswerReport key={current.id} detail={current.detail} reports={current.reports} sources={current.deliverySources ?? []} />
            )}
            {(!run || run.status === 'complete') && current.question !== '所选资料不可读' &&
              <Feedback key={'feedback-' + current.id} generation={identity.generation} turn={current.id}
                project={project.id} repositories={sources} />}
            {current.previousId && <Button variant="link" disabled={sending || !!queued}
              onClick={() => open(current.previousId)}>查看上一轮</Button>}
          </article>
        )}
        {estimate && <ConfirmDepth estimate={estimate} close={narrow => {
          estimate.cancel?.()
          setEstimate(undefined)
          if (narrow && filters.current) {
            filters.current.open = true
            filters.current.scrollIntoView?.({ block: 'center' })
          }
        }} />}
        {error && <p role="alert">{error}</p>}
        {queued && <p role="status">已排队，当前轮次结束后发送。
          <Button variant="link" onClick={() => queue(undefined)}>取消排队</Button></p>}
        {(!selected || current && run?.status !== 'paused' && run?.status !== 'confirmation' && run?.status !== 'invalid' && current.question !== '所选资料不可读') && (
          <form key={JSON.stringify([selected, formRevision])} className="rounded-xl border bg-background p-4"
            onChange={event => { setChoices([]); context.capture(event.currentTarget) }}
            onSubmit={event => { event.preventDefault(); if (!choices.length) void send(event.currentTarget) }}>
            <fieldset disabled={sending || !!queued} className="min-w-0 space-y-3">
              <Materials page={context.attached} conversationId={selected} owner={[identity.account, identity.generation, project.id]} repositories={sources}
                value={selection} change={context.setMaterials} read={(path, signal) => request(props, path, signal)} />
              <div className="grid gap-3 @md:grid-cols-2">
                <label>问答仓库
                  <select name="repository" value={repository} onChange={e => setRepository(e.target.value)}
                    className="mt-2 block w-full rounded-lg border border-input bg-background p-2">
                    <option value="">{current ? '沿用上轮范围' : '自动定位'}</option>
                    <option value="0">仅本地资料</option>
                    {unavailable && <option value={repository} disabled>仓库不可读，请重新选择</option>}
                    {sources.map(repo => <option value={repo.id} key={repo.id}>{repo.path}</option>)}
                  </select>
                </label>
                <label>查询日期<input type="date" name="asOf" defaultValue={context.fields.asOf} /></label>
              </div>
              {(listing.isError || listing.data?.partial) &&
                <p className="text-sm text-muted">部分仓库暂不可读，仍可查询本地资料。</p>}
              <div className="flex flex-wrap items-center gap-3">
                <Depth initial={context.fields.depth} />
                <DetailSelect identity={identity} initial={context.fields.detail} />
              </div>
              <details ref={filters}>
                <summary className="cursor-pointer text-sm text-link">限定查证范围</summary>
                <div className="mt-2 grid gap-3 @md:grid-cols-2">
                  <label>分支<input name="branch" defaultValue={context.fields.branch} /></label>
                  <label>小业务<input name="business" defaultValue={context.fields.business} /></label>
                  <label>MR 编号<input type="number" min="1" name="mr" defaultValue={context.fields.mr} /></label>
                  <label>票据编号<input type="number" min="1" name="issue" defaultValue={context.fields.issue} /></label>
                </div>
              </details>
              <label className="block">你的问题
                <textarea required maxLength={500} name="question" rows={3} aria-label={assistant ? '向助手提问' : undefined}
                  defaultValue={context.fields.question}
                  placeholder={current ? '继续追问…' : '想核对什么？'}
                  className="mt-2 block w-full rounded-lg border border-input bg-background p-3" />
              </label>
              {choices.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <p role="status">{candidates.length ? '请先选择仓库' : '候选仓库不可读，请调整问题或范围。'}</p>
                  {candidates.map(repo =>
                    <Button key={repo.id} type="button" variant="outline" className="max-w-full"
                      onClick={event => void send(event.currentTarget.form!, repo.id)}>{repo.path}</Button>)}
                </div>
              )}
              {busy && <p className="text-sm text-muted">可先留草稿，离开不会停止本轮。排队期间请保留此会话。</p>}
              <div className="flex flex-wrap gap-2">
                {busy ? <Button type="button" disabled={unavailable}
                  onClick={e => send(e.currentTarget.form!, undefined, 'queue')}>排队发送</Button>
                  : <Button disabled={unavailable || !!choices.length} type="submit">
                    <Send size={16} />{sending ? '正在提交…' : '发送问题'}
                  </Button>}
                {current && <Button type="button" variant="outline"
                  disabled={unavailable || !!choices.length || current.question === '所选资料不可读'}
                  onClick={e => send(e.currentTarget.form!, undefined, 'regenerate')}>
                  {busy ? '停止并重新生成' : '按当前条件重新生成'}
                </Button>}
              </div>
            </fieldset>
          </form>
        )}
      </div>

    </div>
  )
  return assistant?.host ? createPortal(content, assistant.host) : content
}

type Document = {
  ref: { path: string; sha: string; repository: string; mr: number; kind: string; repositoryId?: number
    sourceNumber?: number; start?: number; end?: number; at?: string }
  fileUrl?: string
  heading?: string; text: string
  reviews: { actor: string; at: string; action: string; rules: string }[]
}
type Position = { paragraph: number; line: number }
type Evidence = { document: Document; history: Document[]; position?: Position }
const reviews: Record<string, string> = {
  approved: '整体获批', unapproved: '整体批准已撤回', approval: '个人批准', unapproval: '个人撤回',
  suggestion: '待审修改建议', adoption: '采纳理由', discussion: '讨论意见', hold: '暂缓通知',
  resume: '恢复通知', rules_met: '审批规则已满足', rules_pending: '审批规则尚未满足',
}

function Source({ document: { ref, text, fileUrl, heading, reviews: events }, position }: { document: Document; position?: Position }) {
  const remote = ref.kind === 'MERGE_REQUEST' || ref.kind === 'ISSUE'
  const line = ref.kind === 'MERGE_REQUEST' && position ? '#L' + position.line : ''
  return (
    <article className="mt-4 space-y-2 rounded-xl border p-4">
      <h3 className="font-semibold">{ref.path}</h3>
      <p className="text-sm text-muted">
        {ref.kind === 'PERSONAL' ? '个人资料' : ref.kind === 'SHARED' ? '项目共享' : ref.repository}
        {ref.repositoryId && ' · 仓库 ID ' + ref.repositoryId}
        {ref.kind === 'ISSUE' && ' · Issue #' + ref.sourceNumber}
        {ref.mr > 0 && ' · MR !' + ref.mr} · {ref.sha}
      </p>
      {ref.at && <p className="text-sm text-muted">版本时点 · {ref.at}</p>}
      {position && <p className="text-sm">
        第 {position.paragraph} 段 · 第 {position.line} 行 · 原文偏移 [{ref.start}, {ref.end})（UTF-16）
      </p>}
      {remote && fileUrl && /^https?:\/\//i.test(fileUrl) && (
        <a href={fileUrl + line} className="text-link underline" target="_blank" rel="noreferrer">
          在 GitLab 打开{line ? '该提交原文' : '来源'}
        </a>
      )}
      {heading && <p>{heading}</p>}
      <blockquote className="whitespace-pre-wrap leading-7">{text}</blockquote>
      {events.map((event, i) => (
        <p className="border-t pt-2 text-sm" key={i}>
          {event.at} · {event.actor || 'GitLab'} · {reviews[event.action] ?? event.action} {event.rules}
        </p>
      ))}
      {ref.kind === 'MERGE_REQUEST' && !events.length && <p className="text-sm text-muted">未查到该版本的可读审批记录。</p>}
    </article>
  )
}

function EvidenceLink(props: Props & { chat: Chat; citation: NonNullable<Chat['citations']>[number] }) {
  const { chat, citation } = props
  const digest = citation.href.split('/').at(-1)
  if (!digest || !/^[0-9a-f]{64}$/.test(digest)) return null
  const path = '/conversations/' + encodeURIComponent(chat.id) + '/evidence/' + digest
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="link" className="flex max-w-full text-left" title={citation.quote}>
          {citation.repository && citation.repository + ' · '}{citation.path} · {citation.sha.slice(0, 8)} {citation.label}
        </Button>
      </DialogTrigger>
      <DialogContent className="inset-y-0 right-0 max-h-dvh w-full max-w-2xl p-6 [overflow-wrap:anywhere]">
        <DialogTitle className="pr-10">原文及批准记录</DialogTitle>
        <ReadSource identity={props.identity} project={props.project} path={path} />
      </DialogContent>
    </Dialog>
  )
}

function ReadSource(props: Props & { path: string }) {
  const [expanded, expand] = useState(false)
  const source = useRead<Evidence>(props, props.path + (expanded ? '?expand=true' : ''))
  if (source.isError) return <p role="alert">暂时无法核实原文或当前权限。</p>
  if (!source.data) return <p role="status">正在核对原文…</p>
  return (
    <>
      <Source document={source.data.document} position={source.data.position} />
      {source.data.document.ref.kind === 'MERGE_REQUEST' && (
        <Button className="mt-4" variant="outline" onClick={() => expand(!expanded)}>
          {expanded ? '收起审批历史' : '展开审批历史'}
        </Button>
      )}
      {expanded && <h3 className="mt-3 font-semibold">当前可读的审批历史 · 不计入当时回答</h3>}
      {expanded && source.data.history.map((doc, i) => <Source key={i} document={doc} />)}
    </>
  )
}

// The stream is a hint only. Read progress and answers from the session-protected conversation.
async function watchProgress(props: Props, path: string, version: string, signal: AbortSignal, refresh: () => Promise<boolean>) {
  const seen = new Set([version])
  const response = await request(props, path, signal)
  const reader = response.body?.getReader()
  if (!reader) return
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      const events = buffer.split(/\r?\n\r?\n/)
      buffer = events.pop()!
      for (const event of events) {
        const id = event.match(/^id: *([^\r\n]+)/m)?.[1]
        if (id && !seen.has(id) && /^event: *progress$/m.test(event)) {
          seen.add(id)
          if (!await refresh()) return
        }
      }
    }
  } finally {
    await reader.cancel()
  }
}
