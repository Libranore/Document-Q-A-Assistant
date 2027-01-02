import { Remember } from '@/app/Recent'
import { FollowButton } from '@/app/Follows'
import { Report } from './Report'
import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ClipboardList, RefreshCw } from 'lucide-react'
import { type Space, useWorkspace } from '@/app/session'
import { RequestError } from '@/transport/api'
import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'

const states = { DRAFT: '草稿', IN_PROGRESS: '进行中', COMPLETED: '已完成', CANCELLED: '已取消' }
const coverage = { complete: '完整', partial: '部分可用', unknown: '未知', pending: '处理中' }
type Task = {
  projectId: string; taskId: string; owner: string; state: keyof typeof states
  at: string | null; reason: string; nextAction: string
}
type Evidence = { repository: string; mr: number; sha: string | null; at: string | null; accessKey: string }
type Section<T> = { coverage: keyof typeof coverage; items: T[] }
type Facts = {
  asOf: string; factsRevision: string; accessRevision: string | null
  sections: { tasks: Section<Task> & { count?: number; nextCursor?: string | null }; evidence: Section<Evidence> }
}

type Query = { generation: string; project?: string; task?: string; revision?: string; cursor?: string }

// Identical permissions and sources can recur across reads, even when access changed in flight.
let summaryRead = 0

function useFacts({ generation, project, task, revision, cursor }: Query) {
  const params = new URLSearchParams()
  if (project) params.set('project', project)
  if (cursor) params.set('cursor', cursor)
  const path = project && task
    ? '/projects/' + encodeURIComponent(project) + '/tasks/' + encodeURIComponent(task) + '/summary'
    : '/overview' + (params.size ? '?' + params : '')
  return useQuery({
    meta: task ? undefined : { live: 'overview', params: { project, cursor } },
    queryKey: [generation, project ?? 'me', 'workbench', task ?? 'overview', revision, cursor],
    queryFn: async ({ signal }): Promise<Facts & { readId?: number }> => {
      const response = await fetch('/api/workbench' + path, {
        signal, headers: { 'X-Session-Generation': generation }, cache: 'no-store', redirect: 'error',
      })
      if (!response.ok) throw new RequestError(response.status)
      const facts: Facts = await response.json()
      if (!facts.sections?.tasks || !facts.sections.evidence) throw new Error('无法核实任务摘要')
      if (!task) return facts
      if (!facts.accessRevision || facts.sections.evidence.items.some(item => !item.accessKey))
        throw new Error('无法核实摘要访问权限')
      return { ...facts, readId: ++summaryRead }
    },
  })
}

function time(at: string | null) {
  return at ? new Date(at).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' }) : '时间未知'
}

type Preview = { task: Task; generation: string; revision: string; projectName: string }

export function TaskDetails({ task, generation, revision, projectName, setOpen }: Omit<Preview, 'task'> & { task: Pick<Task, 'projectId' | 'taskId'>; setOpen: (open: boolean) => void }) {
  const client = useQueryClient()
  const result = useFacts({ generation, project: task.projectId, task: task.taskId, revision })
  const summary = result.isSuccess && result.isFetchedAfterMount && !result.isFetching ? result.data : undefined
  const access = summary?.accessRevision
  const sources = [...new Set(summary?.sections.evidence.items.map(item => item.accessKey))].join(',')
  const check = useQuery({
    queryKey: [generation, task.projectId, 'summary-access', task.taskId, summary?.readId, access, sources],
    enabled: !!access,
    refetchInterval: 2000,
    queryFn: async ({ signal }) => {
      const path = '/api/workbench/projects/' + encodeURIComponent(task.projectId)
        + '/tasks/' + encodeURIComponent(task.taskId) + '/summary/access'
      const headers = new Headers({ 'X-Session-Generation': generation })
      if (sources) headers.set('X-Preview-Sources', sources)
      const response = await fetch(path, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]), headers, cache: 'no-store', redirect: 'error',
      })
      if (!response.ok) throw new RequestError(response.status)
      return (await response.json()).accessRevision === access
    },
  })
  const denied = result.error instanceof RequestError && [401, 403, 404].includes(result.error.status)
  const invalid = denied || check.isError || check.data === false
  useEffect(() => {
    if (!invalid) return
    setOpen(false)
    // Reset the enclosing project list before revealing the overview behind this drawer.
    // Shell hides the old space and verifies the session and membership again.
    void client.resetQueries({
      queryKey: [generation], predicate: query => query.queryKey[2] === 'projects',
    })
  }, [invalid, client, generation, setOpen])
  if (invalid) return null
  const current = summary?.sections.tasks.items.find(item =>
    item.taskId === task.taskId && item.projectId === task.projectId)
  if (result.isFetching || (!result.isError && check.data !== true)) return <p role="status">正在读取摘要…</p>
  if (!summary || !current) {
    const changed = result.error instanceof RequestError && [401, 403, 404, 409].includes(result.error.status)
    return (
      <div role="alert" className="mt-5">
        {changed ? '身份或权限已变化，请重新核对。' : '无法读取任务摘要。'}
        <Button variant="link" onClick={() => result.refetch()}>重试</Button>
      </div>
    )
  }
  const { evidence } = summary.sections
  return (
    <>
      <Remember generation={generation} kind="task" project={task.projectId} id={task.taskId} />
      <p className="mt-3 font-medium">{projectName} · 交付任务 {task.taskId.slice(0, 8)}</p>
      <p className="mt-1 text-sm text-muted">截至 {time(summary.asOf)} · 仅预览，不记录正式阅读</p>
      <div className="my-5 rounded-xl bg-sidebar p-4">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <span className="rounded bg-tint px-2 py-0.5 text-link">{states[current.state]}</span>
          <span>负责人 {current.owner}</span>
        </div>
        <p>{current.reason}</p>
        <p className="mt-2 text-sm text-muted">任务更新于 {time(current.at)} · 部署未知</p>
      </div>
      <div className="section-head">
        <h2>可核实的合并请求</h2>
        <span className="ml-auto text-sm text-muted">{coverage[evidence.coverage]}</span>
      </div>
      {evidence.items.map(item => (
        <div className="border-b py-3" key={item.repository + '!' + item.mr}>
          <p className="font-medium">{item.repository} !{item.mr}</p>
          {item.sha && <code className="text-sm">{item.sha}</code>}
          {item.at && <p className="text-sm text-muted">来源时间 {time(item.at)}</p>}
        </div>
      ))}
      <p className="mt-4 text-sm text-muted">仅显示本人可独立核实的记录，批准与测试结果以完整报告为准。</p>
      <h2 className="mt-6 mb-2">下一步</h2>
      <p>{current.nextAction}</p>
      {current.state !== 'DRAFT' && <Report projectId={current.projectId} taskId={current.taskId} generation={generation} />}
      <div className="mt-4"><FollowButton generation={generation} project={task.projectId} kind="task" id={task.taskId} /></div>
      <Button className="mt-5" variant="outline" onClick={() => result.refetch()}>
        <RefreshCw size={15} />刷新摘要
      </Button>
    </>
  )
}

function TaskRow({ personal, ...preview }: Preview & { personal: boolean }) {
  const { go } = useWorkspace()
  const { task, projectName } = preview
  const [reading, setReading] = useState<string>()
  return (
    <div className="entry flex flex-wrap">
      <div className="min-w-0 flex-1 basis-48">
        <p className="font-medium">
          {personal ? projectName : '交付任务'} · {task.taskId.slice(0, 8)}
        </p>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
          <span className="rounded bg-tint px-2 py-0.5 text-link">{states[task.state]}</span>
          <span>{task.reason}</span>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {personal && <Button variant="link" onClick={() => go(task.projectId)}>进入项目</Button>}
        <Dialog open={!!reading} onOpenChange={open => setReading(open ? preview.revision : undefined)}>
          <DialogTrigger asChild><Button variant="outline">查看摘要</Button></DialogTrigger>
          <DialogContent className="inset-y-0 right-0 max-h-dvh w-full p-5 sm:w-[480px] sm:p-7">
            <DialogTitle className="pr-10 text-xl">任务摘要</DialogTitle>
            {reading && reading !== preview.revision && <p role="status">交付列表有新动态，请核对当前版本。</p>}
            <TaskDetails {...preview} revision={reading ?? preview.revision} setOpen={open => { if (!open) setReading(undefined) }} />
          </DialogContent>
        </Dialog>
      </div>
    </div>
  )
}

export function TaskSummary({ identity, current, joined }: Space) {
  const [cursor, setCursor] = useState<string>()
  const heading = useRef<HTMLHeadingElement>(null)
  const result = useFacts({ generation: identity.generation, project: current?.id, cursor })
  function changePage(next?: string) {
    heading.current?.focus()
    setCursor(next)
  }
  const stalePage = cursor && result.error instanceof RequestError && [400, 409].includes(result.error.status)
  const tasks = result.data?.sections.tasks
  const nextCursor = result.isSuccess ? tasks?.nextCursor : null
  const names = new Map(joined.map(p => [p.id, p.name]))
  return (
    <section aria-labelledby="deliveries" className="mt-6">
      <div className="section-head">
        <ClipboardList size={18} /><h2 id="deliveries" tabIndex={-1} ref={heading}>{current ? '重点交付' : '我负责的交付'}</h2>
        {result.isSuccess && <span className="ml-auto text-sm text-muted">截至 {time(result.data.asOf)}</span>}
      </div>
      {result.isPending ? <p role="status" className="empty">正在读取交付任务…</p> :
        stalePage ? <p className="empty" role="status">任务范围已变化，请返回首页重新查看。</p> :
        result.isError ? <div className="empty">无法读取交付任务。<Button variant="link" onClick={() => result.refetch()}>重试</Button></div> :
        tasks && <>
          {tasks.coverage !== 'complete' && <p className="text-muted">任务范围{coverage[tasks.coverage]}</p>}
          {tasks.coverage === 'complete' && !tasks.items.length && <p className="empty">暂无交付任务</p>}
          {tasks.items.map(task => {
            const projectName = names.get(task.projectId)
            if (!projectName || current && current.id !== task.projectId) return null
            return (
              <TaskRow key={task.taskId} task={task} personal={!current} projectName={projectName}
                generation={identity.generation} revision={result.data.factsRevision} />
            )
          })}
        </>}
      {(cursor || nextCursor) && (
        <div className="mt-3 flex flex-wrap items-center justify-end gap-3">
          {result.isSuccess && tasks?.count != null && <span className="text-sm text-muted">共 {tasks.count} 项</span>}
          {cursor && <Button variant="link" size="sm" onClick={() => changePage()}>返回首页</Button>}
          {nextCursor &&
            <Button variant="outline" size="sm" onClick={() => changePage(nextCursor)}>下一页</Button>}
        </div>
      )}
    </section>
  )
}
