import { useState } from 'react'
import type { Space } from '@/app/session'
import { Dialog, DialogContent, DialogTitle } from '@/ui/dialog'
import { Button } from '@/ui/button'
import { request, RequestError } from '@/transport/api'

export type Plan = {
  task: string; project: string | null; due?: string; closed: boolean
  personal: { title: string; note: string; version: number }
}

export async function savePersonal(generation: string, id: string | undefined, fields: object, membership?: string) {
  const response = await request('/api/workbench/personal-todos' + (id ? '/' + id : ''), {
    method: id ? 'PATCH' : 'POST',
    headers: { 'X-Session-Generation': generation,
      ...(membership && { 'X-Membership-Revision': membership }), 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  })
  return (await response.json() as { id: string }).id
}

type Props = Pick<Space, 'identity' | 'joined'> & {
  original?: Plan; latest?: Plan; close: () => void
  refresh: () => Promise<void>; saved: (id: string) => void
}
const field = 'mt-1 block w-full rounded-lg border bg-background p-2 text-body'

export function PersonalEditor({ identity, joined, original, latest, close, refresh, saved }: Props) {
  // The version belongs to the form snapshot, never to the periodically refreshed list.
  const [version, setVersion] = useState(original?.personal.version)
  const [conflict, warn] = useState(false)
  const [saving, save] = useState(false)
  const [message, notify] = useState('')
  const [project, link] = useState(original?.project ?? '')
  const allowed = !project || joined.some(p => p.id === project)
  const space = joined.find(p => p.id === latest?.project)?.name ?? '个人空间'
  const newer = latest && latest.personal.version !== version ? latest : undefined

  async function submit(form: HTMLFormElement) {
    if (saving || conflict || !allowed) return
    save(true)
    notify('')
    try {
      const id = await savePersonal(identity.generation, original?.task, {
        ...Object.fromEntries(new FormData(form)), version, project: project || null,
      })
      await refresh()
      saved(id)
    } catch (error) {
      if (original && error instanceof RequestError && error.status === 409) {
        await refresh()
        warn(true)
      } else notify(error instanceof RequestError && error.status === 404
        ? '关联项目不可用，请重新选择。' : '未能确认保存结果，请核对内容、登录和权限。')
    } finally { save(false) }
  }
  return <Dialog open onOpenChange={open => { if (!open && !saving) close() }}>
    <DialogContent className="left-1/2 top-[4dvh] max-h-[92dvh] w-[min(440px,94vw)] -translate-x-1/2 rounded-xl p-5">
      <DialogTitle className="font-semibold">{original ? '编辑待办' : '新建待办'}</DialogTitle>
      <p className="mt-2 text-sm text-muted">仅本人可见，完成私人待办不会解除交付阻塞。</p>
      <form className="mt-3 grid gap-3 text-sm" onSubmit={e => { e.preventDefault(); void submit(e.currentTarget) }}>
        <label>待办标题<input className={field} name="title" autoComplete="off" required maxLength={200}
          defaultValue={original?.personal.title} /></label>
        <label>处理原因<textarea className={field} name="note" maxLength={1000} rows={2}
          placeholder="可选" defaultValue={original?.personal.note} /></label>
        <label>关联项目<select className={field} value={allowed ? project : ''} onChange={e => link(e.target.value)}>
          <option value="">个人空间</option>
          {joined.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}
        </select></label>
        {!allowed && <Button type="button" variant="link" onClick={() => link('')}>关联失效，改为个人空间</Button>}
        <label>截止日期（上海时间）<input className={field} name="due" type="date" defaultValue={original?.due ?? ''} /></label>
        <p className="text-muted">今天到期或逾期为 P1，未来到期为 P2，无截止日为 P3。</p>
        {conflict && <div role="alert" className="space-y-2 rounded-lg bg-sidebar p-3 break-words">
          <p>其他页面已修改待办。你的输入已保留，请核对最新内容。</p>
          {newer ? <>
            <p>当前版本 {newer.personal.version} · {space} · {newer.due || '无截止日'}</p>
            <p>{newer.personal.title}</p>
            {newer.personal.note && <p>{newer.personal.note}</p>}
            {newer.closed ? <p>此项已完成，无法继续修改。</p>
              : <Button autoFocus type="button" variant="outline" onClick={() => { setVersion(newer.personal.version); warn(false) }}>
                已核对，保留我的输入
              </Button>}
          </> : <p>当前列表无法核实此项，请复制输入后重新打开核对。</p>}
        </div>}
        {message && <p role="alert">{message}</p>}
        <Button type="submit" disabled={!allowed || conflict || saving}>{original ? '保存修改' : '创建待办'}</Button>
      </form>
    </DialogContent>
  </Dialog>
}
