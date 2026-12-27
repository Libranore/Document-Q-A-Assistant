import { useLayoutEffect, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/ui/button'
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import type { Identity } from '@/transport/api'
import type { Entry, Turn } from './api'

const channel = 'private-history-removed'
export function useRemoval(onRemove: (ids: string[]) => void) {
  useLayoutEffect(() => {
    const bus = typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(channel)
    const local = (event: Event) => onRemove((event as CustomEvent<string[]>).detail)
    if (bus) bus.onmessage = event => onRemove(event.data)
    window.addEventListener(channel, local)
    return () => { bus?.close(); window.removeEventListener(channel, local) }
  }, [onRemove])
}

type HistorySource<T> = {
  path: string
  identity: Identity
  summarize: (source: T) => Summary
  evidence: (source: T) => ReactNode
}

export function HistoryPicker<T extends Entry>({ entries, disabled, open, draft, current, source, pagination }: {
  entries: Entry[]; disabled: boolean; open: (id: string) => void; draft?: boolean; current?: string
  source?: HistorySource<T>
  pagination?: ReactNode
}) {
  const [busy, wait] = useState(false)
  const [error, fail] = useState('')
  const path = source?.path
  const generation = source?.identity.generation
  const headers = { 'X-Session-Generation': generation ?? '', 'Content-Type': 'application/json' }
  const linked = useQuery<{ version: string; item?: T } | null>({
    queryKey: ['history-reference', generation, source?.identity.account, path],
    enabled: !!path, gcTime: 0, retry: false, refetchInterval: 5000,
    queryFn: async ({ signal }) => {
      const response = await fetch(path!, { headers, signal, cache: 'no-store', redirect: 'error', mode: 'same-origin' })
      if (response.status === 204) return null
      const version = response.headers.get('X-History-Link-Version')
      if (!version) throw new Error()
      if (response.status === 409) return { version }
      if (!response.ok) throw new Error()
      return { version, item: await response.json() as T }
    },
  })
  const [deleted, record] = useState<string[]>([])
  useRemoval(ids => {
    record(old => [...old, ...ids])
    if (path) void linked.refetch()
  })
  const link = linked.isError ? undefined : linked.data
  const item = link?.item && !deleted.includes(link.item.id)
    && (pagination || entries.some(entry => entry.id === link.item?.id)) ? link.item : undefined
  const summary = item && source?.summarize(item)
  async function change(id?: string) {
    if (!path || busy || (!id && !link)) return
    wait(true)
    fail('')
    try {
      const response = await fetch(path, { method: id ? 'POST' : 'DELETE', redirect: 'error', mode: 'same-origin',
        headers: !id && link ? { ...headers, 'X-History-Link-Version': link.version } : headers,
        body: id ? JSON.stringify({ source: id }) : undefined })
      if (response.status === 412) fail('关联已变化。未解除当前关联，请重新核对。')
      else if (!response.ok) throw new Error()
    } catch { fail('操作未确认，请核对历史来源及当前权限。') }
    finally { await linked.refetch(); wait(false) }
  }
  return <div className="my-2 space-y-2 text-sm">
    <details>
      <summary className="cursor-pointer text-link">关联历史会话</summary>
      <p className="my-2 text-muted">继续会切换会话。{source ? '关联保留当前会话和草稿，仅供对照，不扩大查证或模型范围。' : '先完成一轮问答，再关联其他历史。'}</p>
      <div className="grid max-h-44 overflow-auto">
        {!entries.length && <p>暂无可读历史</p>}
        {entries.filter(entry => !deleted.includes(entry.id)).map(entry => <div key={entry.id} className="flex items-center gap-1">
          <Button variant="ghost" disabled={busy || disabled || draft}
            className="min-w-0 grow justify-start" onClick={event => {
              event.currentTarget.closest('details')?.removeAttribute('open')
              open(entry.id)
            }} aria-label={entry.question}><span className="truncate">继续 · {entry.question}</span></Button>
          {source && current !== entry.id && !link && <Button size="sm" variant="outline"
            disabled={busy || disabled || linked.isPending || linked.isError} aria-label={'关联 ' + entry.question}
            onClick={event => {
              event.currentTarget.closest('details')?.removeAttribute('open')
              void change(entry.id)
            }}>关联</Button>}
        </div>)}
      </div>
      {pagination}
    </details>
    {error && <p role="alert">{error}</p>}
    {(linked.isError || link && !link.item) && <p role="status">暂时无法核实关联来源。</p>}
    {item && source && summary && <section aria-label="关联的历史讨论" className="space-y-2 rounded-lg border p-3">
      <h3 className="font-medium">关联来源 · {item.question}</h3>
      <p className="text-muted">本人历史讨论不能证明交付，引用按当前权限复核。</p>
      <dl className="grid grid-cols-[auto_1fr] gap-2">
        <dt>决定与依据</dt><dd>{summary.decision || '暂无可核实结论'}</dd>
        <dt>限制</dt><dd>{summary.limits}</dd>
        <dt>版本</dt><dd>{summary.versions || '暂无可读版本'}</dd>
        <dt>未决项</dt><dd>{summary.gaps || '当前回答未列出'}</dd>
      </dl>
      {source.evidence(item)}
    </section>}
    {source && link && (item || !link.item) && <Button variant="link" disabled={busy || disabled} onClick={() => void change()}>解除关联</Button>}
  </div>
}
export function personalSummary(turns: Turn[]) {
  const facts = new Set<string>(), gaps = new Set<string>(), versions = new Set<string>()
  for (const turn of turns) {
    if (turn.status !== 'COMPLETE') gaps.add(turn.question)
    for (const event of turn.events) {
      if (event.type === 'scope') event.scope.forEach(m => versions.add(m.filename + ' V' + (m.version ?? 1)))
      if (event.type === 'complete') event.missing.forEach(gap => gaps.add(gap))
      if (event.type === 'conflict') gaps.add(event.item.item)
      if (event.type === 'supported') {
        const quotes = 'sources' in event.item ? event.item.sources : [event.item]
        for (const quote of quotes) facts.add(quote.text)
      }
    }
  }
  return { decision: [...facts].join('；'), gaps: [...gaps].join('、'), versions: [...versions].join('、'),
    limits: '仅本人所选手册，继续提问前重新核对版本' }
}

export type Summary = { decision: string; limits: string; versions: string; gaps: string }

export function Privacy({ identity, project, id, summary, earlier }: {
  identity: Identity; project?: string; id: string; summary?: Summary; earlier?: (signal: AbortSignal) => Promise<Summary[]>
}) {
  const [expanded, expand] = useState(false)
  const previous = useQuery({
    queryKey: ['summary', identity.generation, identity.account, project, id],
    enabled: expanded && !!earlier && !!summary, gcTime: 0, retry: false, refetchInterval: 5000,
    queryFn: ({ signal }) => earlier!(signal),
  })
  const collect = (field: keyof Summary) => [...new Set([
    ...earlier && !previous.isError ? previous.data ?? [] : [], summary,
  ].map(turn => turn?.[field]).filter(Boolean))].join('；')
  const [busy, wait] = useState(false)
  const [error, fail] = useState(false)
  async function remove() {
    wait(true)
    fail(false)
    try {
      const root = project ? '/api/projects/' + encodeURIComponent(project) : '/api'
      const response = await fetch(root + '/conversations/' + encodeURIComponent(id), {
        method: 'DELETE', redirect: 'error', mode: 'same-origin', headers: { 'X-Session-Generation': identity.generation },
      })
      if (!response.ok && response.status !== 404) throw new Error()
      const ids = response.status === 200 ? await response.json() : [id]
      window.dispatchEvent(new CustomEvent(channel, { detail: ids }))
      if (typeof BroadcastChannel !== 'undefined') {
        const bus = new BroadcastChannel(channel)
        bus.postMessage(ids)
        bus.close()
      }
    } catch { fail(true) }
    finally { wait(false) }
  }
  return <div className="my-2 space-y-2 text-sm">
    {summary && <details className="rounded-lg border p-3" onToggle={event => expand(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">会话摘要</summary>
      {expanded && <><p className="my-2 text-muted">来源为本人可读问答，历史讨论不能证明交付。</p>
      {earlier && previous.isError && <p>早先问答不可核实，仅显示当前一轮。</p>}
      <dl className="grid grid-cols-[auto_1fr] gap-2">
        <dt>决定与依据</dt><dd>{collect('decision') || '暂无可核实结论'}</dd>
        <dt>限制</dt><dd>{collect('limits')}</dd>
        <dt>版本</dt><dd>{collect('versions') || '暂无可读版本'}</dd>
        <dt>未决项</dt><dd>{collect('gaps') || '当前回答未列出'}</dd>
      </dl></>}
    </details>}
    <Dialog>
      <DialogTrigger asChild><Button size="sm" variant="ghost">删除会话</Button></DialogTrigger>
      <DialogContent className="left-1/2 top-1/2 w-[min(92vw,26rem)] -translate-x-1/2 -translate-y-1/2 rounded-xl p-6">
        <DialogTitle className="font-semibold">删除整段私人会话？</DialogTitle>
        <p className="my-4 text-sm">会话中的所有追问、草稿、选材及摘要将永久删除，相关运行失效。独立共享版本和正式交付审计将保留。</p>
        {error && <p role="alert">未确认删除，请重新核对权限后重试。</p>}
        <div className="flex justify-end gap-2">
          <DialogClose asChild><Button variant="outline" disabled={busy}>取消</Button></DialogClose>
          <Button disabled={busy} onClick={remove}>确认删除</Button>
        </div>
      </DialogContent>
    </Dialog>
  </div>
}
