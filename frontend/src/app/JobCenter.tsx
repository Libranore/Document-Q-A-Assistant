import { useState } from 'react'
import { useNavigate } from 'react-router'
import { ListChecks, RefreshCw } from 'lucide-react'
import { useQuery, useMutation } from '@tanstack/react-query'
import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { request } from '@/transport/api'
import type { Space } from './session'

import { BatchProgress, states, type Batch } from './BatchProgress'

type Job = Batch & {
  project?: string; source: 'inquiry' | 'brief' | 'sync' | 'documents'
  completed: string[]; reason: string; window?: 'today' | 'week'
  canCancel: boolean; canResume: boolean; canRetry: boolean; confirmationRequired: boolean
}
const center = '/api/workbench/jobs'

function BriefResult({ id, generation }: { id: string; generation: string }) {
  const result = useQuery<{ jobId: string; state: string; result?: string }>({
    queryKey: [generation, 'job-brief', id], retry: false, gcTime: 0, refetchInterval: 4000,
    queryFn: async ({ signal }) => (await request('/api/workbench/briefs/' + id, {
      signal, headers: { 'X-Session-Generation': generation },
    })).json(),
  })
  if (result.isPending) return <p role="status">正在核对解读…</p>
  if (result.isError || result.data?.jobId !== id || result.data.state !== 'complete')
    return <p role="alert">这份解读已不可用，请回到概览核对最新事实。</p>
  return <p className="whitespace-pre-wrap rounded-lg bg-sidebar p-3">{result.data.result}</p>
}

type Props = Pick<Space, 'identity' | 'joined'>
function Jobs({ identity, joined, close }: Props & { close: () => void }) {
  const navigate = useNavigate()
  const [expanded, expand] = useState<string>()
  const [filter, setFilter] = useState('all')
  const { generation } = identity
  const headers = { 'X-Session-Generation': generation }
  const result = useQuery<Job[]>({
    queryKey: [generation, 'jobs', joined.map(p => p.membershipRevision)],
    retry: false, gcTime: 0, meta: { live: 'jobs' }, networkMode: 'always',
    queryFn: async ({ signal }) => (await request(center, { signal, headers })).json(),
  })
  const action = useMutation({
    mutationFn: async ({ job, command }: { job: Job; command: 'cancel' | 'retry' }) => {
      const path = center + '/' + job.id + '/' + command
      return (await request(path, { method: 'POST', headers })).json()
    },
    onSettled: async () => { await result.refetch() },
  })
  function open(job: Job) {
    close()
    void navigate('/p/' + job.project + '?view=history&turn=' + job.id)
  }
  if (result.isPending) return <p role="status">正在核对任务…</p>
  if (result.isError) return <p role="alert">任务暂不可用，请核对登录和权限。
    <Button variant="link" onClick={() => result.refetch()}>重试</Button></p>
  const items = result.data.filter(job => filter === 'all' || filter === job.source)
  return <>
    <div className="flex items-center justify-between gap-2">
      <select className="rounded-lg border bg-background p-2" aria-label="任务类型" value={filter}
        onChange={e => setFilter(e.target.value)}>
        <option value="all">全部任务</option><option value="inquiry">项目问答</option><option value="brief">简报</option>
        <option value="sync">仓库同步</option><option value="documents">批量处理手册</option>
      </select>
      <Button variant="ghost" disabled={result.isFetching} onClick={() => result.refetch()}><RefreshCw size={15} />刷新</Button>
    </div>
    <p className="my-3 text-sm text-muted">仅显示你有权查看的任务。关闭面板不会停止执行。</p>
    {action.isError && <p role="alert">操作未完成，请核对当前状态和权限再试。</p>}
    {!items.length && <p className="py-8 text-center">暂无可见任务。</p>}
    {items.map(job => <article key={job.source + job.id} className="space-y-2 border-t py-4 text-sm">
      <div className="flex items-start gap-2">
        <h3 className="min-w-0 grow break-words font-semibold">{job.title}</h3>
        <span className="shrink-0 rounded-md bg-tint px-2 py-1 text-xs font-medium text-link">{states[job.state]}</span>
      </div>
      <p className="text-muted">
        {job.project ? joined.find(p => p.id === job.project)?.name ?? '项目空间' : '个人空间'}
        {job.source === 'inquiry' ? ' · 项目问答' : job.source === 'brief' && (job.window === 'week' ? ' · 近七天' : ' · 今天')}
        {' · '}{new Date(job.requestedAt).toLocaleString('zh-CN')}
      </p>
      {!!job.completed.length && <p>已完成 · {job.completed.join('、')}</p>}
      {(job.source === 'brief' || job.source === 'inquiry') && job.reason && <p>{job.reason}</p>}
      {(job.source === 'sync' || job.source === 'documents') && <BatchProgress job={job} generation={generation} />}
      {expanded === job.id && job.state === 'success' && <BriefResult id={job.id} generation={generation} />}
      <div className="flex flex-wrap gap-2">
        {job.source === 'inquiry' && <Button variant="outline" onClick={() => open(job)}>
          {job.canResume ? job.confirmationRequired ? '回到会话确认' : '回到会话继续' : job.canRetry ? job.confirmationRequired ? '回到会话确认重试' : '回到会话重试' : '打开会话'}
        </Button>}
        {job.source === 'brief' && job.state === 'success' &&
          <Button variant="outline" onClick={() => expand(expanded === job.id ? undefined : job.id)}>
            {expanded === job.id ? '收起解读' : '查看解读'}
          </Button>}
        {job.source === 'brief' && job.canRetry &&
          <Button disabled={action.isPending} onClick={() => action.mutate({ job, command: 'retry' })}>重试解读</Button>}
        {(job.source === 'brief' || job.source === 'inquiry') && job.canCancel && <Button variant="ghost" disabled={action.isPending}
          onClick={() => action.mutate({ job, command: 'cancel' })}>取消任务</Button>}
      </div>
    </article>)}
  </>
}

export function JobCenter(props: Props) {
  const [open, setOpen] = useState(false)
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild>
      <Button aria-label="任务中心" title="任务中心" variant="ghost" size="icon">
        <ListChecks size={18} />
      </Button>
    </DialogTrigger>
    <DialogContent className="inset-y-0 right-0 max-h-dvh w-[min(480px,100vw)] p-5">
      <DialogTitle className="mb-5 font-semibold">任务中心</DialogTitle>
      <Jobs {...props} close={() => setOpen(false)} />
    </DialogContent>
  </Dialog>
}
