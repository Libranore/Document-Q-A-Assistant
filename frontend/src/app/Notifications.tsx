import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUpRight, Bell, Clock3, CheckCheck, ChevronRight, TriangleAlert } from 'lucide-react'
import { TaskDetails } from '@/features/work/TaskSummary'
import { request } from '@/transport/api'
import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { useWorkspace, type Space } from './session'
import { FollowManager, WatchedDocument } from './Follows'

type Notice = {
  ids: string[]; project: string; task: string; title: string; at: string; read: boolean
  level: 'urgent' | 'important' | 'watch'
  target?: { kind: 'project' | 'document' | 'task' | 'issue'; id: string; version: number }
  gitlab?: { repository: string; iid: number; url: string }
}
type Page = { items: Notice[]; unread: number; snoozed: number; nextCursor: string | null }
const path = '/api/workbench/notifications'

export function useInbox({ identity, joined, current }: Space, overview: boolean) {
  const { generation } = identity
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const [selected, select] = useState<Notice>()
  const { go } = useWorkspace()
  const [tab, show] = useState('全部')
  const unread = tab === '未读'
  const later = tab === '已暂缓'
  const [pages, paginate] = useState<string[]>([])
  const cursor = pages.at(-1)
  const key = [generation, 'notifications', joined.map(p => [p.id, p.membershipRevision])]
  const headers = { 'X-Session-Generation': generation }
  const query = useQuery<Page>({
    queryKey: [...key, unread, later, cursor],
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({ unreadOnly: String(unread), snoozedOnly: String(later) })
      if (cursor) params.set('cursor', cursor)
      return (await request(path + '?' + params, { headers, signal })).json()
    },
    retry: false, gcTime: 0, meta: { live: 'notifications', params: { unreadOnly: unread, snoozedOnly: later, cursor } },
  })
  const data = query.isError ? undefined : query.data
  const rows = data?.items ?? []
  const visible = rows.filter(n => !n.read && (!current || current.id === n.project))
  const urgent = visible.find(n => n.level === 'urgent')
  const highlight = urgent ?? (overview ? visible.find(n => n.level === 'important') : undefined)
  const space = (n: Notice) => joined.find(p => p.id === n.project)?.name ?? '项目空间'
  const mark = useMutation({
    mutationFn: async ({ ids, action = 'read' }: { ids: string[]; target?: Notice; action?: 'read' | 'snooze' | 'restore' }) => {
      await request(path + '/' + action, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      })
    },
    onSuccess: (_, { target, action }) => {
      if (target?.gitlab) window.location.assign(target.gitlab.url)
      else if (target?.target?.kind === 'project') { change(false); go(target.project) }
      else if (target) select(target)
      if (unread || action === 'snooze' || action === 'restore') paginate([])
    },
    onSettled: async () => { await client.invalidateQueries({ queryKey: key }) },
  })

  function change(value: boolean) {
    setOpen(value)
    if (!value) {
      select(undefined)
      mark.reset()
      show('全部')
      paginate([])
    }
  }
  const bell = <Dialog open={open} onOpenChange={change}>
    <DialogTrigger asChild>
      <Button size="icon" variant="ghost" className="relative" aria-label="消息中心" title="消息中心">
        <Bell size={18} />
        {!!data?.unread && <span className="absolute -right-1 top-0 min-w-4 rounded-full bg-red-600 px-1 text-[10px] text-white">
          {data.unread > 99 ? '99+' : data.unread}
        </span>}
      </Button>
    </DialogTrigger>
    <DialogContent className="inset-y-0 right-0 max-h-dvh w-[min(480px,100vw)] p-5">
      <DialogTitle className="mb-5 font-semibold">{selected ? selected.target?.kind === 'document' ? '文档原文' : '任务摘要' : '消息中心'}</DialogTitle>
      {selected ? <>
        <Button variant="link" className="px-0" onClick={() => select(undefined)}>返回消息中心</Button>
        {selected.target?.kind === 'document'
          ? <WatchedDocument generation={generation} project={selected.project} id={selected.target.id} version={selected.target.version} />
          : <TaskDetails task={{ projectId: selected.project, taskId: selected.task }} generation={generation}
          revision={selected.ids[0]} projectName={space(selected)} setOpen={change} />}
      </> : <>
        <div className="flex flex-wrap items-center gap-1">
          {['全部', '未读', '已暂缓', '管理关注'].map(filter => <Button key={filter} size="sm"
            variant={tab === filter ? 'outline' : 'ghost'} aria-pressed={tab === filter}
            onClick={() => { show(filter); paginate([]); mark.reset() }}>
            {filter}{filter === '已暂缓' && !!data?.snoozed && ' ' + data.snoozed}
          </Button>)}
        </div>
        {tab === '管理关注' ? <FollowManager generation={generation} joined={joined} /> : <>
        <div className="my-2 flex items-center gap-2">
          <p className="text-xs text-muted">{later ? '暂缓期间查看不会取消提醒，可提前恢复。' : '稍后提醒将暂缓一小时，不改变交付状态。'}</p>
          {!later &&
          <Button className="ml-auto" variant="link" disabled={mark.isPending || !rows.some(n => !n.read)}
            onClick={() => mark.mutate({ ids: rows.filter(n => !n.read).flatMap(n => n.ids) })}>
            <CheckCheck size={16} />全部已读
          </Button>}
        </div>
        {mark.isError && <p role="alert">消息已变化或暂不可用，请重新核对。</p>}
        {query.isPending ? <p role="status">正在核对消息…</p> : !data
          ? <p role="alert">消息暂不可用。<Button variant="link" onClick={() => {
            if (cursor) paginate([])
            else void query.refetch()
          }}>重新加载</Button></p>
          : !rows.length ? <p className="py-10 text-center text-sm text-muted">{unread ? '暂无未读消息' : '暂无消息'}</p>
          : rows.map(n => <div key={n.ids[0]} className="flex items-center gap-2 border-t py-3 text-sm">
            <button className="flex min-w-0 grow items-center gap-2 rounded-lg p-1 text-left hover:bg-accent"
              disabled={mark.isPending} onClick={() => mark.mutate({ ids: n.ids, target: n })}>
              {n.level === 'urgent' ? <TriangleAlert size={18} className="shrink-0 text-orange-600" />
                : <Bell size={18} className="shrink-0 text-link" />}
              <span className="min-w-0 grow">
                <span className={n.read ? 'break-words text-muted' : 'break-words font-semibold'}>{n.title}{n.ids.length > 1 && ' · ' + n.ids.length + ' 次'}</span>
                <span className="mt-1 block truncate text-xs text-muted">
                  {space(n)} · {n.gitlab ? n.gitlab.repository + ' ' + (n.gitlab.url.includes('/issues/') ? '#' : '!') + n.gitlab.iid : n.task.slice(0, 8)}
                </span>
                <time className="text-xs text-muted" dateTime={n.at}>{new Date(n.at).toLocaleString('zh-CN')}</time>
              </span>
              {n.gitlab ? <ArrowUpRight size={16} /> : <ChevronRight size={16} />}
            </button>
            {later ? <Button variant="outline" size="sm" disabled={mark.isPending}
              onClick={() => mark.mutate({ ids: n.ids, action: 'restore' })}>恢复提醒</Button>
              : <Button variant="ghost" size="icon" aria-label="稍后提醒" title="一小时后提醒" disabled={mark.isPending}
                onClick={() => mark.mutate({ ids: n.ids, action: 'snooze' })}><Clock3 size={16} /></Button>}
            {!later && !n.read && <Button variant="ghost" size="sm" disabled={mark.isPending}
              onClick={() => mark.mutate({ ids: n.ids })}>标为已读</Button>}
          </div>)}
        <div className="flex justify-between">
          {cursor && <Button variant="outline" onClick={() => paginate(pages.slice(0, -1))}>上一页</Button>}
          {data?.nextCursor && <Button className="ml-auto" variant="outline"
            onClick={() => paginate([...pages, data.nextCursor!])}>下一页</Button>}
        </div>
        </>}
      </>}
    </DialogContent>
  </Dialog>

  const banner = highlight && !open && <section aria-label="需要关注" className="border-b bg-sidebar px-3 py-1 sm:px-7">
    <button className="flex w-full items-center gap-2 py-1 text-left text-sm" onClick={() => change(true)}>
      {urgent ? <TriangleAlert size={16} className="shrink-0 text-orange-600" /> : <Bell size={16} className="shrink-0 text-link" />}
      <span aria-live="polite" className="truncate">{highlight.title} · {space(highlight)}</span>
      <span className="ml-auto shrink-0 text-xs text-link">查看消息</span>
    </button>
  </section>
  return { bell, banner }
}
