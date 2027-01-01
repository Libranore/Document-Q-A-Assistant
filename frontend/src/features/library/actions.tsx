import { useState, type FormEvent, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { FolderPlus, Share2, Upload } from 'lucide-react'
import type { Space } from '@/app/session'
import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { message, type Version } from './api'
import type { Scope } from './Reader'

export const selectStyle = 'max-w-full rounded-lg border border-input bg-background px-3 py-2 text-sm'

export function FolderOptions({ folders }: { folders: string[] }) {
  return <>
    <option value="">项目根目录</option>
    {folders.map(folder => <option key={folder} value={folder}>{folder}</option>)}
  </>
}

type Command = {
  title: string
  trigger: ReactNode
  confirm: string
  run: (data: FormData) => Promise<unknown>
  children: ReactNode
  disabled?: boolean
  primary?: boolean
  onClose?: () => void
  onSuccess: () => void
}

function Action({ title, trigger, run, children, confirm, disabled, primary, onClose, onSuccess }: Command) {
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    setPending(true)
    setError('')
    try {
      await run(new FormData(event.currentTarget))
      setOpen(false)
      onSuccess()
      onClose?.()
    } catch (cause) { setError(message(cause)) }
    finally { setPending(false) }
  }
  return (
    <Dialog open={open} onOpenChange={value => { if (!pending) { setOpen(value); setError(''); if (!value) onClose?.() } }}>
      <DialogTrigger asChild>
        <Button size={primary ? 'default' : 'sm'} variant={primary ? 'default' : 'outline'}>{trigger}</Button>
      </DialogTrigger>
      <DialogContent className="left-1/2 top-1/2 w-[min(450px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-xl p-6">
        <DialogTitle className="pr-9">{title}</DialogTitle>
        <form onSubmit={submit}>
          <fieldset className="mt-4 min-w-0 space-y-4" disabled={pending}>
            {children}
            {error && <p role="alert" className="text-destructive">{error}</p>}
            <div className="flex justify-end">
              <Button disabled={disabled || pending}>{pending ? '正在提交…' : confirm}</Button>
            </div>
          </fieldset>
        </form>
      </DialogContent>
    </Dialog>
  )
}

type Props = { scope: Scope; notify: (notice: string) => void }

export function UploadAction({ scope, notify, id, title, folders, folder }: Props & {
  id?: string; title?: string; folders?: string[]; folder?: string
}) {
  const client = useQueryClient()
  const { generation, project, api } = scope
  return (
    <Action title={id ? '上传新版' : '上传资料'} primary={!id}
      trigger={<><Upload size={15} />{id ? '上传新版' : '上传资料'}</>} confirm="确认上传"
      run={data => api.upload(data.get('file') as File, project, id, String(data.get('folder') ?? ''))}
      onSuccess={() => {
        notify(project ? '已发布到项目目录' : '已收到文件，请查看处理状态')
        void client.invalidateQueries({ queryKey: [generation, project ?? 'me', project ? 'documents' : 'manuals'] })
      }}>
      <p className="text-muted">{title && <strong>{title} · </strong>}
        {project ? '上传后项目成员可见。' : '仅自己可见，个人更新不会自动共享。'}</p>
      <label className="block">Markdown 文件
        <input name="file" type="file" required accept=".md,.markdown" />
      </label>
      <p className="text-sm text-muted">UTF-8 编码，最大 5 MB</p>
      {folders && !id && <label className="block">上传目录
        <select name="folder" className={selectStyle + ' mt-2 block w-full'} defaultValue={folder}>
          <FolderOptions folders={folders} />
        </select>
      </label>}
    </Action>
  )
}

export function NewFolder({ scope: { generation, project, api }, notify }: Props) {
  const client = useQueryClient()
  return (
    <Action title="新建目录" trigger={<><FolderPlus size={16} />新建目录</>} confirm="确认创建"
      run={data => api.write('projects/' + project + '/folders', { name: data.get('name') })}
      onSuccess={() => {
        notify('已创建目录')
        void client.invalidateQueries({ queryKey: [generation, project, 'folders'] })
      }}>
      <label className="block">目录名称<input name="name" required maxLength={120} pattern=".*\S.*" /></label>
    </Action>
  )
}

export function ShareAction({ scope: { generation, api }, notify, manual, version, joined }: Props & {
  manual: string; version: Version; joined: Space['joined']
}) {
  const [id, setId] = useState('')
  const project = joined.find(item => item.id === id)
  const folders = useQuery({
    queryKey: [generation, id, 'folders', project?.membershipRevision],
    enabled: !!project,
    queryFn: ({ signal }) => api.read<string[]>('projects/' + id + '/folders', signal),
  })
  return (
    <Action onClose={() => setId('')} title="共享指定版本" trigger={<><Share2 size={14} />共享 V{version.number}</>}
      confirm={'确认共享 V' + version.number} disabled={!project || !folders.isSuccess}
      run={data => api.write('projects/' + id + '/shares', {
        manual, version: version.number, folder: data.get('folder'),
      })}
      onSuccess={() => notify('已共享 V' + version.number + ' 至 ' + project?.name)}>
      <p className="font-medium">{version.filename} · V{version.number}</p>
      <p className="text-muted">项目成员可以读取这一版原文。私人会话和后续更新不会共享。重复共享保留原目录。</p>
      <label className="block">目标项目
        <select required className={selectStyle + ' mt-2 block w-full'} value={project?.id ?? ''}
          onChange={event => setId(event.target.value)}>
          <option value="">请选择已加入的项目</option>
          {joined.map(item => <option key={item.id} value={item.id}>{item.name} · {item.id.slice(0, 8)}</option>)}
        </select>
      </label>
      {project && (folders.isError ? <p role="alert">{message(folders.error)}</p>
        : folders.isPending ? <p role="status">读取目录…</p>
        : <label className="block">共享目录
          <select key={id} name="folder" className={selectStyle + ' mt-2 block w-full'}>
            <FolderOptions folders={folders.data} />
          </select>
        </label>)}
    </Action>
  )
}
