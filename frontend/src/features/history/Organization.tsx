import { useLayoutEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { Pencil, Search, Star } from 'lucide-react'
import { Button } from '@/ui/button'
import type { Identity } from '@/transport/api'
import type { Entry } from './api'

type Item = Entry & { organization?: { root: string; title?: string; favorite: boolean; revision: number } }
export type HistoryPaging = {
  offset: number; next: number; go: (offset: number) => void
  load: (signal: AbortSignal) => Promise<Item[]>
}
type Props = {
  paging?: HistoryPaging
  identity: Identity; project?: string; entries: Item[]; selected?: string
  filterFavorites?: (enabled: boolean) => void; favorites?: boolean
  disabled: boolean; open: (id: string) => void; compact?: boolean
}

const label = (item: Item) => item.organization?.title ?? item.question

export function Organization(props: Props) {
  const { identity, project } = props
  return <HistoryList key={JSON.stringify([identity.account, identity.generation, project])} {...props} />
}

function HistoryList({ identity, project, entries: page, paging, selected, open, disabled, compact, filterFavorites, favorites }: Props) {
  const [query, search] = useState('')
  const [local, filter] = useState(false)
  const starred = favorites ?? local
  const keyword = query.trim().toLowerCase()
  const acrossPages = !!paging && (starred || !!keyword)
  const index = useQuery({
    queryKey: [compact ? 'assistant-history' : 'project-history', identity.account, identity.generation, project,
      '/conversations?history=true', 'filter', acrossPages],
    enabled: acrossPages, retry: false, gcTime: 0, refetchInterval: acrossPages ? 5000 : false,
    queryFn: ({ signal }) => paging!.load(signal),
  })
  const entries = acrossPages ? index.isError ? [] : index.data ?? [] : page
  const readable = entries.filter(item => typeof item.question === 'string' &&
    (!project || item.question !== '所选资料不可读'))
  const previous = useRef(new Map<string, boolean>())
  useLayoutEffect(() => {
    if (acrossPages && index.isPending) return
    const current = new Map(readable.map(item => [item.id, !!item.organization]))
    for (const [id, organized] of previous.current) {
      if (!current.has(id) || organized && !current.get(id)) {
        search('')
        break
      }
    }
    previous.current = current
  }, [entries, project, acrossPages, index.isPending])
  // History is newest first. Keep every turn accessible outside the filtered views.
  const seen = new Set<string>()
  const results = readable.filter(item => {
    if (starred && !item.organization?.favorite || !label(item).toLowerCase().includes(keyword)) return false
    if (!starred && !keyword) return true
    const root = item.organization?.root ?? item.id
    if (seen.has(root)) return false
    seen.add(root)
    return true
  })
  return <div className="grid min-w-0 gap-2">
    <label className="flex items-center gap-2 rounded-lg border border-input bg-background px-2">
      <Search aria-hidden size={15} className="shrink-0 text-muted" />
      <input type="search" aria-label="搜索会话标题" autoComplete="off" placeholder="搜索会话标题"
        className="min-w-0 flex-1 bg-transparent py-2 text-sm" value={query} onChange={event => search(event.target.value)} />
    </label>
    <div className="flex items-center justify-between text-xs text-muted">
      <Button size="sm" variant="ghost" aria-pressed={starred} className="aria-pressed:bg-tint aria-pressed:text-link"
        onClick={() => (filterFavorites ?? filter)(!starred)}><Star size={14} fill={starred ? 'currentColor' : 'none'} />仅看收藏</Button>
      <span role="status">{acrossPages && index.isPending ? '正在核对全部会话…' :
        acrossPages && index.isError ? '无法核对全部会话' :
          <>{paging && !acrossPages && '本页 '}{results.length} 个会话</>}</span>
    </div>
    <div className={compact ? 'grid max-h-44 overflow-auto' : 'grid max-h-48 gap-1 overflow-auto lg:max-h-[60vh]'}>
      {results.map(item => <div key={item.id} className="flex min-w-0 items-center">
        <Button variant="ghost" disabled={disabled} title={label(item)}
        aria-current={item.id === selected} className="min-w-0 flex-1 shrink justify-start px-2 text-left aria-current:bg-tint aria-current:text-link"
        onClick={event => {
          if (compact) event.currentTarget.closest('details')?.removeAttribute('open')
          open(item.id)
        }}><span className="truncate">{label(item)}</span></Button>
        <Actions item={item} identity={identity} project={project} />
      </div>)}
      {!results.length && (!acrossPages || index.isSuccess) && (keyword || starred) && <p className="text-sm text-muted">没有匹配的会话</p>}
      {!keyword && !starred && !compact && readable.length < entries.length && <p className="text-sm text-muted">所选资料不可读</p>}
    </div>
    {paging && !keyword && !starred && <div className="flex gap-2">
      {paging.offset > 0 && <Button variant="ghost" disabled={disabled}
        onClick={() => paging.go(Math.max(0, paging.offset - 20))}>较新会话</Button>}
      {!!paging.next && <Button variant="ghost" disabled={disabled}
        onClick={() => paging.go(paging.next)}>较早会话</Button>}
    </div>}
  </div>
}

function Actions({ identity, project, item }: Pick<Props, 'identity' | 'project'> & { item: Item }) {
  const client = useQueryClient()
  const favorite = !!item.organization?.favorite
  const revision = item.organization?.revision ?? 0
  const [editing, edit] = useState(false)
  const [initial, begin] = useState(revision)
  const [name, type] = useState('')
  const [busy, wait] = useState(false)
  const [error, fail] = useState('')
  const changed = initial !== revision
  const action = favorite ? '取消收藏' : '收藏会话'
  const pending = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => pending.current?.abort(), [])
  // Loss of previously visible metadata signals revocation. An initial edit by
  // another tab, on the other hand, should leave this tab's draft reviewable.
  useLayoutEffect(() => {
    if (revision === 0 && initial > 0) {
      pending.current?.abort()
      edit(false)
      type('')
      fail('')
      begin(0)
    }
  }, [initial, revision])

  async function save(change: { title: string } | { favorite: boolean }) {
    if (pending.current) return
    if ('title' in change && (!change.title || change.title.length > 120))
      return fail('请输入 1 至 120 个字符。')
    const controller = new AbortController()
    pending.current = controller
    wait(true)
    fail('')
    const root = project ? '/api/projects/' + encodeURIComponent(project) : '/api'
    try {
      const response = await fetch(root + '/conversations/' + encodeURIComponent(item.id) + '/organization', {
        signal: controller.signal, method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-Session-Generation': identity.generation },
        body: JSON.stringify({ ...change, revision }),
      })
      if (response.ok) edit(false)
      else if (response.status === 409) fail('会话已变化，请核对最新名称和收藏状态后重试。')
      else if (response.status === 400) fail('请核对名称长度与仓库访问权限后重试。')
      else fail('操作未确认，请核对当前权限后重试。')
    } catch {
      fail('保存未确认，请检查连接后重试。')
    } finally {
      if (!controller.signal.aborted) await client.invalidateQueries({
        predicate: ({ queryKey: key }) => project ?
          (key[0] === 'assistant-history' || key[0] === 'project-history') && key[1] === identity.account &&
            key[2] === identity.generation && key[3] === project && typeof key[4] === 'string' && key[4].startsWith('/conversations?history=true')
          : key[0] === identity.generation && key[1] === identity.account && key[2] === 'personal-history' && key[3] === 'conversations',
      })
      pending.current = null
      wait(false)
    }
  }

  return <div className="flex items-center" role="group" aria-label={'整理 ' + label(item)}>
    <Button variant="ghost" size="icon" className="size-8 text-link" aria-label={action} title={action}
      disabled={busy} onClick={() => save({ favorite: !favorite })}>
      <Star size={15} fill={favorite ? 'currentColor' : 'none'} />
    </Button>
    <Dialog open={editing} onOpenChange={value => {
      if (busy) return
      fail('')
      type(value ? label(item) : '')
      begin(revision)
      edit(value)
    }}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="icon" className="size-8 text-muted" disabled={busy}
          aria-label="重命名会话" title="重命名会话"><Pencil size={15} /></Button>
      </DialogTrigger>
      <DialogContent className="left-1/2 top-1/2 w-[min(92vw,26rem)] -translate-x-1/2 -translate-y-1/2 rounded-xl p-6">
        <DialogTitle className="font-semibold">重命名会话</DialogTitle>
        <form className="mt-4 space-y-3 text-sm" onSubmit={event => {
          event.preventDefault()
          void save({ title: name.trim() })
        }}>
          <label className="block">会话名称
            <input className="mt-2 block w-full rounded-lg border border-input bg-background p-2"
              autoComplete="off" value={name} onChange={event => type(event.target.value)} disabled={busy} />
          </label>
          <p className="text-muted">名称仅自己可见，最多 120 个字符。原问题保持不变。</p>
          {(changed || error) && <p role="alert" className="[overflow-wrap:anywhere]">
            {changed ? '会话已变化，最新名称为「' + label(item) + '」。' : error}
          </p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" disabled={busy} onClick={() => { edit(false); fail('') }}>取消</Button>
            <Button disabled={busy}>{changed ? '确认使用我的名称' : '保存名称'}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
    {!editing && error && <p role="alert" className="max-w-24 text-xs">{error}</p>}
  </div>
}
