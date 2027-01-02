import { useResume } from '@/app/Recent'
import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'react-router'
import { BookOpen, RefreshCw } from 'lucide-react'
import { BatchHistory, type Batch } from '@/app/BatchProgress'
import { type Space } from '@/app/session'
import { legacy } from '@/transport/api'
import { Button } from '@/ui/button'
import { ShareAction, UploadAction } from './actions'
import { Reader, type Scope } from './Reader'
import { ProjectDocuments } from './ProjectDocuments'
import { libraryApi, message, type Manual } from './api'

export function useLibraryView() {
  return useSearchParams()[0].get('view') === 'library'
}

const labels = { RECEIVED: '等待处理', PROCESSING: '处理中', READY: '可提问', FAILED: '处理失败', EMPTY: '正文为空，请上传新版' }

type PersonalProps = { scope: Scope; joined: Space['joined']; notify: (notice: string) => void }

function Personal({ scope, joined, notify }: PersonalProps) {
  const { api, generation } = scope
  const manuals = useQuery({
    queryKey: [generation, 'me', 'manuals'],
    queryFn: ({ signal }) => api.read<Manual[]>('manuals', signal),
    refetchInterval: query => query.state.data?.some(m => m.versions.some(v =>
      v.status === 'RECEIVED' || v.status === 'PROCESSING')) ? 1500 : false,
  })
  const path = 'workbench/jobs/documents'
  const batches = useQuery({
    queryKey: [generation, 'me', 'document-batches'],
    queryFn: ({ signal }) => api.read<Batch[]>(path, signal),
    retry: false, gcTime: 0, networkMode: 'always', refetchInterval: 3000,
  })
  const [selection, select] = useState<{ manual: string; version: number }[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function submit() {
    if (busy || !selection.length) return
    setBusy(true)
    setError('')
    try {
      await api.write(path, selection)
      select([])
      await batches.refetch()
    } catch (cause) {
      setError(message(cause))
      await manuals.refetch()
    } finally { setBusy(false) }
  }
  async function change(path: string) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await api.write(path, {})
      await manuals.refetch()
    } catch (cause) { setError(message(cause)) }
    finally { setBusy(false) }
  }
  if (manuals.isPending) return <p role="status">正在读取个人资料…</p>
  if (manuals.isError) return <p role="alert">{message(manuals.error)}<Button onClick={() => manuals.refetch()}>重试</Button></p>
  return (
    <>
      <div className="section-head">
        <BookOpen size={18} /><h2>个人手册</h2>
        <Button variant="ghost" className="ml-auto" onClick={() => manuals.refetch()}><RefreshCw size={15} />刷新</Button>
        <UploadAction scope={scope} notify={notify} />
      </div>
      {error && <p role="alert">{error}</p>}
      {!!manuals.data.length && <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button variant="outline" disabled={!selection.length || busy || batches.data?.some(b => ['queued', 'running'].includes(b.state))}
          onClick={submit}>批量处理{selection.length ? '（' + selection.length + '）' : ''}</Button>
        <span className="text-sm text-muted">按选中的上传版本重建段落索引，每批最多 50 份。</span>
        {!!selection.length && <Button variant="ghost" disabled={busy} onClick={() => select([])}>清空选择</Button>}
      </div>}
      {batches.isError ? <p className="text-sm text-muted">暂时无法核对批次进度，请稍后刷新。</p>
        : <BatchHistory generation={generation} jobs={batches.data} />}
      {!manuals.data.length && <p className="empty">暂无个人手册</p>}
      {manuals.data.map(manual => {
        const latest = manual.versions[0]
        const checked = selection.some(item => item.manual === manual.id && item.version === latest.number)
        return (
          <section className="border-b py-4" key={manual.id}>
            <div className="flex flex-wrap items-center gap-3">
              <input type="checkbox" className="mt-0 size-4 p-0" aria-label={'选择 ' + latest.filename + ' V' + latest.number}
                checked={checked} disabled={busy || ['RECEIVED', 'PROCESSING'].includes(latest.status) || (!checked && selection.length >= 50)}
                onChange={e => {
                  const others = selection.filter(item => item.manual !== manual.id)
                  select(e.target.checked ? [...others, { manual: manual.id, version: latest.number }] : others)
                }} />
              <div className="min-w-0 grow">
                <h3 className="font-medium">{manual.filename}</h3>
                <p className="mt-1 text-sm text-muted">V{latest.number} · {latest.filename !== manual.filename && latest.filename + ' · '}{labels[latest.status]}</p>
              </div>
              {manual.latestAvailableVersion &&
                <span className="rounded-md bg-tint px-2 py-1 text-sm text-link">默认提问 V{manual.latestAvailableVersion.number}</span>}
              <UploadAction scope={scope} notify={notify} id={manual.id} title={manual.filename} />
              <Versions joined={joined} notify={notify} manual={manual} scope={scope} busy={busy} change={change} />
            </div>
          </section>
        )
      })}
    </>
  )
}

function Versions({ manual, scope, busy, change, notify, joined }: PersonalProps & {
  manual: Manual; busy: boolean; change: (path: string) => void
}) {
  const resume = useResume()
  const [expanded, setExpanded] = useState(resume?.id === manual.id)
  return (
    <>
      <Button size="sm" variant="outline" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>版本记录</Button>
      {expanded && <div className="basis-full rounded-lg bg-sidebar px-3">
        {manual.versions.map(version => {
          const path = 'manuals/' + manual.id + '/versions/' + version.number
          return (
            <div className="entry flex-wrap last:border-b-0" key={version.number}>
              <span className="min-w-0 grow">V{version.number} · {version.filename}</span>
              <span className="text-sm text-muted">{version.archived ? '已归档' : labels[version.status]}</span>
              {version.status === 'FAILED' &&
                <Button size="sm" disabled={busy} onClick={() => change(path + '/retry')}>重试 V{version.number}</Button>}
              {version.status === 'READY' && <>
                <Reader {...scope} latest={manual.latestAvailableVersion?.number} manualId={manual.id} manual={manual.latestAvailableVersion?.number === version.number ? manual.id : undefined} path={path + '/source'} version={version} />
                {joined.length > 0 && <ShareAction manual={manual.id} scope={scope} notify={notify} version={version} joined={joined} />}
                {!version.archived && manual.manageableVersions.includes(version.number) &&
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => change(path + '/archive')}>归档 V{version.number}</Button>}
              </>}
            </div>
          )
        })}
      </div>}
    </>
  )
}

export function Library({ identity, current, joined, projectsUnavailable }: Space & { projectsUnavailable: boolean }) {
  const [notice, notify] = useState('')
  const client = useQueryClient()
  const api = libraryApi(identity.generation, () => {
    void client.invalidateQueries({ queryKey: [identity.generation, current?.id ?? 'me', 'projects'] })
  }, { account: identity.account, joined })
  const scope = { api, generation: identity.generation, project: current?.id, revision: current?.membershipRevision }
  return (
    <main>
      <div className="content">
        <div className="mb-7 flex flex-wrap items-center gap-3">
          <div className="min-w-0 grow">
            <h1>{current ? '项目资料' : '个人资料'}</h1>
            <p className="mt-2 text-muted">{current ? current.name + ' · 仅显示已共享的资料' : '默认仅自己可读。共享时只发布指定版本。'}</p>
          </div>
          <Button asChild variant="link"><a href={legacy(current ? '/projects.html?project=' + current.id : '/?library')}>打开原工作区</a></Button>
        </div>
        {projectsUnavailable && <p role="alert" className="mb-4 text-sm text-muted">
          暂时无法核对项目权限，个人手册仍可用。恢复后可继续共享。
        </p>}
        {notice && <p role="status" className="mb-4 rounded-lg bg-tint px-3 py-2 text-link">{notice}</p>}
        {current ? <ProjectDocuments scope={scope} notify={notify} />
          : <Personal scope={scope} joined={joined} notify={notify} />}
      </div>
    </main>
  )
}
