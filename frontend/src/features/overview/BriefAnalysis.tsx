import { useMutation, useQuery } from '@tanstack/react-query'
import { Sparkles } from 'lucide-react'
import { Button } from '@/ui/button'

const endpoint = '/api/workbench/briefs'
const messages = {
  pending: '已受理，正在投递。',
  delayed: '解读延迟，恢复后会自动继续。下方事实仍可查看。',
  ready: '已进入分析队列。',
  waiting: '正在等待可用额度，稍后自动重试。',
  running: '正在生成解读…',
  uncertain: '外部请求结果不明，可能已计费。请核对后再刷新。',
  dead: '投递多次失败，已停止重试。请联系管理员。',
  failed: '暂时无法生成解读，可稍后重试。',
  cancelled: '本次解读已取消。',
  stale: '事实或范围已变化，请先刷新动态。',
  complete: '已完成',
}
type Scope = { window: string; factsRevision: string; accessRevision: string }
type Job = Scope & { jobId: string; state: keyof typeof messages; billingUncertain?: boolean; result?: string; analyzedAt?: string }
type Snapshot = { previousBillingUncertain?: boolean } & (Job | { jobId?: never; state?: never })

export function BriefAnalysis({ generation, scope }: { generation: string; scope: Scope }) {
  const headers = { 'X-Session-Generation': generation, 'Content-Type': 'application/json' }
  const current = '/current?window=' + scope.window
  async function read(path: string, init: RequestInit): Promise<Snapshot | null> {
    const response = await fetch(endpoint + path, { ...init, headers, cache: 'no-store', redirect: 'error' })
    if (!response.ok) throw new Error(String(response.status))
    if (path === current && response.status === 204) return null
    const job: Snapshot = await response.json()
    if (!job.jobId) {
      if (path === current && job.previousBillingUncertain) return { previousBillingUncertain: true }
      throw new Error('409')
    }
    if (job.window !== scope.window || job.factsRevision !== scope.factsRevision || job.accessRevision !== scope.accessRevision) {
      throw new Error('409')
    }
    return job
  }
  const request = useMutation({
    // Keep only the warning across a job -> current query change, never the old result.
    mutationFn: (_hadBillingRisk: boolean) => read('/refresh', { method: 'POST', body: JSON.stringify(scope) }),
    gcTime: 0, retry: false,
  })
  const path = request.data?.jobId ? '/' + request.data.jobId : current
  const status = useQuery({
    queryKey: [generation, 'brief-job', scope, path], gcTime: 0, retry: false,
    queryFn: ({ signal }) => read(path, { signal }),
    refetchOnWindowFocus: 'always',
    refetchInterval: query => {
      if (!query.state.data?.jobId) return false
      const state = query.state.data.state
      if (state === 'dead' || state === 'uncertain' || state === 'failed' || state === 'stale' || state === 'cancelled') return false
      return state === 'delayed' || state === 'complete' ? 5000 : 1500
    },
  })
  const cancel = useMutation({
    mutationFn: (job: string) => read('/' + job + '/cancel', { method: 'POST' }),
    onSettled: () => { void status.refetch() },
    gcTime: 0, retry: false,
  })
  const error = request.error ?? status.error
  const snapshot = status.data ?? request.data
  const currentRisk = snapshot?.jobId && (snapshot.billingUncertain || snapshot.state === 'uncertain')
  const billingRisk = !!(currentRisk || snapshot?.previousBillingUncertain)
  const interrupted = !!error || request.isPending
  const job = !interrupted && snapshot?.jobId ? snapshot : undefined
  async function recheck() {
    const result = await status.refetch()
    if (result.isSuccess && request.isError) request.reset()
  }
  const id = job?.jobId
  const waiting = !!job && ['pending', 'ready', 'waiting', 'running', 'delayed'].includes(job.state)
  const hint = request.isPending ? '正在提交…' : status.isPending ? '正在核对解读状态…' : error?.message === '409' ? messages.stale
    : error ? '暂时无法确认解读状态，请先重新核对。' : job ? messages[job.state] : '仅解读本人的未结数量和窗口内变化总数。'
  return <div className="mt-4 rounded-xl border px-3 py-2 text-sm">
    <div className="flex flex-wrap items-center gap-2">
      <Sparkles size={16} aria-hidden="true" className="text-link" />
      <h3 className="mr-auto font-semibold">AI 解读</h3>
      {waiting && id && <Button size="sm" variant="ghost" disabled={cancel.isPending}
        onClick={() => cancel.mutate(id)}>取消解读</Button>}
      {error && <Button size="sm" variant="ghost" disabled={status.isFetching || request.isPending}
        onClick={() => void recheck()}>重新核对</Button>}
      <Button size="sm" variant="outline" disabled={interrupted || status.isPending || waiting}
        onClick={() => request.mutate(billingRisk)}>刷新解读</Button>
    </div>
    {cancel.isError && waiting && cancel.variables === id && <p role="alert">未确认取消，请核对任务状态。</p>}
    <div role="status" className="mt-1">
      {(snapshot?.previousBillingUncertain || (interrupted && (currentRisk || request.variables))) &&
        <p>此前的解读请求结果不明，可能已计费。</p>}
      {job?.billingUncertain && job.state !== 'uncertain' && <p>{messages.uncertain}</p>}
      {job?.state === 'complete' && job.analyzedAt && job.result ? <>
        <p className="whitespace-pre-wrap break-words">{job.result}</p>
        <small className="text-muted">分析于 {new Date(job.analyzedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} · 仅依据本地职责统计</small>
      </> : <span className="text-muted">{hint}</span>}
    </div>
  </div>
}
