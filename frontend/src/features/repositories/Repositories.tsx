import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { GitBranch, RefreshCw, Plus, Unlink } from 'lucide-react'
import { legacy, RequestError, type Identity, type Project } from '@/transport/api'
import { BatchHistory } from '@/app/BatchProgress'
import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { repositoryApi, type Action, type Coverage } from './api'

type Props = { identity: Identity; project: Project }

export function Repositories(props: Props) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm"><GitBranch size={16} />仓库与同步</Button>
      </DialogTrigger>
      <DialogContent className="left-1/2 top-1/2 w-[min(660px,94vw)] -translate-x-1/2 -translate-y-1/2 rounded-xl p-5 sm:p-6">
        <DialogTitle className="mb-2 pr-8">GitLab 只读来源</DialogTitle>
        <Panel key={props.identity.generation + props.project.id} {...props} />
      </DialogContent>
    </Dialog>
  )
}

function Panel({ identity, project }: Props) {
  const api = useMemo(() => repositoryApi(project.id, identity.generation), [project.id, identity.generation])
  const [snapshot, setSnapshot] = useState<Coverage>()
  const [choosing, setChoosing] = useState(false)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const active = useRef<AbortController | null>(null)
  const writing = useRef(false)

  const load = useCallback(async (choices: boolean, write?: { action: Action; from: Coverage; ids: string[] }) => {
    if (writing.current) return
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    const { signal } = controller
    setError('')
    if (write) {
      writing.current = true
      setBusy(write.action === 'sync' ? '正在同步可读仓库…' : write.action === 'background' ? '正在提交后台同步…' : '正在更新关联…')
      setMessage('')
      setSnapshot(undefined)
    }
    try {
      if (write) {
        try { await api.change(write.action, write.from, write.ids, signal) }
        finally { window.dispatchEvent(new Event('repository-access-changed')) }
      }
      const next = await api.read(choices, signal)
      if (signal.aborted) return
      setSnapshot(next)
      setChoosing(choices && next.authorized)
      if (write) setMessage(write.action === 'sync' ? '已复核同步结果' :
        write.action === 'background' ? '已提交后台同步' : write.action === 'associate' ? '已更新仓库关联' : '已解除关联')
    } catch (reason) {
      if (signal.aborted) return
      setSnapshot(undefined)
      setChoosing(false)
      setMessage('')
      const status = reason instanceof RequestError ? reason.status : 0
      setError(status === 409 && write?.action === 'detach' ? '关联有变化或仍有交付任务依赖该仓库，请重新核对。'
        : [401, 403, 404, 409].includes(status) ? '无法确认当前权限，请重新核对成员资格和个人授权。'
        : '暂时无法核实仓库状态，请稍后刷新。')
    } finally {
      if (active.current === controller) {
        active.current = null
        writing.current = false
        setBusy('')
      }
    }
  }, [api])

  useEffect(() => {
    void load(false)
    return () => { active.current?.abort() }
  }, [load])

  // Only recheck the open panel. A status read never triggers a full sync.
  useEffect(() => {
    const refresh = () => {
      if (!document.hidden && !active.current) void load(choosing)
    }
    const timer = window.setInterval(refresh, 3000)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [load, choosing])

  return (
    <>
      <p className="text-sm text-muted">仅显示你有权读取的仓库。项目关联与个人授权分别管理。</p>
      {error && <p role="alert" className="mt-4">{error}</p>}
      {(message || busy || (!snapshot && !error)) &&
        <p role="status" className="mt-3 text-link">{busy || message || '正在核对仓库权限…'}</p>}
      {snapshot && <Sources
        key={JSON.stringify([snapshot.instance, snapshot.revision, choosing, snapshot.choices,
          snapshot.repositories.map(r => [r.id, r.path])])}
        generation={identity.generation} refresh={() => load(choosing)}
        data={snapshot} owner={project.creator === identity.account} choosing={choosing}
        choose={value => { setMessage(''); void load(value) }}
        change={(action, ids) => void load(false, { action, ids, from: snapshot })} />}
      <div className="mt-5 flex flex-wrap items-center gap-2 border-t pt-4">
        <Button size="sm" variant="outline" onClick={() => void load(choosing)} disabled={!!busy}>
          <RefreshCw size={14} />刷新状态
        </Button>
        <Button asChild size="sm" variant="link" className="ml-auto">
          <a href={legacy('/projects.html?account')}>管理个人授权</a>
        </Button>
      </div>
    </>
  )
}

type SourceProps = {
  generation: string; refresh: () => Promise<void>
  data: Coverage; owner: boolean; choosing: boolean
  choose: (value: boolean) => void; change: (action: Action, ids: string[]) => void
}

function Sources({ generation, refresh, data, owner, choosing, choose, change }: SourceProps) {
  const [selected, setSelected] = useState<string[]>([])
  const [remove, setRemove] = useState<string>()
  const { authorized, legacy: limited, paused, partial, repositories, choices } = data
  const failed = repositories.some(r => r.failed || (!r.connected && r.lastSuccess))
  return (
    <div className="mt-4">
      <div className="mb-3 break-all text-sm text-muted">{data.instance}</div>
      {limited && <p className="mb-2">旧项目授权仅适用于原仓库。</p>}
      {!authorized && <p className="mb-2">个人授权未连接或已过期。请在账号设置中核对。</p>}
      {paused && <p className="mb-2">本项目已暂停同步，请在个人授权中恢复。</p>}
      {choosing ? (
        <fieldset>
          <legend className="mb-2 font-semibold">选择仓库 · 重新选择同一编号可修正路径</legend>
          {choices.map(repo => {
            const linked = repositories.some(r => r.id === repo.id && r.path === repo.path)
            return (
              <label key={repo.id} className="flex items-center gap-3 border-t py-3">
                <input type="checkbox" disabled={linked} checked={linked || selected.includes(repo.id)}
                  onChange={event => setSelected(event.target.checked
                    ? [...selected, repo.id] : selected.filter(id => id !== repo.id))} />
                <span className="break-all">{repo.path}</span>
                <small className="ml-auto shrink-0 text-muted">{linked && '已关联 '}#{repo.id}</small>
              </label>
            )
          })}
          {!choices.length && <p className="empty">当前授权下没有可选仓库。</p>}
          <div className="mt-3 flex gap-2">
            <Button onClick={() => change('associate', selected)} disabled={!selected.length}>确认关联</Button>
            <Button variant="outline" onClick={() => choose(false)}>取消</Button>
          </div>
        </fieldset>
      ) : (
        <>
          <p className="mb-3 rounded-lg bg-tint p-3 text-sm text-link">
            {partial ? '覆盖不完整，仅显示已核实的可读来源。' :
              repositories.length ? '当前可读仓库已同步。' : '暂无可展示的关联仓库。'}
          </p>
          {repositories.map(repo => (
            <div key={repo.id} className="border-t py-3">
              <div className="flex flex-wrap items-center gap-2">
                <GitBranch size={16} className="text-link" /><b className="break-all">{repo.path}</b>
                <small className="text-muted">#{repo.id}</small>
                {owner && <Button size="sm" variant="ghost" className="ml-auto"
                  aria-label={'解除关联 ' + repo.path} onClick={() => setRemove(repo.id)}>
                  <Unlink size={14} />解除关联
                </Button>}
              </div>
              <div className="mt-1 text-sm text-muted">
                {repo.connected ? '已同步' : repo.failed ? '同步失败' : repo.lastSuccess ? '待重新同步' : '等待首次同步'}
                {repo.lastSuccess && <time dateTime={repo.lastSuccess}> · 最近成功 {new Date(repo.lastSuccess).toLocaleString('zh-CN')}</time>}
              </div>
              {remove === repo.id && <div className="mt-3 rounded-lg bg-tint p-3">
                <p className="mb-2">解除后，本项目将停止同步该仓库。个人授权保持不变。</p>
                <Button size="sm" onClick={() => change('detach', [repo.id])}>确认解除</Button>
                <Button size="sm" variant="ghost" onClick={() => setRemove(undefined)}>取消</Button>
              </div>}
            </div>
          ))}
          <div className="mt-3 flex flex-wrap gap-2">
            {owner && authorized && <Button variant="outline" onClick={() => choose(true)}><Plus size={16} />关联仓库</Button>}
            {!paused && repositories.length > 0 && (authorized || limited) &&
              <Button variant="outline" disabled={data.batches?.some(b => ['queued', 'running'].includes(b.state))}
                onClick={() => change('background', repositories.map(r => r.id))}>后台同步</Button>}
            {!paused && (authorized || limited) && (repositories.length > 0 || partial) &&
              <Button onClick={() => change('sync', [])}>{failed ? '重试同步' : '立即同步'}</Button>}
          </div>
          <BatchHistory generation={generation} refresh={refresh} jobs={data.batches} />
        </>
      )}
    </div>
  )
}
