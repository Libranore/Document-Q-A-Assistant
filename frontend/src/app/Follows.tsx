import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Bell, BellRing } from 'lucide-react'
import { request } from '@/transport/api'
import { Button } from '@/ui/button'
import type { Space } from './session'

const labels = { project: '项目', document: '文档', task: '交付任务', issue: '需求' }
type Source = { project: string; kind: keyof typeof labels; id: string }
type Option = Source & { following: boolean; title: string; version: number }
const path = '/api/workbench/follows'

function useOptions(generation: string, active = false) {
  const client = useQueryClient()
  const headers = { 'X-Session-Generation': generation }
  const queryKey = [generation, 'follows']
  const options = useQuery<Option[]>({
    queryKey, retry: false, gcTime: 0, staleTime: 2500,
    refetchInterval: active ? 4000 : false,
    queryFn: async ({ signal }) => (await request(path, { signal, headers })).json(),
  })
  const save = useMutation({
    mutationFn: async ({ project, kind, id, following }: Option) => {
      await request(path, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ project, kind, id, following: !following }),
      })
    },
    onSettled: async () => {
      await Promise.all([queryKey, [generation, 'notifications'], [generation, 'me', 'activity']]
        .map(key => client.invalidateQueries({ queryKey: key })))
    },
  })
  const rows = !options.isError && Array.isArray(options.data) ? options.data : []
  return { options, save, rows }
}

function Toggle({ row, save }: { row: Option; save: ReturnType<typeof useOptions>['save'] }) {
  const Icon = row.following ? BellRing : Bell
  return <Button size="sm" variant="outline" disabled={save.isPending} aria-pressed={row.following}
    aria-label={(row.following ? '取消关注 ' : '关注 ') + row.title} onClick={() => save.mutate(row)}>
    <Icon size={14} />{row.following ? '已关注' : '关注'}
  </Button>
}

export function FollowButton({ generation, project, kind, id }: Source & { generation: string }) {
  const { rows, save } = useOptions(generation)
  const row = rows.find(r => r.project === project && r.kind === kind && r.id === id)
  if (!row) return null
  return <>
    <Toggle row={row} save={save} />
    {save.isError && <span role="alert">无法更新，请核对权限。</span>}
  </>
}

export function FollowManager({ generation, joined }: { generation: string; joined: Space['joined'] }) {
  const { rows, options, save } = useOptions(generation, true)
  const [text, search] = useState('')
  const [only, filter] = useState(false)
  const name = (row: Option) => joined.find(p => p.id === row.project)?.name ?? '项目空间'
  const visible = rows.filter(row => (!only || row.following)
    && [row.title, labels[row.kind], name(row)].join(' ').toLowerCase().includes(text.trim().toLowerCase()))
  return <div className="mt-3 text-sm">
    <p className="mb-3 text-xs text-muted">关注项目也会收到项目内的可见更新。取消关注不影响职责提醒。</p>
    <div className="mb-3 flex items-center gap-2">
      <input type="search" className="mt-0 min-w-0 flex-1 p-2" value={text}
        onChange={e => search(e.target.value)} aria-label="筛选关注对象" placeholder="搜索关注对象" />
      <label className="flex shrink-0 items-center gap-1.5 whitespace-nowrap"><input type="checkbox" className="mt-0 size-4 p-0" checked={only}
        onChange={e => filter(e.target.checked)} />只看已关注</label>
    </div>
    {save.isError && <p role="alert">关注未更新，请核对当前权限。</p>}
    {options.isPending ? <p role="status">正在核对可读范围…</p> : options.isError
      ? <p role="alert">无法读取关注对象。<Button variant="link" onClick={() => options.refetch()}>重试</Button></p>
      : !visible.length ? <p className="py-8 text-center text-muted">没有匹配的可读对象</p>
      : visible.map(row => <div key={row.kind + row.id} className="flex items-center gap-3 border-t py-3">
        <div className="min-w-0 grow">
          <p className="break-words font-medium">{row.title}</p>
          <p className="mt-1 truncate text-xs text-muted">{labels[row.kind]}
            {row.kind !== 'project' && ' · ' + name(row)}{row.version > 0 && ' · V' + row.version}</p>
        </div>
        <Toggle row={row} save={save} />
      </div>)}
  </div>
}

export function WatchedDocument({ generation, project, id, version }: {
  generation: string; project: string; id: string; version: number
}) {
  const doc = useQuery<{ text: string }>({
    queryKey: [generation, project, 'watch-document', id, version], gcTime: 0,
    retry: false, refetchInterval: 3000,
    queryFn: async ({ signal }) => (await request('/api/projects/' + project + '/documents/' + id + '/versions/' + version,
      { headers: { 'X-Session-Generation': generation }, signal })).json(),
  })
  if (doc.isError) return <p role="alert">原版本不可用，请重新核对权限。</p>
  if (doc.isPending) return <p role="status">正在核对原文…</p>
  return <>
    <div className="my-3 flex items-center justify-between text-sm">项目共享 · V{version}
      <FollowButton generation={generation} project={project} kind="document" id={id} />
    </div>
    <pre className="whitespace-pre-wrap break-words border-t pt-4 font-sans">{doc.data.text}</pre>
  </>
}
