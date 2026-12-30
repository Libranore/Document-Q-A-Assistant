import { useLayoutEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { RequestError } from '@/transport/api'
import { Button } from '@/ui/button'
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import type { Citation } from './Answer'

type Props = {
  id: string
  citations: Citation[]
  request: (path: string, signal: AbortSignal, data?: unknown) => Promise<Response>
}
type Draft = {
  question: string; scope: string; conclusion: string
  citation: string; excerpt: string; filename: string; version: number
  revision: string; readers: number; author: string; at: string
}
const fields = [['question', '问题'], ['conclusion', '核实结论'], ['scope', '适用范围']] as const

export function Knowledge({ id, citations, request }: Props) {
  const client = useQueryClient()
  const [draft, show] = useState<Draft>()
  const [confirmed, confirm] = useState(false)
  const [busy, wait] = useState(false)
  const [error, fail] = useState('')
  const [result, published] = useState('')
  const pending = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => pending.current?.abort(), [])
  function reset() {
    pending.current?.abort()
    pending.current = null
    show(undefined)
    confirm(false)
    wait(false)
    fail('')
    published('')
  }
  async function send(citation: string, data?: unknown) {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    wait(true)
    fail('')
    try {
      const path = '/conversations/' + encodeURIComponent(id) + '/knowledge'
      const response = await request(path + (data ? '' : '?citation=' + encodeURIComponent(citation)), controller.signal, data)
      const value = await response.json()
      if (controller.signal.aborted) return
      if (!data) show(value)
      else {
        published(value.filename + ' · V' + value.version)
        show(undefined)
        void client.invalidateQueries({ predicate: q => q.queryKey.includes('documents') || q.queryKey.includes('materials') })
      }
    } catch (cause) {
      if (controller.signal.aborted) return
      if (cause instanceof RequestError && cause.status === 400) fail('请保留草拟内容，或摘录本段原文。不能粘贴其他内容。')
      else if (cause instanceof RequestError && [401, 403, 404, 409].includes(cause.status)) {
        show(undefined)
        fail('读者或权限已变化，或依据无法向全项目公开。请重新选择项目共享版本。')
      } else fail(data ? '发布结果未确认，请核对项目共享目录。' : '暂时无法核实原文，请重试。')
      confirm(false)
    } finally {
      if (pending.current === controller) { pending.current = null; wait(false) }
    }
  }

  return <Dialog onOpenChange={open => { if (!open) reset() }}>
    <DialogTrigger asChild><Button variant="outline" size="sm">整理团队知识</Button></DialogTrigger>
    <DialogContent className="left-1/2 top-1/2 w-[min(92vw,36rem)] -translate-x-1/2 -translate-y-1/2 space-y-4 rounded-xl p-5 text-sm [overflow-wrap:anywhere]">
      <DialogTitle className="text-base font-semibold">整理团队知识</DialogTitle>
      {result ? <p role="status">已发布到项目共享目录 · {result}</p> : draft ? (
        <form className="space-y-3" onSubmit={event => {
          event.preventDefault()
          if (!confirmed) return
          const { revision, citation, question, conclusion, scope } = draft
          void send(citation, { revision, citation, question, conclusion, scope, confirmed })
        }}>
          <section className="space-y-1 rounded-lg bg-sidebar p-3">
            <h3 className="font-semibold">版本依据 · {draft.filename} · V{draft.version}</h3>
            <blockquote className="max-h-32 overflow-auto whitespace-pre-wrap">{draft.excerpt}</blockquote>
          </section>
          <p className="text-muted">可保留草拟内容，或改为上方原文中的连续片段。个人提问与其他讨论不会共享。</p>
          {fields.map(([key, label]) => <label key={key} className="block font-medium">{label}
            <textarea rows={key === 'conclusion' ? 3 : 2} required disabled={busy} value={draft[key]}
              className="mt-1 block w-full rounded-lg border border-input bg-background p-2 font-normal"
              onChange={event => { show({ ...draft, [key]: event.target.value }); confirm(false); fail('') }} />
          </label>)}
          <p>确认人 {draft.author} · 草拟于 {new Date(draft.at).toLocaleString()}。确认时间以实际发布为准。</p>
          <p>目标读者为本项目已加入的成员（当前 {draft.readers} 人），后续加入者也可阅读。撤回依据后此版本将不可读。</p>
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-1 size-4 shrink-0" disabled={busy} checked={confirmed} onChange={event => confirm(event.target.checked)} />
            已核对正文、依据和读者，确认共享这个版本
          </label>
          <div className="flex justify-end gap-2">
            <DialogClose asChild><Button type="button" variant="outline" disabled={busy}>取消</Button></DialogClose>
            <Button type="submit" disabled={!confirmed || busy}>{busy ? '正在发布…' : '发布 V1'}</Button>
          </div>
        </form>
      ) : <>
        <p>选择本轮的一条引用来草拟。只可发布全项目可读的共享文档片段。</p>
        {citations.map(c => <button key={c.href} type="button" disabled={busy}
          className="block w-full rounded-lg border p-3 text-left hover:bg-sidebar"
          onClick={() => send(c.href.split('/').pop()!)}>
          <strong>{c.path} · {c.sha}</strong>
          <span className="mt-1 block text-muted">{c.quote}</span>
        </button>)}
        {busy && <p role="status">正在核对可共享范围…</p>}
      </>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </DialogContent>
  </Dialog>
}
