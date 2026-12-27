import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { History, Plus, Send } from 'lucide-react'
import { RequestError, type Identity, type Project } from '@/transport/api'
import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'

type Props = { identity: Identity; project: Project }
type Entry = { id: string; question: string }
type Chat = Entry & {
  scope: string; answer: string; previousId?: string
  citations?: { repository?: string; href: string; path: string; sha: string; label: string; quote: string }[]
  run?: { status: string; reason: string; pending: string; completed: string[]; calls: number; waitMs: number }
  deliverySources?: { url: string; quote: string; digest: string }[]
}
type Listing = { repositories: { id: number; path: string }[]; partial: boolean }
type Result = { id: string | null; candidates?: { repositoryId: number }[] }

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

function useRead<T>(props: Props, path?: string, parse?: (response: Response) => Promise<T>) {
  const { identity, project } = props
  const query = useQuery<T>({
    queryKey: ['project-history', identity.account, identity.generation, project.id, path],
    enabled: !!path, gcTime: 0, retry: false, refetchInterval: 5000,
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
  return <Workspace key={JSON.stringify([identity.account, identity.generation, project.id])} {...props} />
}

function Workspace(props: Props) {
  const [offset, setOffset] = useState(0)
  const history = useRead<{ entries: Entry[]; next: number }>(props,
    '/conversations?history=true' + (offset ? '&offset=' + offset : ''),
    async response => ({ entries: await response.json(), next: Number(response.headers.get('X-History-Next')) }))
  const listing = useRead<Listing>(props, '/repositories')
  const [selected, select] = useState<string>()
  const chat = useRead<Chat>(props, selected && '/conversations/' + encodeURIComponent(selected))
  const [repository, setRepository] = useState('')
  const [choices, setChoices] = useState<number[]>([])
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])

  const entries = history.data?.entries ?? []
  const sources = listing.data?.repositories ?? []
  const unavailable = !!repository && repository !== '0' && !sources.some(r => String(r.id) === repository)
  const candidates = sources.filter(repo => choices.includes(repo.id))
  const current = chat.data
  const run = current?.run
  const busy = run?.status === 'running' || run?.status === 'waiting'
  const version = busy ? [run.status, run.completed.length, run.calls].join('-') : undefined
  const { identity, project } = props
  const refresh = chat.refetch
  useEffect(() => {
    if (!selected || !version) return
    const controller = new AbortController()
    const path = '/conversations/' + encodeURIComponent(selected) + '/events'
    // The stream carries progress only. Reopen answers under current permissions, including after disconnects.
    const reload = () => { if (!controller.signal.aborted) void refresh() }
    void waitForChange({ identity, project }, path, version, controller.signal).then(reload, reload)
    return () => controller.abort()
  }, [selected, version, identity, project, refresh])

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
    } catch {
      if (!controller.signal.aborted) {
        setError('提交未确认，请检查历史、问题范围和项目权限。')
        void history.refetch()
        if (selected) void refresh()
      }
    } finally {
      pending.current = null
      setSending(false)
    }
  }

  function resume() {
    if (selected) void submit('/conversations/' + encodeURIComponent(selected) + '/resume', {}, () => void refresh())
  }

  function open(id?: string) {
    setChoices([])
    setRepository('')
    setError('')
    select(id)
  }

  function send(form: HTMLFormElement, repositoryId?: number) {
    if (pending.current || unavailable || !form.reportValidity()) return
    const data = new FormData(form)
    const field = (key: string) => String(data.get(key) ?? '').trim()
    if (!field('question')) return
    const scope = {
      repositoryId: repositoryId ?? (field('repository') ? Number(field('repository')) : null),
      branch: field('branch'), business: field('business'),
      mr: Number(field('mr')) || null, issue: Number(field('issue')) || null,
    }
    const body = {
      question: field('question'), conversationId: selected ?? null, asOf: field('asOf'),
      scope: Object.values(scope).some(value => value !== '' && value !== null) ? scope : null,
    }
    void submit('/questions?background=true', body, result => {
      if (result.candidates?.length) {
        setChoices(result.candidates.map(r => r.repositoryId))
        void listing.refetch()
      } else if (result.id) {
        open(result.id)
        setOffset(0)
        if (!offset) void history.refetch()
      } else setError('未获取到会话，请查看历史后重试。')
    })
  }

  return (
    <div className="grid min-w-0 gap-6 [overflow-wrap:anywhere] lg:grid-cols-[220px_minmax(0,1fr)]">
      <section aria-label="项目问答历史" className="min-w-0">
        <Button variant="outline" className="mb-5 w-full" disabled={sending || !selected} onClick={() => open()}>
          <Plus size={16} />新对话
        </Button>
        <h2 className="mb-3 flex items-center gap-2 font-semibold"><History size={16} />项目问答历史</h2>
        {history.isPending ? <p role="status">正在读取…</p>
          : history.isError ? <p role="alert">暂时无法读取历史。</p>
          : !entries.length && <p className="text-muted">暂无历史问题。</p>}
        <div className="grid max-h-48 gap-1 overflow-auto lg:max-h-[60vh]">
          {entries.map(item => <Button key={item.id} variant="ghost" disabled={sending}
            aria-current={item.id === selected} className="min-w-0 justify-start text-left aria-current:bg-tint aria-current:text-link"
            onClick={() => open(item.id)}>
            <span className="truncate">{item.question}</span>
          </Button>)}
        </div>
        <div className="flex gap-2">
          {offset > 0 && <Button variant="ghost" onClick={() => setOffset(Math.max(0, offset - 20))}>较新会话</Button>}
          {!!history.data?.next && <Button variant="ghost" onClick={() => setOffset(history.data!.next)}>较早会话</Button>}
        </div>
      </section>
      <div className="min-w-0 space-y-4">
        {selected && chat.isPending && <p role="status">正在核对当前权限…</p>}
        {chat.isError && <p role="alert">暂时无法读取该会话。
          <Button variant="link" onClick={() => chat.refetch()}>重试</Button></p>}
        {current && (
          <article aria-label="当前会话" aria-live="polite" className="space-y-3 rounded-xl border p-4">
            <h2 className="font-semibold">{current.question}</h2>
            <p className="text-sm text-muted">{current.scope}</p>
            <p className="whitespace-pre-wrap leading-7">{current.answer}</p>
            {run && run.status !== 'complete' && (
              <div role="status" className="space-y-2 rounded-lg bg-sidebar p-3 text-sm">
                <strong>{run.status === 'paused' ? '已暂停' : run.status === 'waiting' ? '等待处理' : '正在查证'}</strong>
                <p>{run.completed.join(' · ')}</p>
                {run.reason && <p>{run.reason}</p>}
                {run.pending && <p>待查事项 · {run.pending}</p>}
                {run.status === 'paused' && <Button disabled={sending} onClick={resume}>继续</Button>}
              </div>
            )}
            {current.citations?.map(citation => (
              <EvidenceLink key={citation.href} {...props} chat={current} citation={citation} />
            ))}
            {current.deliverySources?.map(source => (
              <p key={source.digest}>
                {/^https?:\/\//i.test(source.url)
                  ? <a className="text-link underline" target="_blank" rel="noreferrer" href={source.url}>{source.quote}</a>
                  : source.quote}
              </p>
            ))}
            {current.previousId && <Button variant="link" disabled={sending}
              onClick={() => open(current.previousId)}>查看上一轮</Button>}
          </article>
        )}
        {error && <p role="alert">{error}</p>}
        {(!selected || current && (!run || run.status === 'complete') && !current.scope.startsWith('交付任务') && !current.deliverySources?.length) && (
          <form key={selected ?? 'new'} className="rounded-xl border bg-background p-4"
            onChange={() => setChoices([])}
            onSubmit={event => { event.preventDefault(); if (!choices.length) void send(event.currentTarget) }}>
            <fieldset disabled={sending} className="min-w-0 space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <label>问答仓库
                  <select name="repository" value={repository} onChange={e => setRepository(e.target.value)}
                    className="mt-2 block w-full rounded-lg border border-input bg-background p-2">
                    <option value="">{current ? '沿用上轮范围' : '自动定位'}</option>
                    <option value="0">仅本地资料</option>
                    {unavailable && <option value={repository} disabled>仓库不可读，请重新选择</option>}
                    {sources.map(repo => <option value={repo.id} key={repo.id}>{repo.path}</option>)}
                  </select>
                </label>
                <label>查询日期<input type="date" name="asOf" /></label>
              </div>
              {(listing.isError || listing.data?.partial) &&
                <p className="text-sm text-muted">部分仓库暂不可读，仍可查询本地资料。</p>}
              <details>
                <summary className="cursor-pointer text-sm text-link">限定查证范围</summary>
                <div className="mt-2 grid gap-3 sm:grid-cols-2">
                  <label>分支<input name="branch" /></label>
                  <label>小业务<input name="business" /></label>
                  <label>MR 编号<input type="number" min="1" name="mr" /></label>
                  <label>票据编号<input type="number" min="1" name="issue" /></label>
                </div>
              </details>
              <label className="block">你的问题
                <textarea required maxLength={500} name="question" rows={3}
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
              <Button disabled={unavailable || !!choices.length} type="submit">
                <Send size={16} />{sending ? '正在提交…' : '发送问题'}
              </Button>
            </fieldset>
          </form>
        )}
      </div>

    </div>
  )
}

type Document = {
  ref: { path: string; sha: string; repository: string; mr: number; kind: string }
  heading?: string; text: string
  reviews: { actor: string; at: string; action: string; rules: string }[]
}
type Evidence = { document: Document; history: Document[] }
const reviews: Record<string, string> = {
  approved: '整体获批', unapproved: '整体批准已撤回', approval: '个人批准', unapproval: '个人撤回',
  suggestion: '待审修改建议', adoption: '采纳理由', discussion: '讨论意见', hold: '暂缓通知',
  resume: '恢复通知', rules_met: '审批规则已满足', rules_pending: '审批规则尚未满足',
}

function Source({ document: { ref, text, heading, reviews: events } }: { document: Document }) {
  return (
    <article className="mt-4 space-y-2 rounded-xl border p-4">
      <h3 className="font-semibold">{ref.path}</h3>
      <p className="text-sm text-muted">
        {ref.kind === 'PERSONAL' ? '个人资料' : ref.kind === 'SHARED' ? '项目共享' : ref.repository}
        {ref.mr > 0 && ' · MR !' + ref.mr} · {ref.sha}
      </p>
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
      <Source document={source.data.document} />
      {source.data.document.ref.kind === 'MERGE_REQUEST' && (
        <Button className="mt-4" variant="outline" onClick={() => expand(!expanded)}>
          {expanded ? '收起审批历史' : '展开审批历史'}
        </Button>
      )}
      {expanded && source.data.history.map((doc, i) => <Source key={i} document={doc} />)}
    </>
  )
}

// Fetch permits the session generation header, unlike EventSource. A periodic check also covers lost updates.
async function waitForChange(props: Props, path: string, version: string, signal: AbortSignal) {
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
        if (id && id !== version && /^event: *progress$/m.test(event)) return
      }
    }
  } finally {
    await reader.cancel()
  }
}
