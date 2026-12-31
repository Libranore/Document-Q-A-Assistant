import { useState, type FormEvent } from 'react'
import { Plus, Settings2, UserPlus } from 'lucide-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { RequestError, type Identity, type Project } from '@/transport/api'
import { useWorkspace } from '@/app/session'
import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'

type Props = { identity: Identity; project: Project }
type Member = { account: string; accepted: boolean; membershipRevision: string }

const modal = 'left-1/2 top-1/2 w-[min(460px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-xl p-6'

async function projectRequest<T = void>(identity: Identity, path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch('/api/projects' + path, {
    ...options, redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', ...options.headers, 'X-Session-Generation': identity.generation },
  })
  if (!response.ok) throw new RequestError(response.status)
  return options.method === 'DELETE' ? undefined as T : response.json()
}

function useCommand(identity: Identity) {
  const client = useQueryClient()
  const { notifyTabs } = useWorkspace()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function submit(command: () => Promise<void>, conflict: string, missing: string) {
    if (pending) return
    setError('')
    setPending(true)
    try {
      await command()
      notifyTabs?.()
      await client.invalidateQueries({ predicate: query =>
        query.queryKey[0] === identity.generation && query.queryKey[2] === 'projects' })
    } catch (error) {
      const status = error instanceof RequestError ? error.status : 0
      setError(status === 409 ? conflict : status === 404 ? missing :
        status === 403 ? '没有操作权限。' : status === 401 ? '请重新登录。' :
        status === 400 ? '请核对输入内容。' : '操作结果未知，请刷新核对后再试。')
    } finally {
      setPending(false)
    }
  }
  return { pending, error, submit, clear: () => setError('') }
}

export function CreateProject({ identity }: { identity: Identity }) {
  const { go } = useWorkspace()
  const { pending, error, submit, clear } = useCommand(identity)
  const [open, setOpen] = useState(false)
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const name = new FormData(event.currentTarget).get('name')
    void submit(async () => {
      const project = await projectRequest<Project>(identity, '', { method: 'POST', body: JSON.stringify({ name }) })
      setOpen(false)
      go(project.id)
    }, '会话已变化，请刷新。', '创建失败，请刷新。')
  }
  return (
    <Dialog open={open} onOpenChange={value => { if (!pending) { setOpen(value); clear() } }}>
      <DialogTrigger asChild>
        <Button size="sm" className="ml-auto"><Plus size={15} />创建项目</Button>
      </DialogTrigger>
      <DialogContent className={modal}>
        <DialogTitle className="mb-5">创建项目</DialogTitle>
        <form onSubmit={create} className="grid gap-4">
          <label>项目名称<input name="name" maxLength={120} required pattern=".*\S.*" /></label>
          {error && <p role="alert" className="text-destructive">{error}</p>}
          <Button disabled={pending}>创建并进入</Button>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function AcceptInvitation({ identity, project }: Props) {
  const { go } = useWorkspace()
  const { pending, error, submit } = useCommand(identity)
  function accept() {
    void submit(async () => {
      await projectRequest(identity, '/' + project.id + '/accept', {
        method: 'POST', body: '{}', headers: { 'X-Membership-Revision': project.membershipRevision },
      })
      go(project.id)
    }, '此邀请已处理，请刷新项目列表。', '该邀请已失效，请联系创建者重新邀请。')
  }
  return (
    <div className="ml-auto">
      <Button variant="outline" size="sm" disabled={pending} onClick={accept}>接受邀请</Button>
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
  )
}

export function Management({ identity, project }: Props) {
  const [open, setOpen] = useState(false)
  if (identity.account !== project.creator) return null
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" className="ml-auto" variant="outline"><Settings2 size={15} />项目管理</Button>
      </DialogTrigger>
      <DialogContent className={modal}>
        <DialogTitle>项目管理</DialogTitle>
        <Editor identity={identity} project={project} />
      </DialogContent>
    </Dialog>
  )
}

function Editor({ identity, project }: Props) {
  const { pending, error, submit } = useCommand(identity)
  const path = '/' + project.id
  const [expectedName, setExpectedName] = useState(project.name)
  const [notice, setNotice] = useState('')
  const [removing, setRemoving] = useState<Member>()
  const members = useQuery({
    queryKey: [identity.generation, project.id, 'members'],
    queryFn: ({ signal }) => projectRequest<Member[]>(identity, path + '/members', { signal }),
    refetchInterval: 2000,
  })

  function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setNotice('')
    const name = new FormData(event.currentTarget).get('name')
    void submit(async () => {
      const updated = await projectRequest<Project>(identity, path, {
        method: 'PATCH', body: JSON.stringify({ name, expectedName }),
      })
      setExpectedName(updated.name)
      setNotice('已保存项目名称')
    }, '名称已变化，请关闭并重新打开项目管理后核对。', '项目已不可用。')
  }

  function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setNotice('')
    const form = event.currentTarget
    const account = String(new FormData(form).get('account')).trim()
    void submit(async () => {
      await projectRequest(identity, path + '/members', { method: 'POST', body: JSON.stringify({ account }) })
      form.reset()
      setNotice('已发出邀请')
      await members.refetch()
    }, '该账号已邀请或已经加入，请核对成员列表。', '找不到此账号，请核对助手账号。')
  }

  function remove(member: Member) {
    setNotice('')
    void submit(async () => {
      await projectRequest(identity, path + '/members?account=' + encodeURIComponent(member.account), {
        method: 'DELETE', headers: {
          'X-Expected-Accepted': String(member.accepted), 'X-Membership-Revision': member.membershipRevision,
        },
      })
      setRemoving(undefined)
      setNotice(member.accepted ? '已移除成员' : '已撤回邀请')
      await members.refetch()
    }, '状态已变化，请重新核对。', '成员或邀请已失效。')
  }

  return (
    <div className="mt-4 grid gap-5">
      <form className="flex items-end gap-2" onSubmit={rename}>
        <label className="grow">项目名称
          <input name="name" required defaultValue={expectedName} maxLength={120} pattern=".*\S.*" />
        </label>
        <Button variant="outline" disabled={pending}>保存名称</Button>
      </form>
      <form className="flex items-end gap-2" onSubmit={invite}>
        <label className="grow">受邀账号
          <input name="account" required maxLength={64} placeholder="输入助手账号" pattern=".*\S.*" />
        </label>
        <Button disabled={pending}><UserPlus size={16} />邀请成员</Button>
      </form>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {notice && <p role="status" className="text-link">{notice}</p>}
      <section>
        <h2 className="border-b pb-2">项目成员</h2>
        {members.isPending ? <p role="status">正在读取成员…</p>
          : members.isError ? <p role="alert">无法核对成员。<Button onClick={() => members.refetch()}>重试</Button></p>
          : members.data.map(member => {
            const creator = member.account === project.creator
            const action = member.accepted ? '移除' : '撤回邀请'
            return (
              <div className="entry flex-wrap" key={member.account}>
                <span className="min-w-0 flex-1">{member.account}</span>
                <span className="text-sm text-muted">{creator ? '创建者' : member.accepted ? '已加入' : '待接受'}</span>
                {!creator && <Button size="sm" variant="link" disabled={pending}
                  aria-label={action + ' ' + member.account} onClick={() => setRemoving(member)}>{action}</Button>}
                {removing?.account === member.account && removing.accepted === member.accepted &&
                  removing.membershipRevision === member.membershipRevision && (
                  <div className="w-full rounded-lg bg-sidebar p-3">
                    <p>{member.accepted ? '移除后该成员将失去访问权限，项目共享版本会保留。' : '撤回后原邀请将失效。'}</p>
                    <div className="mt-2 flex justify-end gap-2">
                      <Button variant="ghost" disabled={pending} onClick={() => setRemoving(undefined)}>取消</Button>
                      <Button disabled={pending} onClick={() => remove(member)}>确认{action}</Button>
                    </div>
                  </div>
                )}
              </div>
            )
          })}
      </section>
    </div>
  )
}
