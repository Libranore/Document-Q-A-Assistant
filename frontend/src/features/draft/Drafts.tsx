import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, FilePenLine, Plus } from 'lucide-react'
import { RequestError, type Identity, type Project } from '@/transport/api'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { Button } from '@/ui/button'
import { draftApi, type Command, type Scope, type Task } from './api'
import { Editor } from './Editor'

type Props = { identity: Identity; project: Project }
const states = { DRAFT: '草稿', IN_PROGRESS: '进行中', COMPLETED: '已完成', CANCELLED: '已取消' }

export function Drafts({ identity, project }: Props) {
  if (!project.accepted) return null
  return (
    <Dialog key={JSON.stringify([identity.generation, identity.account, project.id])}>
      <DialogTrigger asChild>
        <Button className="mt-5"><FilePenLine size={16} />交付草稿</Button>
      </DialogTrigger>
      <DialogContent className="left-1/2 top-1/2 w-[min(560px,94vw)] -translate-x-1/2 -translate-y-1/2 rounded-xl p-5">
        <DialogTitle className="pr-10">交付草稿 · {project.name}</DialogTitle>
        <Panel identity={identity} project={project} />
      </DialogContent>
    </Dialog>
  )
}

function Panel({ identity, project }: Props) {
  const api = draftApi(project.id, identity.generation)
  const [selected, select] = useState<string>()
  const [epoch, reload] = useState(0)
  const [feedback, notify] = useState<{ message: string; result?: Pick<Scope, 'status' | 'draftVersion'> }>()
  const [pending, setPending] = useState(false)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])

  const query = useQuery({
    queryKey: ['drafts', identity.generation, identity.account, project.id, selected, epoch],
    gcTime: 0,
    refetchInterval: pending ? false : 5000,
    queryFn: async ({ signal }) => {
      try {
        if (!selected) return { list: await api.list(signal) }
        const [listing, task] = await Promise.all([
          api.sources(signal), selected === 'new' ? undefined : api.scope(selected, signal),
        ])
        const allowed = new Set(listing.sources.map(source => source.id))
        if (task?.mergeRequests.some(m => !allowed.has(m.repositoryId)) ||
            (task?.issueRepositoryId && !allowed.has(task.issueRepositoryId))) return null
        return { ...listing, task }
      } catch (error) {
        if (signal.aborted) throw error
        // Overwrite the previous query value on a failed permission check.
        return null
      }
    },
  })
  const current = query.data && 'sources' in query.data ? query.data : undefined
  const task = current?.task
  const result = feedback?.result
  const notice = !result || (task?.status === result.status && task.draftVersion === result.draftVersion)
    ? feedback?.message : undefined

  function open(id?: string, message = '', updated?: Scope) {
    notify({ message, result: updated && { status: updated.status, draftVersion: updated.draftVersion } })
    select(id)
    reload(n => n + 1)
  }

  async function submit(command: Command) {
    if (controller.current) return
    const abort = new AbortController()
    controller.current = abort
    setPending(true)
    notify(undefined)
    try {
      const updated = await api.submit(command, task, abort.signal)
      if (abort.signal.aborted) return
      open(updated.id, command.action === 'copy' ? '已复制可读范围，请核对是否需要补充 MR。'
        : command.action === 'save' ? '已保存草稿。' : '已开始核对。', updated)
    } catch (error) {
      if (abort.signal.aborted) return
      const status = error instanceof RequestError ? error.status : 0
      if (status === 409) open(task?.id, '版本或权限已变化，请核对最新范围。')
      else if ([401, 403, 404].includes(status)) open(task?.id, '无法访问所选资料，请重新核对权限和编号。')
      else open(undefined, '未能确认操作结果，请先检查任务列表。')
    } finally {
      controller.current = null
      if (!abort.signal.aborted) setPending(false)
    }
  }

  return (
    <div className="mt-4 grid gap-4">
      {selected && <Button className="justify-self-start" size="sm" variant="ghost" disabled={pending}
        onClick={() => open()}><ArrowLeft size={15} />交付记录</Button>}
      {(notice || pending || query.isPending) && <p role="status" className="text-link">
        {pending ? '正在提交…' : notice || '正在读取…'}
      </p>}
      {(query.isError || query.data === null) && <p role="alert">无法读取，请检查登录状态和项目权限。
        <Button variant="link" onClick={() => open(selected)}>重试</Button></p>}
      {query.data && 'list' in query.data && query.data.list && <TaskList list={query.data.list} open={open} />}
      {current?.partial && <p role="status">仓库查询未完成，当前仅列出已核实的可读仓库。</p>}
      {current?.sources && <Editor key={JSON.stringify([task, current.sources])}
        task={task} account={identity.account} sources={current.sources} busy={pending} submit={submit} />}
    </div>
  )
}

function TaskList({ list, open }: { list: Task[]; open: (id: string) => void }) {
  return (
    <>
      <Button className="justify-self-start" onClick={() => open('new')}><Plus size={16} />新建草稿</Button>
      <h3 className="font-semibold">交付记录</h3>
      {!list.length && <p className="text-muted">还没有交付任务。</p>}
      <div className="divide-y">
        {list.map(item => (
          <Button key={item.id} variant="ghost" className="flex w-full justify-start text-left"
            onClick={() => open(item.id)}>
            <span className="shrink-0 text-link">{states[item.status]}</span>
            <span className="min-w-0">{item.owner}</span>
            <span className="ml-auto font-mono text-xs text-muted">{item.id.slice(0, 8)}</span>
          </Button>
        ))}
      </div>
    </>
  )
}
