import { useEffect, useRef } from 'react'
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
type Scope = { project?: string; window: string; factsRevision: string; accessRevision: string }
type Topic = 'summary' | 'changes'
type Job = Scope & { topic: Topic; jobId: string; state: keyof typeof messages; result?: string; analyzedAt?: string }

type Props = { automatic?: boolean; generation: string; scope: Scope }
export function BriefAnalysis(props: Props) {
  return <section aria-label="简报解读与追问" className="mt-4 grid gap-2 rounded-xl border px-3 py-2 text-sm">
    <Analysis {...props} topic="summary" />
    <Analysis {...props} topic="changes" />
  </section>
}

function Analysis({ automatic, generation, scope, topic }: Props & { topic: Topic }) {
  const follow = topic === 'changes'
  const headers = { 'X-Session-Generation': generation, 'Content-Type': 'application/json' }
  async function read(path: string, init: RequestInit): Promise<Job> {
    const response = await fetch(endpoint + path, { ...init, headers, cache: 'no-store', redirect: 'error' })
    if (!response.ok) throw new Error(String(response.status))
    const job: Job = await response.json()
    if (job.topic !== topic || (job.project ?? undefined) !== scope.project || job.window !== scope.window ||
      job.factsRevision !== scope.factsRevision || job.accessRevision !== scope.accessRevision) {
      throw new Error('409')
    }
    return job
  }
  const request = useMutation({
    mutationFn: (visible: boolean) => read('/refresh', { method: 'POST', body: JSON.stringify({ ...scope, visible, topic }) }),
    gcTime: 0, retry: false,
  })
  const { mutate } = request
  const started = useRef(false)
  useEffect(() => {
    if (follow || automatic) return
    let frame = 0
    function visible() {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (started.current || document.visibilityState !== 'visible') return
        started.current = true
        mutate(true)
      })
    }
    visible()
    document.addEventListener('visibilitychange', visible)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [mutate, follow, automatic])
  const id = request.data?.jobId
  const status = useQuery({
    queryKey: [generation, 'brief-job', scope, topic, id], enabled: !!id, gcTime: 0, retry: false,
    queryFn: ({ signal }) => read('/' + id, { signal }),
    refetchOnWindowFocus: 'always',
    refetchInterval: query => {
      const state = query.state.data?.state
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
  const job = error || request.isPending ? undefined : status.data ?? request.data
  const waiting = job && ['pending', 'ready', 'waiting', 'running', 'delayed'].includes(job.state)
  const hint = request.isPending ? '正在提交…' : error?.message === '409' ? messages.stale
    : error ? '解读暂不可用，请稍后重试。' : job ? messages[job.state] : automatic ? '事实已更新，可手动刷新解读。' : '等待页面可见。'
  const coverage = scope.project ? '仅据本项目可见的本地交付与共享版本统计' : '仅据本人的本地职责统计，不联合查询项目'
  return <div>
    <div className="flex flex-wrap items-center gap-2">
      {!follow && <><Sparkles size={16} aria-hidden="true" className="text-link" />
        <h3 className="mr-auto font-semibold">AI 解读</h3></>}
      {waiting && id && <Button size="sm" variant="ghost" disabled={cancel.isPending}
        onClick={() => cancel.mutate(id)}>{follow ? '取消追问' : '取消解读'}</Button>}
      <Button size="sm" variant={follow ? 'link' : 'outline'} disabled={request.isPending || waiting}
        onClick={() => { started.current = true; mutate(false) }}>
        {follow ? '追问 AI · 这些变化来自哪里？' : '刷新解读'}
      </Button>
    </div>
    {cancel.isError && waiting && cancel.variables === id && <p role="alert">未确认取消，请核对任务状态。</p>}
    {(!follow || !request.isIdle) && <div role="status" className="mt-1">
      {job?.state === 'complete' && job.analyzedAt && job.result ? <>
        <p className="whitespace-pre-wrap break-words">{job.result}</p>
        <small className="text-muted">分析于 {new Date(job.analyzedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} · {coverage}</small>
      </> : <span className="text-muted">{hint}{!follow && <small className="block">{coverage}</small>}</span>}
    </div>}
  </div>
}
