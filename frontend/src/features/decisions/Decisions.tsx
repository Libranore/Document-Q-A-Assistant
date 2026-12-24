import { useEffect, useState } from 'react'
import { BookOpen, CheckCircle2, FileText, MessagesSquare } from 'lucide-react'
import { type Identity, type Project } from '@/transport/api'
import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { review, type Entry, type Review, type Selection } from './api'

type Props = { identity: Identity; project: Project }
const sections = [
  ['original', '原需求', FileText],
  ['proposal', '修改建议', MessagesSquare],
  ['approved', '已批准的决定', CheckCircle2],
] as const
const all = { business: '', asOf: '' }
const time = (iso: string) => new Date(iso).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })

export function Decisions(props: Props) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline"><BookOpen size={16} />需求与决定</Button>
      </DialogTrigger>
      <DialogContent className="left-1/2 top-1/2 w-[min(1120px,95vw)] -translate-x-1/2 -translate-y-1/2 rounded-xl p-4 sm:p-6">
        <DialogTitle className="mb-1 break-words pr-9">需求与决定 · {props.project.name}</DialogTitle>
        <Panel key={props.project.id + props.identity.generation} {...props} />
      </DialogContent>
    </Dialog>
  )
}

function Panel({ identity, project }: Props) {
  const [filters, setFilters] = useState<Selection>(all)
  const [applied, setApplied] = useState<Selection>(all)
  const [data, setData] = useState<Review>()
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let active: AbortController | undefined
    const clear = () => {
      active?.abort()
      active = undefined
      setData(undefined)
    }
    const load = async () => {
      if (document.hidden || active) return
      const request = new AbortController()
      active = request
      try {
        const next = await review(project.id, identity.generation, applied, request.signal)
        if (request.signal.aborted) return
        setData(next)
        setFailed(false)
        setFilters(previous => previous.business && !next.businesses.includes(previous.business)
          ? { ...previous, business: '' } : previous)
      } catch {
        if (request.signal.aborted) return
        setData(undefined)
        setFilters(previous => ({ ...previous, business: '' }))
        setFailed(true)
      } finally {
        if (active === request) active = undefined
      }
    }
    const resume = () => { clear(); void load() }
    void load()
    const interval = window.setInterval(load, 5000)
    window.addEventListener('pagehide', clear)
    window.addEventListener('pageshow', resume)
    document.addEventListener('visibilitychange', resume)
    return () => {
      active?.abort()
      clearInterval(interval)
      window.removeEventListener('pagehide', clear)
      window.removeEventListener('pageshow', resume)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [identity.generation, project.id, applied])

  const missing = applied.business && !data?.businesses.includes(applied.business)
  return (
    <>
      <p className="text-sm text-muted">仅列出你能核实的项目资料和已同步版本。日期截至北京时间当天结束。</p>
      <form className="my-4 flex flex-wrap items-end gap-3" onSubmit={event => {
        event.preventDefault()
        setFailed(false)
        setData(undefined)
        setApplied({ ...filters })
      }}>
        <label className="grid min-w-0 gap-1 text-sm">小业务
          <select className="min-h-9 max-w-56 rounded-lg border bg-background px-2" value={filters.business}
            onChange={event => setFilters({ ...filters, business: event.target.value })}>
            <option value="">全部业务</option>
            {data?.businesses.map(name => <option key={name}>{name}</option>)}
          </select>
        </label>
        <label className="grid gap-1 text-sm">截止日期
          <input type="date" className="min-h-9 rounded-lg border bg-background px-2" value={filters.asOf}
            onChange={event => setFilters({ ...filters, asOf: event.target.value })} />
        </label>
        <Button type="submit">查证</Button>
        <Button type="button" variant="ghost" onClick={() => {
          setFilters(all); setData(undefined); setApplied({ ...all }); setFailed(false)
        }}>重置</Button>
      </form>
      {failed ? <p role="alert">无法核实当前权限或来源，请重新查证。</p>
        : !data ? <p role="status">正在核实来源…</p>
        : missing ? <p role="status">该时点没有可核实的所选业务，请重新选择。</p>
        : <>
          <p className="mb-3 text-sm text-muted">{applied.business || '全部业务'} · {applied.asOf ? '截至 ' + applied.asOf : '当前'} · 讨论和个人批准不能证明整体获批</p>
          <div className="grid gap-4 lg:grid-cols-3">
            {sections.map(([category, title, Icon]) => {
              const items = data.entries.filter(e => e.category === category)
              return (
                <section key={category} aria-label={title} className="min-w-0">
                  <h2 className="mb-2 flex items-center gap-2"><Icon size={17} className="text-link" />{title}</h2>
                  {items.map(entry => <RecordCard key={JSON.stringify(entry.ref)} entry={entry} />)}
                  {!items.length && <p className="rounded-lg border border-dashed p-4 text-sm text-muted">暂无可核实记录</p>}
                </section>
              )
            })}
          </div>
        </>}
    </>
  )
}

function RecordCard({ entry }: { entry: Entry }) {
  const { ref } = entry
  const source = ref.kind === 'SHARED' ? '项目资料' :
    ref.repository + (ref.mr ? ' · MR !' + ref.mr : '')
  return (
    <article className="mb-3 min-w-0 space-y-2 rounded-xl border p-3 text-sm [overflow-wrap:anywhere]">
      <p className="text-xs text-muted">{source} · {ref.sha.slice(0, 8)}</p>
      <b>{ref.path}</b>
      <p className="whitespace-pre-wrap">{entry.text}</p>
      <p className="text-xs text-link">{entry.status} · {entry.business}</p>
      <details>
        <summary className="cursor-pointer text-sm text-link">查看依据</summary>
        <div className="mt-2 space-y-1 border-t pt-2 text-xs text-muted">
          <p>版本 {ref.sha}</p>
          <p>记录时间 {time(ref.at)}</p>
          {ref.repositoryId && <p>仓库编号 {ref.repositoryId}</p>}
          {ref.kind === 'SHARED' && <p>资料编号 {ref.blob}</p>}
          {entry.actor && <p>参与人 {entry.actor}</p>}
          {entry.observed && <p>依据时间 {time(entry.observed)}</p>}
          {entry.rules && <p>{entry.rules}</p>}
          {/^https?:\/\//.test(entry.url) && <a className="text-link underline" href={entry.url}
            target="_blank" rel="noreferrer">{ref.kind === 'ISSUE' ? '打开当前 GitLab 需求' : '打开 GitLab 来源'}</a>}
        </div>
      </details>
    </article>
  )
}
