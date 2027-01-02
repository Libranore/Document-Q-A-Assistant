import { useResume } from '@/app/Recent'
import { FollowButton } from '@/app/Follows'
import { useState } from 'react'
import { useLocation } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { FolderOpen } from 'lucide-react'
import { Button } from '@/ui/button'
import { FolderOptions, NewFolder, selectStyle, UploadAction } from './actions'
import { message, type Document, type Published } from './api'
import { Reader, type Scope } from './Reader'

type Props = { scope: Scope; notify: (notice: string) => void }

function History({ scope, doc, filtered }: { scope: Scope; doc: Document; filtered: boolean }) {
  const path = 'projects/' + scope.project + '/documents/' + doc.id + '/versions'
  const versions = useQuery({
    refetchInterval: 3000,
    queryKey: [scope.generation, scope.project, 'documents', scope.revision, doc.id, doc.version],
    queryFn: ({ signal }) => scope.api.read<Published[]>(path, signal),
  })
  if (versions.isPending) return <p role="status">核对已发布版本…</p>
  if (versions.isError) return <p role="alert">{message(versions.error)}</p>
  return (
    <div className="basis-full rounded-lg bg-sidebar px-3">
      {versions.data.map(version => (
        <div className="entry flex-wrap last:border-b-0" key={version.number}>
          <span className="grow">V{version.number} · {version.filename}</span>
          <Reader {...scope} latest={doc.version} filtered={filtered} document={doc.id} path={path + '/' + version.number} version={version} />
        </div>
      ))}
    </div>
  )
}

function DocumentRow({ scope, doc, folders, notify, filtered }: Props & { doc: Document; folders: string[]; filtered: boolean }) {
  const client = useQueryClient()
  const resume = useResume()
  const [expanded, setExpanded] = useState(resume?.id === doc.id)
  const [moving, setMoving] = useState(false)
  const [error, setError] = useState('')
  async function move(name: string) {
    if (moving) return
    setError('')
    setMoving(true)
    try {
      await scope.api.write('projects/' + scope.project + '/documents/' + doc.id + '/folder', { name }, 'PUT')
      notify('已移动到' + (name || '项目根目录'))
      await client.invalidateQueries({ queryKey: [scope.generation, scope.project, 'documents'] })
    } catch (cause) { setError(message(cause)) }
    finally { setMoving(false) }
  }
  return (
    <section className="entry flex-wrap">
      <div className="min-w-0 grow">
        <h3 className="font-medium">{doc.filename}</h3>
        <p className="mt-1 text-sm text-muted">V{doc.version} · {doc.knowledge ? '团队知识 · 指定版共享' : doc.sharedPersonal ? '指定版共享' : '项目手册'}</p>
      </div>
      <select className={selectStyle + ' sm:max-w-48'} value={doc.folder ?? ''} disabled={moving}
        aria-label={doc.filename + ' 所在目录'} onChange={event => move(event.target.value)}>
        <FolderOptions folders={folders} />
      </select>
      {!doc.sharedPersonal && !doc.knowledge && <UploadAction scope={scope} notify={notify} id={doc.id} title={doc.filename} />}
      {scope.project && <FollowButton generation={scope.generation} project={scope.project} kind="document" id={doc.id} />}
      <Button size="sm" variant="outline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>版本记录</Button>
      {error && <p role="alert" className="basis-full text-destructive">{error}</p>}
      {expanded && <History scope={scope} doc={doc} filtered={filtered} />}
    </section>
  )
}

export function ProjectDocuments({ scope, notify }: Props) {
  const { api, generation, project } = scope
  const resume = useResume()
  const { state } = useLocation()
  const [chosen, setFolder] = useState<string | undefined | null>(null)
  const root = 'projects/' + project
  const folders = useQuery({
    queryKey: [generation, project, 'folders', scope.revision],
    queryFn: ({ signal }) => api.read<string[]>(root + '/folders', signal),
  })
  const docs = useQuery({
    refetchInterval: 3000,
    queryKey: [generation, project, 'documents', scope.revision],
    queryFn: ({ signal }) => api.read<Document[]>(root + '/documents', signal),
  })
  if (docs.isError || folders.isError) return (
    <p role="alert">{message(docs.error ?? folders.error)}
      <Button variant="link" onClick={() => { void folders.refetch(); void docs.refetch() }}>重试</Button>
    </p>
  )
  if (docs.isPending || folders.isPending) return <p role="status">正在读取项目目录…</p>
  const folderOf = resume?.filtered ? resume.id : state?.folderOf
  const saved = docs.data.find(doc => doc.id === folderOf)
  const folder = chosen === null ? (saved ? saved.folder ?? '' : undefined) : chosen
  const shown = docs.data.filter(doc => folder === undefined || (doc.folder ?? '') === folder)
  return (
    <>
      <div className="section-head">
        <FolderOpen size={18} /><h2>项目目录</h2>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <NewFolder scope={scope} notify={notify} />
          <UploadAction scope={scope} notify={notify} folders={folders.data} folder={folder} />
        </div>
      </div>
      <div className="flex flex-wrap gap-2 py-3">
        {[undefined, '', ...folders.data].map(name => (
          <Button key={JSON.stringify([name])} variant="ghost" size="sm" aria-pressed={folder === name}
            className="max-w-full aria-pressed:bg-tint aria-pressed:text-link" onClick={() => setFolder(name)}>
            {name === undefined ? '全部' : name || '项目根目录'}
          </Button>
        ))}
      </div>
      {!shown.length && <p className="empty">此目录暂无资料，可以上传第一份项目手册。</p>}
      {shown.map(doc => <DocumentRow filtered={folder !== undefined} key={doc.id} scope={scope} notify={notify} doc={doc} folders={folders.data} />)}
    </>
  )
}
