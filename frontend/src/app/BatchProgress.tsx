import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button } from '@/ui/button'
import { request } from '@/transport/api'

export const states = {
  queued: '排队中', running: '执行中', confirmation: '等待用户确认', success: '成功',
  partial: '部分成功', failed: '失败', cancelled: '已取消', timeout: '已超时', paused: '已暂停',
}

type Item = { retryable: boolean; name: string; version?: number; state: keyof typeof states; step: string; lastSuccess?: string }
export type Batch = {
  id: string; state: keyof typeof states; requestedAt: string; title: string; items: Item[]
  version: number; canCancel: boolean; canRetry: boolean; reason: string
}

type Controls = { generation: string; refresh?: () => Promise<void> }

export function BatchProgress({ job, generation, refresh }: Controls & { job: Batch }) {
  const client = useQueryClient()
  const action = useMutation({
    mutationFn: async (command: 'cancel' | 'retry') => {
      await request('/api/workbench/jobs/' + job.id + '/' + command, {
        method: 'POST',
        headers: { 'X-Session-Generation': generation, 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: job.version }),
      })
    },
    onSettled: async () => {
      await Promise.all([refresh?.(), client.invalidateQueries({ queryKey: [generation, 'jobs'] }),
        client.invalidateQueries({ queryKey: [generation, 'me', 'document-batches'] })])
    },
  })
  const done = job.items.filter(i => i.state !== 'queued' && i.state !== 'running').length
  return <div className="min-w-0 rounded-lg bg-sidebar p-3 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2 text-muted">
      <span title={job.id}>批次 {job.id.slice(0, 8)}</span>
      <span>可见项进度 {done} / {job.items.length}</span>
    </div>
    <progress aria-label="可见项进度" className="my-2 block h-1.5 w-full accent-current" value={done} max={job.items.length} />
    <ul className="divide-y divide-border">
      {job.items.map((item, index) => <li className="py-2 last:pb-0" key={index}>
        <div className="flex items-start justify-between gap-2">
          <span className="min-w-0 break-all font-medium">{item.name}{item.version && ' · V' + item.version}</span>
          <span className="shrink-0">{states[item.state]}{job.canRetry && item.retryable && " · 可重试"}</span>
        </div>
        {item.step && <p className="mt-1">{item.step}</p>}
        {item.lastSuccess && <time className="text-xs text-muted" dateTime={item.lastSuccess}>
          最近成功 {new Date(item.lastSuccess).toLocaleString('zh-CN')}
        </time>}
      </li>)}
    </ul>
    {job.reason && <p className="my-2 text-muted">{job.reason}</p>}
    {action.isError && <p role="alert">操作未生效，请核对最新状态和权限。</p>}
    {job.canCancel && <Button variant="outline" size="sm" disabled={action.isPending}
      onClick={() => action.mutate('cancel')}>取消批次</Button>}
    {job.canRetry && <Button variant="outline" size="sm" disabled={action.isPending}
      onClick={() => action.mutate('retry')}>仅重试失败项</Button>}
  </div>
}

export function BatchHistory({ jobs, ...controls }: Controls & { jobs?: Batch[] }) {
  if (!jobs?.length) return null
  const [latest, ...older] = jobs
  return <section className="mt-4 space-y-2 text-sm" aria-label={latest.title + '进度'}>
    <h3 className="font-semibold">{latest.title} · {states[latest.state]}</h3>
    <BatchProgress job={latest} key={latest.id} {...controls} />
    {(latest.state === 'queued' || latest.state === 'running') &&
      <p className="text-muted">可离开此页，稍后在任务中心查看进度。</p>}
    {older.map(job => <details key={job.id}>
      <summary className="cursor-pointer py-1">{new Date(job.requestedAt).toLocaleString('zh-CN')} · {states[job.state]}</summary>
      <BatchProgress job={job} {...controls} />
    </details>)}
  </section>
}
