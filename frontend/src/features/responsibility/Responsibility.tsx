import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Button } from '@/ui/button'

type ResponsibilityItem = {
  id: string; owner: string; unassigned: boolean; state: 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED'
  canCancel: boolean; version: number
  history: { action: string; actor: string; from?: string; assignee: string; at: string; reason?: string }[]
}
type Facts = { candidates: string[]; items: ResponsibilityItem[] }

export function Responsibility({ project, generation }: { project: string; generation: string }) {
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const headers = { 'X-Session-Generation': generation }
  const result = useQuery({
    queryKey: [generation, project, 'responsibility'],
    refetchInterval: 5000,
    queryFn: async ({ signal }): Promise<Facts> => {
      const res = await fetch('/api/workbench/projects/' + project + '/responsibility',
        { headers, signal, cache: 'no-store', redirect: 'error' })
      if (!res.ok) throw new Error()
      return res.json()
    },
  })
  async function submit(item: ResponsibilityItem, action: 'cancel' | 'transfer', form: HTMLFormElement) {
    if (busy) return
    setBusy(true)
    setMessage('')
    try {
      const response = await fetch('/api/projects/' + project + '/tasks/' + item.id + '/' + action, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, redirect: 'error',
        body: JSON.stringify({ ...Object.fromEntries(new FormData(form)), responsibilityVersion: item.version }),
      })
      setMessage(response.ok ? action === 'cancel' ? '已取消交付' : '已转交，接手人须重新阅读报告'
        : response.status === 409 ? '责任已变化，请核对最新记录' : '操作未成功，请核对成员或取消原因')
    } catch {
      setMessage('结果未知，请先核对责任历史')
    } finally {
      await client.invalidateQueries({ queryKey: [generation] })
      setBusy(false)
    }
  }
  if (result.isError) return <p role="alert">无法核实交付责任，请刷新项目。</p>
  const items = result.data?.items
  if (!Array.isArray(items) || !items.length) return null
  const candidates = result.data?.candidates ?? []
  return (
    <details className="mt-4 rounded-xl border p-4">
      <summary className="cursor-pointer font-medium">交付责任与历史
        {!!candidates.length && <span className="ml-3 rounded bg-tint px-2 py-1 text-sm text-link">
          待分配 · {items.filter(item => item.unassigned).length}</span>}
      </summary>
      <p role="status">{message}</p>
      {items.map(item => <div className="mt-4 grid gap-3 border-t pt-3 text-sm break-all" key={item.id + item.version + item.state}>
        <b>{item.id.slice(0, 8)} · {item.unassigned ? '待分配' : { IN_PROGRESS: '进行中', COMPLETED: '已完成', CANCELLED: '已取消' }[item.state]}
         　{item.unassigned ? '原负责人' : '负责人'} {item.owner}</b>
        <ol>{item.history.map((e, i) => <li key={i} className="py-1 text-muted">
          {new Date(e.at).toLocaleString('zh-CN')}　{e.actor} {e.action} {e.from && e.from + ' → '}{e.assignee} {e.reason}
        </li>)}</ol>
        {item.state === 'IN_PROGRESS' && !!candidates.length &&
          <form className="flex flex-wrap gap-2" onSubmit={e => { e.preventDefault(); void submit(item, 'transfer', e.currentTarget) }}>
            <select className="min-w-0 rounded border bg-transparent p-2" name="account" aria-label="接手成员" required defaultValue="">
              <option value="">选择已加入成员</option>
              {candidates.filter(a => a !== item.owner).map(a => <option key={a}>{a}</option>)}
            </select>
            <Button type="submit" disabled={busy}>确认转交</Button>
          </form>}
        {item.canCancel && <form className="flex flex-wrap gap-2" onSubmit={e => { e.preventDefault(); void submit(item, 'cancel', e.currentTarget) }}>
          <input name="reason" required aria-label="取消原因" placeholder="填写取消原因" className="min-w-0 rounded border p-2" />
          <Button type="submit" variant="outline" disabled={busy}>取消交付任务</Button>
        </form>}
      </div>)}
    </details>
  )
}
