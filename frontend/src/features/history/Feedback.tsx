import { useEffect, useRef, useState } from 'react'
import { ThumbsDown, ThumbsUp } from 'lucide-react'
import type { Document, Manual } from '@/features/library/api'
import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/ui/dialog'

type Props = { turn: string; generation: string } & (
  | { project: string; conversation?: never; repositories?: { id: number; path: string }[] }
  | { conversation: string; project?: never; repositories?: never }
)
type Merge = { repositoryId: number; mr: number; sha: string }
type Option = { label: string; item: Merge | { document: string; version: number } }
type Vote = 'up' | 'down'
const categories = ['理解偏差', '遗漏', '过时', '错误引用', '推断错误', '过简', '过繁', '其他']
const field = 'block w-full mt-1 rounded-lg border border-input bg-background px-3 py-2'

async function choices(props: Props, signal: AbortSignal): Promise<Option[]> {
  const read = async <T,>(path: string): Promise<T[]> => {
    const result = await fetch(path, { signal, redirect: 'error', cache: 'no-store',
      headers: { 'X-Session-Generation': props.generation } })
    if (!result.ok) throw new Error()
    return result.json()
  }
  if (!props.project) {
    const manuals = await read<Manual>('/api/manuals')
    return manuals.flatMap(m => m.versions.filter(v => v.status === 'READY' && !v.archived)
      .map(v => ({ label: v.filename + ' · V' + v.number, item: { document: m.id, version: v.number } })))
  }
  const path = '/api/projects/' + encodeURIComponent(props.project)
  const documents = await read<Document>(path + '/documents')
  const result: Option[] = documents.map(d => ({
    label: d.filename + ' · V' + d.version, item: { document: d.id, version: d.version },
  }))
  if (props.repositories?.length) {
    const merges = await read<Merge>(path + '/materials')
    for (const { repositoryId, mr, sha } of merges) {
      const repo = props.repositories.find(r => r.id === repositoryId)
      if (repo) result.push({ label: repo.path + ' !' + mr + ' · ' + sha.slice(0, 8), item: { repositoryId, mr, sha } })
    }
  }
  return result
}

export function Feedback(props: Props) {
  const [vote, setVote] = useState<Vote>()
  const [receipt, setReceipt] = useState('')
  const [sending, setSending] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  return <div className="flex flex-wrap items-center gap-1 text-sm">
    <span className="mr-1 text-muted">这条回答有帮助吗？</span>
    {(['up', 'down'] as const).map(value => (
      <Button type="button" key={value} variant="ghost" size="sm" onClick={event => {
        trigger.current = event.currentTarget
        setVote(value)
      }}>
        {value === 'up' ? <><ThumbsUp size={15} />点赞</> : <><ThumbsDown size={15} />点踩</>}
      </Button>
    ))}
    {receipt && <span role="status" className="text-xs text-muted">反馈已收到 · 回执 {receipt.slice(0, 8)}</span>}
    <Dialog open={!!vote} onOpenChange={open => { if (!open && !sending) setVote(undefined) }}>
      <DialogContent className="left-1/2 top-1/2 w-[min(92vw,28rem)] -translate-x-1/2 -translate-y-1/2 rounded-xl p-5"
        onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus() }}>
        <DialogTitle className="font-semibold">反馈这条回答</DialogTitle>
        {vote && <Details {...props} vote={vote} sending={sending} setSending={setSending}
          done={id => { setReceipt(id); setVote(undefined) }} />}
      </DialogContent>
    </Dialog>
  </div>
}

function Details(props: Props & { vote: Vote; sending: boolean; setSending: (v: boolean) => void; done: (id: string) => void }) {
  const [options, setOptions] = useState<Option[]>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])

  async function load() {
    const request = controller.current = new AbortController()
    setLoading(true)
    setError('')
    try { setOptions(await choices(props, request.signal)) }
    catch { setError('暂时无法读取资料，可重试或只提交说明。') }
    finally { setLoading(false) }
  }

  async function send(form: HTMLFormElement) {
    const data = new FormData(form)
    const index = data.get('item')
    const evidence = index ? options?.[Number(index)].item : undefined
    const note = String(data.get('note')).trim()
    const path = props.project ? '/api/projects/' + encodeURIComponent(props.project) + '/conversations/'
      : '/api/conversations/' + encodeURIComponent(props.conversation!) + '/turns/'
    const request = controller.current = new AbortController()
    setError('')
    props.setSending(true)
    try {
      const response = await fetch(path + encodeURIComponent(props.turn) + '/feedback', {
        method: 'POST', signal: request.signal, redirect: 'error', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-Session-Generation': props.generation },
        body: JSON.stringify({ vote: props.vote, category: data.get('category') || undefined, note: note || undefined, evidence }),
      })
      if (response.status === 404) {
        setOptions(undefined)
        setError('回答或所附资料已不可读。已移除附件，请核对后重新提交。')
        return
      }
      if (!response.ok) throw new Error()
      const result = await response.json()
      if (!result.id || result.turn !== props.turn) throw new Error()
      props.done(result.id)
    } catch { setError('暂未收到回执，请检查本轮状态后重试。') }
    finally { props.setSending(false) }
  }

  return <form onSubmit={event => { event.preventDefault(); void send(event.currentTarget) }}>
    <fieldset className="mt-2 min-w-0 space-y-4 text-sm" disabled={props.sending}>
      <p className="text-muted">{props.vote === 'up' ? '点赞' : '点踩'} · 以下内容选填，仅用于核查这条回答。</p>
      <label className="block">问题类别
        <select className={field} name="category">
          <option value="">不指定</option>
          {categories.map(category => <option key={category}>{category}</option>)}
        </select>
      </label>
      <label className="block">补充说明
        <textarea className={field} name="note" maxLength={1000} rows={3} placeholder="请勿填写密钥或其他敏感信息" />
      </label>
      {options ? <label className="block">正确资料版本
        <select className={field} name="item">
          <option value="">{options.length ? '不附资料' : '暂无可读资料'}</option>
          {options.map((option, index) => <option key={index} value={index}>{option.label}</option>)}
        </select>
      </label> : <Button type="button" variant="outline" disabled={loading} onClick={load}>
        {loading ? '正在核对资料…' : '附上正确资料'}
      </Button>}
      {error && <p role="alert">{error}</p>}
      <Button className="block w-full" disabled={loading} type="submit">{props.sending ? '提交中…' : '提交反馈'}</Button>
    </fieldset>
  </form>
}
