import { useLayoutEffect, useState } from 'react'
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

export function HistoryPicker({ entries, disabled, open }: {
  entries: Entry[]; disabled: boolean; open: (id: string) => void
}) {
  return <details className="my-2 text-sm">
    <summary className="cursor-pointer text-link">关联历史会话</summary>
    <p className="my-2 text-muted">选择本人历史继续追问，将切换到该会话。</p>
    <div className="grid max-h-44 overflow-auto">
      {!entries.length && <p>暂无可读历史</p>}
      {entries.map(item => <Button key={item.id} variant="ghost" disabled={disabled}
        className="min-w-0 justify-start" onClick={event => {
          event.currentTarget.closest('details')?.removeAttribute('open')
          open(item.id)
        }}><span className="truncate">{item.question}</span></Button>)}
    </div>
  </details>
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
