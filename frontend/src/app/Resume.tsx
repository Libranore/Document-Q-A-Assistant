import { useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { TaskDetails } from '@/features/work/TaskSummary'
import { Dialog, DialogContent, DialogTitle } from '@/ui/dialog'
import { Button } from '@/ui/button'
import { useWorkspace, type Space } from './session'
import { ResumeContext, useRecent, type Visit } from './Recent'

type Props = Pick<Space, 'identity' | 'current'> & { children: ReactNode }
export function Resume(props: Props) {
  const location = useLocation()
  const params = new URLSearchParams(location.search)
  const key = params.get('resume')
  if (key === null) return props.children
  const visit = /^[a-f0-9-]{36}$/.test(key) ? key : 'invalid'
  return <Checked key={location.key} {...props} visit={visit} view={params.get('view')} />
}

function Checked({ identity, current, children, visit, view }: Props & { visit: string; view: string | null }) {
  const { go } = useWorkspace()
  const result = useRecent<Visit>(identity.generation, visit)
  const item = result.data
  if (result.isPending) return <p role="status">正在核对原位置与访问权限…</p>
  if (result.isError || !item || (item.project ?? undefined) !== current?.id ||
    (item.kind === 'document' ? 'library' : item.kind === 'conversation' ? 'history' : null) !== view) {
    return <main><div className="content" role="alert">原位置已不可用。
      <Button variant="link" onClick={() => go()}>返回个人空间</Button>
    </div></main>
  }
  return <Authorized identity={identity} current={current} item={item}>{children}</Authorized>
}

// Recheck access continuously, but a new publication must never interrupt the active reader.
function Authorized({ identity, current, children, item }: Props & { item: Visit }) {
  const { go } = useWorkspace()
  const navigate = useNavigate()
  const [reading, confirm] = useState(item.version === item.latest)
  if (!reading) {
    return <main><div className="content space-y-4">
      <h1>版本已变，请复核</h1>
      <p>{item.title} · 上次阅读 V{item.version}，当前版本 V{item.latest}。继续阅读将保留原版。</p>
      <Button onClick={() => confirm(true)}>继续查看 V{item.version}</Button>
      <Button variant="ghost" onClick={() => go()}>返回个人空间</Button>
    </div></main>
  }
  const close = (open: boolean) => {
    if (!open) void navigate('/p/' + current?.id, { replace: true })
  }
  return <ResumeContext.Provider value={item}>
    {children}
    {item.kind === 'task' && current && <Dialog open onOpenChange={close}>
      <DialogContent className="inset-y-0 right-0 max-h-dvh w-full p-5 sm:w-[480px] sm:p-7">
        <DialogTitle className="pr-10 text-xl">任务摘要</DialogTitle>
        <TaskDetails generation={identity.generation} revision={item.key} projectName={current.name}
          task={{ projectId: current.id, taskId: item.id }} setOpen={close} />
      </DialogContent>
    </Dialog>}
  </ResumeContext.Provider>
}
