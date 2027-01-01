import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { Gitlab, Settings } from 'lucide-react'
import { RequestError, type Identity } from '@/transport/api'
import { changeGitLab, gitLabIdentity, type GrantAction } from '@/transport/identity'
import { useWorkspace } from './session'
import { themes } from './preferences'
import { DefaultDetail } from '@/features/history/Detail'
import { Button } from '@/ui/button'

// Match the legacy project page. Share one channel per document so invalidation
// reaches other tabs without also discarding the freshly revalidated dialog.
const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('gitlab-binding')

export function useBindingChanges(onChange: () => void) {
  useEffect(() => {
    const renew = () => onChange()
    channel?.addEventListener('message', renew)
    if (new URLSearchParams(location.search).get('oauth') === 'connected')
      channel?.postMessage('invalidate')
    return () => channel?.removeEventListener('message', renew)
  }, [onChange])
}

const messages = new Map([
  ['cancelled', '已取消授权。'],
  ['failed', '未能完成授权。请检查 GitLab 连接并重试。'],
  ['conflict', '绑定冲突。换用其他身份前请先解绑。'],
])

type Props = { identity: Identity; current?: { id: string }; onChange: () => void }

function Appearance() {
  const { theme, setTheme, settings, save } = useWorkspace()
  return <section className="space-y-2">
    <h3>外观与个人偏好</h3>
    <div role="group" aria-label="外观主题" className="flex flex-wrap gap-2">
      {themes.map(value => <Button key={value} size="sm" aria-pressed={theme === value}
        variant={theme === value ? 'default' : 'outline'} onClick={() => setTheme(value)}>{value}</Button>)}
    </div>
    {settings.isError && <p role="alert">偏好读取失败。<Button variant="link" onClick={() => settings.refetch()}>重试</Button></p>}
    {save.isError && <p role="alert">偏好未能保存，请重试。</p>}
  </section>
}

export function IdentityDialog(props: Omit<Props, 'onChange'>) {
  const [result, setResult] = useState(() => new URLSearchParams(location.search).get('oauth'))
  const [open, setOpen] = useState(!!result)
  useEffect(() => {
    if (!result) return
    history.replaceState(history.state, '', location.pathname)
  }, [result])
  return (
    <Dialog open={open} onOpenChange={value => { setOpen(value); setResult(null) }}>
      <DialogTrigger asChild>
        <Button variant="ghost" className="nav-item"><Settings size={18} />账号设置</Button>
      </DialogTrigger>
      <DialogContent className="left-1/2 top-1/2 w-[min(460px,92vw)] -translate-x-1/2 -translate-y-1/2 space-y-4 rounded-xl p-6">
        <DialogTitle>账号设置</DialogTitle>
        <p className="text-muted">{props.identity.account} · 个人账号</p>
        {result && messages.has(result) && <p role="alert">{messages.get(result)}</p>}
        <Appearance />
        <DefaultDetail identity={props.identity} />
        <GitLabSettings {...props} onChange={() => {
          // Reload this space with a fresh session check, with no retained protected observers.
          window.location.replace(location.pathname + '?oauth=updated')
        }} />
      </DialogContent>
    </Dialog>
  )
}

export function GitLabSettings({ identity, current, onChange }: Props) {
  const { generation } = identity
  const binding = useQuery({
    queryKey: [generation, 'gitlab'],
    queryFn: ({ signal }) => gitLabIdentity(generation, signal),
    retry: false, gcTime: 0, refetchOnWindowFocus: false,
  })
  const [pending, setPending] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState('')
  const token = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (error && !pending) token.current?.focus()
  }, [error, pending])
  const status = binding.data
  useEffect(() => {
    if (status?.expired) channel?.postMessage('invalidate')
  }, [status?.expired])
  if (binding.isPending) return <p role="status">正在核对授权…</p>
  if (!status || binding.isError) return <p role="alert">无法核对授权。<Button onClick={onChange}>重新核对账号</Button></p>

  async function save(grant: GrantAction) {
    if (!status || pending) return
    setPending(true)
    setError('')
    try {
      const url = await changeGitLab(generation, status.revision, grant)
      if (url) window.location.assign(url)
      else {
        channel?.postMessage('invalidate')
        onChange()
      }
    } catch (cause) {
      const code = cause instanceof RequestError ? cause.status : 0
      if (code === 401) return onChange()
      setError(code === 409 ? '绑定已变化或账号冲突。请重新核对，换号前先解绑原身份。'
        : code === 403 ? '无法核实身份或只读权限，请检查令牌。' : '授权操作失败，请检查连接后重试。')
      setPending(false)
    }
  }

  const name = status.gitlab?.username
  const path = current ? '/workbench/p/' + current.id : '/workbench/'
  return (
    <section className="space-y-4">
      <h3 className="flex items-center gap-2 font-semibold"><Gitlab size={18} />个人 GitLab 授权</h3>
      <div className="space-y-1 rounded-lg bg-sidebar p-4">
        <p>{name ? '@' + name + ' · ' + (status.method === 'TOKEN' ? '个人令牌' : 'OAuth 2.0') : '尚未绑定 GitLab'}</p>
        <p className="text-sm text-muted">{status.expired
          ? '授权已失效，相关读取与同步已暂停。请用原账号重新授权。'
          : '仅读取本人有权查看的需求、合并请求和测试依据。本地资料无需授权。'}</p>
      </div>
      {status.oauthConfigured
        ? <Button disabled={pending} onClick={() => save({ action: 'authorize', returnTo: path })}>
            {name ? (status.method === 'TOKEN' ? '改用 OAuth' : '重新授权 GitLab') : '连接 GitLab'}
          </Button>
        : <p>尚未配置 OAuth，可在高级选项中使用个人令牌。</p>}
      <details>
        <summary className="cursor-pointer font-medium">高级选项</summary>
        <form className="mt-3 space-y-3" onSubmit={event => {
          event.preventDefault()
          const input = token.current!
          const value = input.value
          input.value = ''
          void save({ action: 'token', token: value })
        }}>
          <label className="block">个人只读令牌
            <input type="password" ref={token} required autoComplete="off" disabled={pending} />
          </label>
          <p className="text-sm text-muted">仅授予 read_api 权限。核实通过后将替换原个人授权方式。</p>
          <Button disabled={pending} variant="outline">使用个人令牌</Button>
        </form>
      </details>
      {name && <div className="space-y-3 border-t pt-4">
        {confirm ? <>
          <p>确认解绑 @{name}？所有使用该个人授权的项目将停止同步。项目关联和历史记录会保留。</p>
          <Button variant="outline" disabled={pending} onClick={() => setConfirm(false)}>取消</Button>
          <Button variant="outline" className="ml-2 text-destructive" disabled={pending}
            onClick={() => save({ action: 'unbind' })}>确认解绑</Button>
        </> : <Button variant="link" className="px-0 text-destructive" disabled={pending}
          onClick={() => setConfirm(true)}>解绑账号</Button>}
      </div>}
      {pending && <p role="status">正在处理…</p>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </section>
  )
}
