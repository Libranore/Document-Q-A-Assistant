import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ListChecks } from 'lucide-react'
import { useWorkspace, type Space } from '@/app/session'
import { TaskDetails } from '@/features/work/TaskSummary'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { Button } from '@/ui/button'

type Item = {
  task: string; project: string; account: string | null; role: 'confirm' | 'evidence'; cycle: number
  priority: string; reason: string; status: string; due?: string; at?: string
  closed: boolean; unassigned: boolean; plan?: { version: number; term: number; assignee?: string }
}
type Page = { items: Item[]; count: number; zone: string; coverage: string; nextCursor?: string; verification?: string }
const label = { confirm: '确认', evidence: '补证' }
const key = (item: Item) => [item.task, item.role, item.cycle].join('/')
const filters = { all: '全部', today: '今天', overdue: '逾期', pending: '待确认', completed: '已完成' }
const endpoint = '/api/workbench/todos'

async function confirmation(item: Item, generation: string, signal: AbortSignal) {
  const unknown = { text: '确认依据尚未核实，请打开完整报告。' }
  try {
    const response = await fetch(endpoint + '/' + item.project + '/' + item.task, {
      headers: { 'X-Session-Generation': generation }, signal, cache: 'no-store', redirect: 'error',
    })
    if (!response.ok) return unknown
    const data: Page = await response.json()
    const current = data.items.find(row => !row.closed && row.role === 'confirm' && row.task === item.task && row.account === item.account)
    return current?.cycle && data.verification
      ? { text: `核实优先级 ${current.priority} · ${current.reason}`, revision: data.verification } : unknown
  } catch { return unknown }
}

export function Todos({ identity, joined }: Space) {
  const { go } = useWorkspace()
  const client = useQueryClient()
  const [preview, show] = useState('')
  const [selected, select] = useState('')
  const [params, set] = useState<Record<string, string>>({})
  const [message, notify] = useState('')
  const [saving, save] = useState(false)
  const headers = { 'X-Session-Generation': identity.generation }
  const list = useQuery({
    queryKey: [identity.generation, 'todos', joined.map(p => p.id), params], refetchInterval: 8000,
    enabled: !preview, gcTime: 0,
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
  const rows = list.isSuccess && Array.isArray(list.data.items) ? list.data.items.filter(i => names.has(i.project)) : []
  const current = rows.find(i => key(i) === selected) ?? rows[0]
  const canVerify = current?.role === 'confirm' && !current.closed && current.account === identity.account
  useEffect(() => {
    if (preview && (!current || key(current) !== preview)) show('')
  }, [preview, current])
  function setOpen(open: boolean) {
    if (open) void client.cancelQueries({ queryKey: [identity.generation, 'todos'] })
    show(open ? key(current) : '')
    if (!open && canVerify) {
      if (params.cursor) change('cursor', '')
      void client.resetQueries({ queryKey: [identity.generation, 'todos'] })
    }
  }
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
      <div className="section-head"><ListChecks size={18} /><h2>我的待办</h2>
        <Button className="ml-auto" variant="link" onClick={() => list.refetch()}>刷新待办</Button>
      </div>
      <div className="my-3 flex flex-wrap gap-2 text-sm">
        {Object.entries(filters).map(([value, text]) =>
          <Button key={value} size="sm" variant={(params.filter ?? 'all') === value ? 'default' : 'ghost'}
            onClick={() => change('filter', value)}>{text}</Button>)}
        <select aria-label="待办项目" className="max-w-full rounded border p-1" value={params.project ?? ''} onChange={e => change('project', e.target.value)}>
          <option value="">所有项目</option>{joined.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <select aria-label="待办来源" className="rounded border p-1" value={params.source ?? ''} onChange={e => change('source', e.target.value)}>
          <option value="">全部来源</option><option value="confirm">交付确认</option><option value="evidence">交付补证</option>
        </select>
        <select aria-label="待办优先级" className="rounded border p-1" value={params.priority ?? ''} onChange={e => change('priority', e.target.value)}>
          <option value="">全部优先级</option>{['P0', 'P1', 'P2', 'P3'].map(p => <option key={p}>{p}</option>)}
        </select>
      </div>
      {list.isPending ? <p role="status">正在核对职责…</p> : list.isError ? <p role="alert">无法读取待办，请刷新重试。</p>
        : !current ? <div className="empty">{list.data.coverage === 'partial' ? <>
          部分来源待核实，暂无可确认的匹配项
          {(params.filter === 'pending' || params.priority === 'P0') &&
            <Button variant="link" onClick={() => {
              set({ ...(params.project ? { project: params.project } : {}), source: 'confirm' })
              select('')
              notify('')
            }}>查看确认职责，逐项核实</Button>}
        </> : '暂无符合条件的待办'}</div> : <>
          <p className="mb-3 text-xs text-muted">{list.data.count} 项 · {list.data.zone}
            {list.data.coverage === 'partial' && ' · 未核实项按职责和期限排序，打开单项核对交付风险'}</p>
          <div className={`grid gap-4 lg:grid-cols-2 ${preview && canVerify ? 'invisible' : ''}`}>
            <div>{[false, true].map(vacant => <div key={String(vacant)}>
              {vacant && rows.some(i => i.unassigned) && <h3 className="mt-3">待分配</h3>}
              {rows.filter(i => i.unassigned === vacant).map(i =>
                <button className="entry w-full flex-wrap rounded-lg px-2 py-3 text-left text-sm hover:bg-accent aria-pressed:bg-tint"
                  key={key(i)} aria-pressed={i === current} onClick={() => { select(key(i)); notify('') }}>
                  <b className="text-link">{i.priority}</b> {label[i.role]} · {names.get(i.project)} · {i.task.slice(0, 8)}
                  <span className="text-muted">{i.closed ? i.status : i.reason}</span>
                </button>)}
            </div>)}</div>
            <article className="min-w-0 space-y-2 rounded-xl border p-4 text-sm break-all">
              <h3>交付{label[current.role]} · {current.task.slice(0, 8)}</h3>
              <p>{current.status} · {current.reason}</p>
              <p>{current.unassigned ? '待分配' : current.account} · {current.due || '无截止时间'}</p>
              {current.at && <p className="text-muted">来源时间 {new Date(current.at).toLocaleString('zh-CN', { timeZone: list.data.zone })}</p>}
              <Dialog key={key(current)} open={preview === key(current)} onOpenChange={setOpen}>
                <DialogTrigger asChild><Button>核对本项交付</Button></DialogTrigger>
                <DialogContent className="inset-y-0 right-0 max-h-dvh w-full p-5 sm:w-[480px]">
                  <DialogTitle>交付依据</DialogTitle>
                  <TaskDetails task={{ projectId: current.project, taskId: current.task }} generation={identity.generation}
                    verify={canVerify ? signal => confirmation(current, identity.generation, signal) : undefined}
                    revision={key(current)} projectName={names.get(current.project)!} setOpen={setOpen} />
                </DialogContent>
              </Dialog>
              <Button variant="link" onClick={() => go(current.project)}>前往项目</Button>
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
    </section>
  )
}
