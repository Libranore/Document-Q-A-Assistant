import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, CheckCircle2, FilePenLine, ListPlus, MessagesSquare, Upload } from 'lucide-react'
import { projects, RequestError } from '@/transport/api'
import { Button } from '@/ui/button'
import { draftApi, type Command } from '@/features/draft/api'
import { Editor } from '@/features/draft/Editor'
import { useAssistant } from '@/features/history/Assistant'
import { FolderOptions } from '@/features/library/actions'
import { libraryApi } from '@/features/library/api'
import { savePersonal } from '@/features/todos/PersonalEditor'
import type { Space } from './session'

export const shortcuts = [
  { title: '新建待办', icon: ListPlus },
  { title: '上传资料', icon: Upload },
  { title: '新建交付任务', icon: FilePenLine },
  { title: '快捷提问', icon: MessagesSquare },
] as const
export type Action = typeof shortcuts[number]['title']
type Props = Pick<Space, 'current' | 'joined' | 'identity'> & {
  action: Action; back: () => void; close: () => void; busy: boolean; lock: (busy: boolean) => void
}
const field = 'mt-1 block w-full min-w-0 rounded-lg border border-input bg-background px-3 py-2'
const todo = '新建待办'
const draft = '新建交付任务'
const upload = '上传资料'

export function QuickAction({ identity, current, joined, action, back, close, busy, lock }: Props) {
  const client = useQueryClient()
  const assistant = useAssistant()
  const [id, select] = useState(current?.id ?? '')
  const [error, fail] = useState('')
  const [receipt, done] = useState('')
  const scope = useRef<HTMLSelectElement>(null)
  const pending = useRef<AbortController | null>(null)
  const project = joined.find(p => p.id === id)
  const membership = project?.membershipRevision
  const { generation } = identity
  const target = project?.name ?? '个人空间'
  const valid = id ? !!membership : action !== draft
  const name = (p: Space['joined'][number]) => p.name === '个人空间' || joined.some(other => other.id !== p.id && other.name === p.name)
    ? p.name + ' · ' + p.id.slice(0, 8) : p.name
  const library = libraryApi(generation, () => {}, membership)
  useEffect(() => {
    scope.current?.focus()
    return () => pending.current?.abort()
  }, [])
  const folders = useQuery({
    queryKey: [generation, id, 'folders'], enabled: !!project && action === upload && !receipt,
    queryFn: ({ signal }) => library.read<string[]>('projects/' + id + '/folders', signal),
  })
  const sources = useQuery({
    queryKey: [generation, 'quick-draft', id, membership],
    enabled: !!project && action === draft && !receipt,
    queryFn: ({ signal }) => draftApi(id, generation).sources(signal),
    refetchInterval: busy ? false : 5000, refetchOnWindowFocus: 'always',
  })

  async function submit(data?: FormData, command?: Command) {
    if (pending.current || !valid || receipt) return
    const controller = new AbortController()
    pending.current = controller
    const { signal } = controller
    lock(true)
    fail('')
    try {
      // Resolve the exact displayed destination. Never fall back to personal on loss.
      const allowed = await projects(generation, signal)
      if (signal.aborted) return
      if (id && !allowed.some(p => p.id === id && p.accepted && p.membershipRevision === membership && p.name === target))
        throw new RequestError(409)
      if (action === todo && data) {
        await savePersonal(generation, undefined, { ...Object.fromEntries(data), project: id || null }, membership)
        done('已创建待办')
        void client.invalidateQueries({ queryKey: [generation, 'todos'] })
      } else if (action === upload && data) {
        await library.upload(data.get('file') as File, project?.id, undefined, String(data.get('folder') ?? ''))
        done('已上传资料')
        void client.invalidateQueries({ queryKey: [generation, id || 'me', id ? 'documents' : 'manuals'] })
      } else if (action === draft && command?.action === 'save' && membership && sources.data?.revision) {
        await draftApi(id, generation, { membership, sources: sources.data.revision }).submit(command, undefined, signal)
        done('已保存交付草稿')
        void client.invalidateQueries({ queryKey: [generation, id, 'workbench', 'overview'] })
      } else if (action === '快捷提问' && data) {
        const question = String(data.get('question') ?? '').trim()
        if (!question) return fail('请输入问题。')
        if (!assistant.compose(project, question)) return fail('目标会话仍有待处理的问题，请先完成或取消。')
        close()
      }
    } catch (cause) {
      if (signal.aborted) return
      const status = cause instanceof RequestError ? cause.status : 0
      if ([401, 403, 404, 409].includes(status)) {
        fail('目标、权限或来源已变化，请重新核对。')
        if (action === draft) void sources.refetch()
        if (action === upload && id) void folders.refetch()
      } else if (status === 400 || status === 413) {
        fail(action === upload ? '请上传 5 MB 以内的 UTF-8 Markdown 文件。' : '请检查填写的内容。')
      } else fail('暂时无法确认结果，请先查看目标空间，避免重复提交。')
    } finally {
      pending.current = null
      if (!signal.aborted) lock(false)
    }
  }

  if (receipt) return <div role="status" className="grid justify-items-center gap-3 py-6">
    <CheckCircle2 size={30} className="text-link" />
    <h2 className="font-semibold">{receipt}</h2>
    <p className="max-w-full break-all text-sm text-muted">{project ? name(project) : target}{action === todo && ' · 仅本人可见'}</p>
    <Button autoFocus onClick={close}>完成</Button>
  </div>

  return <section className="grid gap-4 text-sm" aria-label={action}>
    <div className="flex items-center gap-2">
      <Button variant="ghost" size="sm" disabled={busy} onClick={back} aria-label="返回快捷操作"><ArrowLeft size={16} /></Button>
      <h2 className="font-semibold">{action}</h2>
    </div>
    <label className="min-w-0 rounded-xl bg-tint p-3">目标空间
      <select className={field} value={id} ref={scope} disabled={busy} onChange={event => {
        select(event.target.value)
        fail('')
      }}>
        <option value="" disabled={action === draft}>{action === draft ? '请选择项目' : '个人空间'}</option>
        {id && !project && <option value={id} disabled>目标已不可用</option>}
        {joined.map(p => <option key={p.id} value={p.id}>{name(p)}</option>)}
      </select>
    </label>
    {action === draft ? !valid ? <p>交付草稿需要选择已加入的项目。</p>
      : sources.isPending ? <p role="status">正在核对仓库权限…</p>
      : sources.isError || !sources.data.revision || !sources.data.sources.length ?
        <p role="alert">没有可用仓库，请核对项目关联和 GitLab 授权。
          <Button variant="link" onClick={() => void sources.refetch()}>重新核对</Button></p> :
        <>
          {sources.data.partial && <p>部分来源暂不可用，仅列出已核实的仓库。</p>}
          <Editor key={id + sources.data.revision + JSON.stringify(sources.data.sources)}
            account={identity.account} sources={sources.data.sources} busy={busy}
            submit={command => void submit(undefined, command)} />
        </>
      : <form onSubmit={event => { event.preventDefault(); void submit(new FormData(event.currentTarget)) }}>
        <fieldset disabled={busy} className="grid min-w-0 gap-3">
          {action === todo ? <>
            <p className="text-muted">待办仅本人可见，关联项目不会共享内容。</p>
            <label>待办标题<input name="title" autoComplete="off" className={field} required maxLength={200} /></label>
            <label>处理原因<textarea name="note" className={field} rows={2} maxLength={1000} placeholder="选填" /></label>
            <label>截止日期（上海时间）<input type="date" name="due" className={field} /></label>
          </> : action === upload ? <div key={id} className="grid min-w-0 gap-3">
            <p className="text-muted">{project ? '上传后项目成员可见。' : '仅自己可见。'}切换空间后需重新选文件。</p>
            {project && (folders.isSuccess ? <label>上传目录<select name="folder" className={field}>
              <FolderOptions folders={folders.data} />
            </select></label> : folders.isError ? <p role="alert">目录不可用。
              <Button type="button" variant="link" onClick={() => void folders.refetch()}>重试</Button></p> : <p>正在核对目录…</p>)}
            <label className="min-w-0">Markdown 文件<input type="file" name="file" accept=".md,.markdown" required className={field} /></label>
            <p className="text-xs text-muted">UTF-8 编码，最大 5 MB</p>
          </div> : <>
            <label>问题内容<textarea className={field} rows={4} name="question" maxLength={500} required /></label>
            <p className="text-muted">在目标空间另开会话，不沿用原选材。交给助手后核对范围，再发送。</p>
          </>}
          <Button type="submit" disabled={!valid || action === upload && !!id && !folders.isSuccess}>
            {busy ? '正在核对…' : action === todo ? '创建待办' : action === upload ? '确认上传' : '交给助手'}
          </Button>
        </fieldset>
      </form>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </section>
}
