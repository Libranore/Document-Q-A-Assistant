import { useFold } from '@/app/Fold'
import { PersonalEditor, savePersonal, type Plan } from './PersonalEditor'
import { RequestError } from '@/transport/api'
import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ListChecks, Pin } from 'lucide-react'
import { useWorkspace, type Space } from '@/app/session'
import { TaskDetails } from '@/features/work/TaskSummary'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { Button } from '@/ui/button'

type Item = {
  task: string; project: string | null; account: string | null; role: 'confirm' | 'evidence' | 'issue' | 'review' | 'follow' | 'personal'; cycle: number
  personal?: Plan['personal']
  gitlab?: { repository: string; iid: number; title: string; url: string }
  priority: string; reason: string; status: string; due?: string; at?: string
  closed: boolean; unassigned: boolean; plan?: { version: number; term: number; assignee?: string }
}
type Page = { items: Item[]; pins?: string[]; count: number; zone: string; coverage: string; nextCursor?: string }
const label = { personal: '手动', confirm: '确认', evidence: '补证', issue: 'GitLab Issue', review: 'MR 审阅', follow: 'MR 跟进' }
const title = (i: Item) => i.personal ? i.personal.title : i.gitlab
  ? i.gitlab.repository + (i.role === 'issue' ? '#' : '!') + i.gitlab.iid + ' ' + i.gitlab.title
  : i.task.slice(0, 8)
const key = (item: Item) => [item.task, item.role, item.cycle].join('/')
const filters = { all: '全部', today: '今天', overdue: '逾期', pending: '待确认', completed: '已完成' }
const endpoint = '/api/workbench/todos'

export function Todos({ identity, joined }: Space) {
  const { go } = useWorkspace()
  const { folded, toggle } = useFold('todos')
  const client = useQueryClient()
  const [editor, edit] = useState<{ original?: Plan }>()
  const [preview, show] = useState('')
  const [selected, select] = useState('')
  const [params, set] = useState<Record<string, string>>({})
  const [message, notify] = useState('')
  const [saving, save] = useState(false)
  const headers = { 'X-Session-Generation': identity.generation }
  const list = useQuery({
    queryKey: [identity.generation, 'todos', joined.map(p => p.id), params], meta: { live: 'todos', params },
    queryFn: async ({ signal }): Promise<Page> => {
      const res = await fetch(endpoint + '?' + new URLSearchParams(params),
        { headers, signal, cache: 'no-store', redirect: 'error' })
      if (!res.ok) throw new Error()
      return res.json()
    },
  })
  function change(field: string, value: string) {
    const next = { ...params }
    delete next.cursor
    if (value) next[field] = value
    else delete next[field]
    set(next)
    select('')
    notify('')
  }
  const names = new Map(joined.map(p => [p.id, p.name]))
  const space = (i: Item) => i.project ? names.get(i.project) : '个人空间'
  const rows = list.isSuccess && Array.isArray(list.data.items)
    ? list.data.items.filter(i => i.project ? names.has(i.project) : i.personal) : []
  const latest = rows.find(i => i.task === editor?.original?.task)
  const refresh = () => client.invalidateQueries({ queryKey: [identity.generation, 'todos'] })
  const pinned = new Set(list.data?.pins)
  async function togglePin(item: Item) {
    if (saving) return
    save(true)
    notify('')
    const enabled = !pinned.has(key(item))
    try {
      const result = await fetch(endpoint + '/pin', {
        headers: { ...headers, 'Content-Type': 'application/json' }, method: 'POST', redirect: 'error',
        body: JSON.stringify({ key: key(item), enabled }),
      })
      if (!result.ok) throw new Error()
      if (params.cursor) change('cursor', '')
      select(key(item))
      notify(enabled ? '工作已置顶，优先级不变' : '已取消置顶')
    } catch { notify('未能确认置顶状态，请刷新核实') }
    finally {
      await refresh()
      save(false)
    }
  }
  async function complete(item: Item) {
    if (!item.personal || saving) return
    save(true)
    notify('')
    try {
      await savePersonal(identity.generation, item.task, { version: item.personal.version, closed: true })
      notify('私人待办已完成')
    } catch (error) {
      notify(error instanceof RequestError && error.status === 409 ? '待办已变化，请核对后再完成' : '请刷新核实完成状态')
    } finally {
      await refresh()
      save(false)
    }
  }
  const current = rows.find(i => key(i) === selected) ?? rows[0]
  async function assign(item: Item, form: HTMLFormElement) {
    if (saving) return
    save(true)
    notify('')
    try {
      const response = await fetch(endpoint + '/' + item.project + '/' + item.task, {
        headers: { ...headers, 'Content-Type': 'application/json' }, method: 'POST', redirect: 'error',
        body: JSON.stringify({ ...item.plan, ...Object.fromEntries(new FormData(form)) }),
      })
      notify(response.ok ? '安排已更新' : response.status === 409 ? '职责已变化，请重新核对' : '请核对已加入成员和期限格式')
    } catch { notify('结果未知，请刷新核实') }
    finally {
      await client.invalidateQueries({ queryKey: [identity.generation, 'todos'] })
      save(false)
    }
  }
  return (
    <section className="mt-6" aria-label="我的待办">
      {editor && <PersonalEditor original={editor.original} identity={identity} joined={joined}
        latest={latest?.personal ? { ...latest, personal: latest.personal } : undefined}
        close={() => edit(undefined)} refresh={refresh} saved={id => {
          edit(undefined)
          set({})
          select(id + '/personal/1')
          notify('私人待办已保存')
        }} />}
      <div className="section-head flex-wrap"><ListChecks size={18} /><h2>我的待办</h2>{toggle}
        <Button className="ml-auto" size="sm" onClick={() => edit({})}>新建待办</Button>
        <Button variant="link" onClick={() => list.refetch()}>刷新待办</Button>
      </div>
      <div hidden={folded}>
      <div className="my-3 flex flex-wrap gap-2 text-sm">
        {Object.entries(filters).map(([value, text]) =>
          <Button key={value} size="sm" variant={(params.filter ?? 'all') === value ? 'default' : 'ghost'}
            onClick={() => change('filter', value)}>{text}</Button>)}
        <select aria-label="待办项目" className="max-w-full rounded border p-1" value={params.project ?? ''} onChange={e => change('project', e.target.value)}>
          <option value="">所有项目</option><option value="personal">个人空间</option>{joined.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <select aria-label="待办来源" className="rounded border p-1" value={params.source ?? ''} onChange={e => change('source', e.target.value)}>
          <option value="">全部来源</option><option value="personal">手动</option><option value="confirm">交付确认</option><option value="evidence">交付补证</option>
          <option value="issue">GitLab Issue</option><option value="mr">GitLab MR</option>
        </select>
        <select aria-label="待办优先级" className="rounded border p-1" value={params.priority ?? ''} onChange={e => change('priority', e.target.value)}>
          <option value="">全部优先级</option>{['P0', 'P1', 'P2', 'P3'].map(p => <option key={p}>{p}</option>)}
        </select>
      </div>
      {list.isPending ? <p role="status">正在核对职责…</p> : list.isError ? <p role="alert">无法读取待办，请刷新重试。</p>
        : !current ? <p className="empty">{list.data.coverage === 'partial' ? '部分来源待核实，暂无可确认的匹配项' : '暂无符合条件的待办'}</p> : <>
          <p className="mb-3 text-xs text-muted">{list.data.count} 项 · {list.data.zone}
            {list.data.coverage === 'partial' && ' · 部分来源待核实'}</p>
          <div className="grid gap-4 lg:grid-cols-2">
            <div>{['pinned', 'assigned', 'vacant'].map(group => <div key={group}>
              {group === 'vacant' && rows.some(i => i.unassigned && !pinned.has(key(i))) && <h3 className="mt-3">待分配</h3>}
              {rows.filter(i => (pinned.has(key(i)) ? 'pinned' : i.unassigned ? 'vacant' : 'assigned') === group).map(i =>
                <button className="entry w-full flex-wrap rounded-lg px-2 py-3 text-left text-sm hover:bg-accent aria-pressed:bg-tint"
                  key={key(i)} aria-pressed={i === current} onClick={() => { select(key(i)); notify('') }}>
                  {pinned.has(key(i)) && <Pin size={14} aria-label="已置顶" className="text-link" />}
                  <b className="text-link">{i.priority}</b> {label[i.role]} · {space(i)} · <span className="break-all">{title(i)}</span>
                  <span className="text-muted">{i.closed ? i.status : i.reason}</span>
                </button>)}
            </div>)}</div>
            <article className="min-w-0 space-y-2 rounded-xl border p-4 text-sm break-all">
              <h3>{!current.personal && !current.gitlab && '交付'}{label[current.role]} · {title(current)}</h3>
              <Button size="sm" variant="outline" disabled={saving} aria-pressed={pinned.has(key(current))}
                onClick={() => void togglePin(current)}><Pin size={14} />{pinned.has(key(current)) ? '取消置顶' : '置顶工作'}</Button>
              <p>{current.status} · {current.reason}</p>
              <p>{current.unassigned ? '待分配' : current.account} · {current.due || '无截止时间'}</p>
              {current.at && <p className="text-muted">来源时间 {new Date(current.at).toLocaleString('zh-CN', { timeZone: list.data.zone })}</p>}
              {current.personal ? <>
                {current.personal.note && <p className="whitespace-pre-wrap">{current.personal.note}</p>}
                {!current.closed && <div className="flex flex-wrap gap-2">
                  <Button disabled={saving} onClick={() => void complete(current)}>完成待办</Button>
                  <Button variant="outline" disabled={saving} onClick={() => {
                    if (current.personal) edit({ original: { ...current, personal: current.personal } })
                  }}>编辑待办</Button>
                </div>}
              </> : current.gitlab ? <div className="space-y-2">
                <p className="text-muted">第 {current.cycle} 次职责 · 源状态同步后自动更新</p>
                <a className="text-link underline" href={current.gitlab.url} target="_blank" rel="noopener noreferrer">
                  {current.closed ? '在 GitLab 查看' : '前往 GitLab 处理'}
                </a>
              </div> : <Dialog key={key(current)} open={preview === key(current)} onOpenChange={open => show(open ? key(current) : '')}>
                <DialogTrigger asChild><Button>核对本项交付</Button></DialogTrigger>
                <DialogContent className="inset-y-0 right-0 max-h-dvh w-full p-5 sm:w-[480px]">
                  <DialogTitle>交付依据</DialogTitle>
                  <TaskDetails task={{ projectId: current.project!, taskId: current.task }} generation={identity.generation}
                    revision={key(current)} projectName={space(current)!} setOpen={open => show(open ? key(current) : '')} />
                </DialogContent>
              </Dialog>}
              {current.project && <Button variant="link" onClick={() => go(current.project!)}>前往项目</Button>}
              {current.plan && <details key={key(current) + current.plan.version}>
                <summary className="cursor-pointer py-2 text-link">安排补证与期限</summary>
                <form className="grid gap-2" onSubmit={e => { e.preventDefault(); void assign(current, e.currentTarget) }}>
                  <label>补证成员账号<input className="block w-full rounded border p-2" name="assignee" defaultValue={current.plan.assignee ?? ''} placeholder="留空待分配" /></label>
                  <label>截止日期或带时区的时间<input className="block w-full rounded border p-2" name="due" defaultValue={current.due ?? ''} placeholder="2027-01-02 或 2027-01-02T12:00+08:00" /></label>
                  <Button type="submit" disabled={saving}>保存安排</Button>
                </form>
              </details>}
            </article>
          </div>
        </>}
      <p role="status">{message}</p>
      {params.cursor && <Button variant="link" onClick={() => change('cursor', '')}>首批待办</Button>}
      {list.isSuccess && list.data.nextCursor && <Button variant="link" onClick={() => change('cursor', list.data.nextCursor!)}>更多待办</Button>}
      </div>
    </section>
  )
}
