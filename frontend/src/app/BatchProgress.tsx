export const states = {
  queued: '排队中', running: '执行中', confirmation: '等待用户确认', success: '成功',
  partial: '部分成功', failed: '失败', cancelled: '已取消', timeout: '已超时', paused: '已暂停',
}

type Item = { name: string; version?: number; state: keyof typeof states; step: string; lastSuccess?: string }
export type Batch = {
  id: string; state: keyof typeof states; requestedAt: string; title: string; items: Item[]
}

export function BatchProgress({ job }: { job: Batch }) {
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
          <span className="shrink-0">{states[item.state]}</span>
        </div>
        {item.step && <p className="mt-1">{item.step}</p>}
        {item.lastSuccess && <time className="text-xs text-muted" dateTime={item.lastSuccess}>
          最近成功 {new Date(item.lastSuccess).toLocaleString('zh-CN')}
        </time>}
      </li>)}
    </ul>
  </div>
}

export function BatchHistory({ jobs }: { jobs?: Batch[] }) {
  if (!jobs?.length) return null
  const [latest, ...older] = jobs
  return <section className="mt-4 space-y-2 text-sm" aria-label={latest.title + '进度'}>
    <h3 className="font-semibold">{latest.title} · {states[latest.state]}</h3>
    <BatchProgress job={latest} />
    {(latest.state === 'queued' || latest.state === 'running') &&
      <p className="text-muted">可离开此页，稍后在任务中心查看进度。</p>}
    {older.map(job => <details key={job.id}>
      <summary className="cursor-pointer py-1">{new Date(job.requestedAt).toLocaleString('zh-CN')} · {states[job.state]}</summary>
      <BatchProgress job={job} />
    </details>)}
  </section>
}
