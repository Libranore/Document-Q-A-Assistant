import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ClipboardCheck } from 'lucide-react'
import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { request, RequestError } from '@/transport/api'

type Props = { generation: string; project?: string }
type Summary = { id: string; submitted: string; category?: string; vote: string }
type Comparison = {
  id: string; cause: string; scenario: string; before: string; after: string; check: string; verdict: string
  beforeHash: string; afterHash: string; checkHash: string; submitted: string
}
type Detail = Summary & {
  turn: string; scene: string; outcome: string; partial: boolean; versions: Record<string, string>
  references: string[]; stages: { stage: string; elapsedMs: number }[]; finding: string; path: Record<string, string>
  supplied: boolean; explained: boolean; records: Comparison[]
}
type Send = (path: string, input?: object, reviewKey?: string) => Promise<Response>
const stages: Record<string, string> = { readable: '本轮可读', scoped: '范围筛选', retrieved: '召回', ranked: '排序', cited: '引用' }
const scenes: Record<string, string> = { project: '项目问答', manual: '个人手册', release: '交付核查' }
const causes = ['同步时点', '权限', '召回', '排序', '范围筛选', '截断', '推理', '业务规则', '表达']
const results = ['遗漏', '错误', '已覆盖', '越权', '受阻']
const field = 'mt-1 block w-full rounded-lg border border-input bg-background px-2 py-2'

export function FeedbackDiagnosis(props: Props) {
  return <Dialog key={JSON.stringify([props.project, props.generation])}>
    <DialogTrigger asChild>
      <Button variant="ghost" className="nav-item"><ClipboardCheck size={18} />反馈诊断</Button>
    </DialogTrigger>
    <DialogContent className="left-1/2 top-1/2 w-[min(94vw,42rem)] -translate-x-1/2 -translate-y-1/2 rounded-xl p-5">
      <DialogTitle className="mb-3 font-semibold">反馈诊断</DialogTitle>
      <Inspector {...props} />
    </DialogContent>
  </Dialog>
}

function Inspector({ project, generation }: Props) {
  const key = useRef('')
  const pending = useRef<AbortController | null>(null)
  const [entries, setEntries] = useState<Summary[]>()
  const [detail, setDetail] = useState<Detail>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => () => { pending.current?.abort(); key.current = '' }, [])

  const send: Send = async (path, input, reviewKey) => {
    const headers = new Headers({ 'X-Session-Generation': generation, 'X-Diagnostic-Key': key.current })
    if (input) headers.set('Content-Type', 'application/json')
    if (reviewKey) headers.set('X-Feedback-Review-Key', reviewKey)
    return request('/api/workbench/diagnostics/feedback' + path + (project ? '?project=' + encodeURIComponent(project) : ''), {
      method: input ? 'POST' : 'GET', headers, mode: 'same-origin',
      signal: pending.current?.signal, body: input ? JSON.stringify(input) : undefined,
    })
  }

  async function run(action: () => Promise<void>) {
    if (pending.current) return
    const controller = pending.current = new AbortController()
    setBusy(true)
    setError('')
    try { await action() }
    catch (failure) {
      if (controller.signal.aborted) return
      const status = failure instanceof RequestError ? failure.status : 0
      if ([401, 403, 404, 409].includes(status)) {
        key.current = ''
        setEntries(undefined)
        setDetail(undefined)
      }
      setError(status === 409 ? '会话变化或证据已登记，请重新核对。'
        : status === 400 ? '请检查复现条件、对照结果和证据摘要。' : '无法核验诊断权限或记录，请检查授权后重试。')
    } finally {
      pending.current = null
      setBusy(false)
    }
  }

  async function select(id: string) {
    setDetail(undefined)
    setDetail(await (await send('/' + encodeURIComponent(id))).json())
  }

  function enter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    key.current = String(new FormData(event.currentTarget).get('key'))
    event.currentTarget.reset()
    void run(async () => {
      const rows: Summary[] = await (await send('')).json()
      setEntries(rows)
      if (rows.length) await select(rows[0].id)
    })
  }

  if (!window.isSecureContext) return <p role="alert">请通过 HTTPS 或本机地址使用诊断。</p>
  return <div className="space-y-3 text-sm">
    {!entries ? <form className="space-y-3" autoComplete="off" onSubmit={enter}>
      <p className="text-muted">仅限获授权的维护人员。凭据仅在本次弹窗中使用，关闭后清除。</p>
      <label className="block">诊断密钥<input type="password" name="key" autoComplete="off" required /></label>
      <Button type="submit" disabled={busy}>进入维护视角</Button>
    </form> : !entries.length ? <p>此空间暂无可查看的反馈。</p> : <>
      <label className="block">选择反馈 · 最近 {entries.length} 条
        <select className={field} disabled={busy} value={detail?.id ?? ''} onChange={event => {
          const id = event.target.value
          void run(() => select(id))
        }}>
          {entries.map(row => <option key={row.id} value={row.id}>
            {new Date(row.submitted).toLocaleString()} · {row.category ?? (row.vote === 'up' ? '点赞' : '点踩')} · {row.id.slice(0, 8)}
          </option>)}
        </select>
      </label>
      {detail && <>
        <section className="space-y-2 rounded-lg bg-sidebar p-3 [overflow-wrap:anywhere]">
          <p className="font-semibold">Trace · {detail.turn}</p>
          <p>{scenes[detail.scene] ?? detail.scene} · {detail.outcome === 'complete' ? '已完成' : detail.outcome} · {detail.partial ? '部分覆盖' : '未标记缺口'}</p>
          <p>实际引用 {detail.references.length} 项 · {detail.supplied ? '已附证据' : '未附证据'} · {detail.explained ? '已附说明' : '无说明'}</p>
          <details>
            <summary className="cursor-pointer text-link">策略版本、工具阶段与引用摘要</summary>
            {Object.keys(detail.path).length > 0 && <div className="my-2 flex flex-wrap gap-2">
              {Object.entries(detail.path).map(([stage, value]) => <span key={stage}
                className="rounded border bg-background px-2 py-1 text-xs">{stages[stage]} · {value}</span>)}
            </div>}
            <p className="my-2">{Object.values(detail.versions).join('、')}</p>
            <ol>{detail.stages.map((s, i) => <li key={i}>{s.stage} · {s.elapsedMs} ms</li>)}</ol>
            {detail.references.map(hash => <p className="mt-1 font-mono text-xs" key={hash}>{hash}</p>)}
          </details>
          <p>排查线索 · {detail.finding}。原因须由维护人员核实。</p>
        </section>
        {detail.records.map(row => <details key={row.id} className="rounded-lg border p-3 [overflow-wrap:anywhere]">
          <summary className="cursor-pointer">{row.cause} · {row.scenario} · {row.verdict}</summary>
          <p>{row.submitted}</p>
          <p>修复前 · {row.before} · {row.beforeHash}</p>
          <p>修复后 · {row.after} · {row.afterHash}</p>
          <p>退化检查 · {row.check} · {row.checkHash}</p>
        </details>)}
        <ComparisonForm key={detail.id} canSave={!!project} busy={busy} submit={(values, reviewKey, show) => {
          const path = '/' + encodeURIComponent(detail.id)
          void run(async () => {
            if (reviewKey) {
              await send(path + '/regressions', { ...values, confirmed: true }, reviewKey)
              await select(detail.id)
            } else show((await (await send(path + '/preview', { ...values, simulation: true })).json()).verdict)
          })
        }} />
      </>}
    </>}
    {busy && <p role="status">正在核对…</p>}
    {error && <p role="alert">{error}</p>}
  </div>
}

function ComparisonForm({ canSave, busy, submit }: {
  canSave: boolean; busy: boolean
  submit: (values: Record<string, string>, reviewKey: string, show: (result: string) => void) => void
}) {
  const [cause, choose] = useState('')
  const [mode, setMode] = useState<'practice' | 'record'>()
  const [result, show] = useState('')
  const summary = useRef<HTMLParagraphElement>(null)
  useEffect(() => { if (result) summary.current?.scrollIntoView({ block: 'nearest' }) }, [result])
  const select = (name: string, label: string, options: string[]) => <label>{label}
    <select className={field} required name={name} defaultValue="">
      <option value="">请选择</option>
      {options.map(value => <option key={value}>{value}</option>)}
    </select>
  </label>
  return <fieldset className="min-w-0 space-y-3" disabled={busy}>
    <label className="block">问题定位
      <select className={field} value={cause} onChange={e => { choose(e.target.value); setMode(undefined); show('') }}>
        <option value="">待查</option>
        {causes.map(value => <option key={value}>{value}</option>)}
      </select>
    </label>
    {!mode ? <div className="flex flex-wrap gap-2">
      <Button variant="outline" disabled={!cause} onClick={() => setMode('practice')}>模拟人工确认</Button>
      {canSave && <Button variant="outline" disabled={!cause} onClick={() => setMode('record')}>登记项目回归</Button>}
    </div> : <form autoComplete="off" className="space-y-3" onChange={() => show('')} onSubmit={event => {
      event.preventDefault()
      const data = new FormData(event.currentTarget)
      const reviewKey = String(data.get('reviewKey') ?? '')
      data.delete('reviewKey')
      if (reviewKey) (event.currentTarget.elements.namedItem('reviewKey') as HTMLInputElement).value = ''
      const values = Object.fromEntries([...data].map(([k, v]) => [k, String(v)]))
      submit({ cause, ...values }, reviewKey, verdict => show(values.before + ' → ' + values.after + ' · ' + verdict))
    }}>
      <p className="text-muted">{mode === 'practice' ? '脱敏演练 · 示例遗漏 !64。对照仅在本次弹窗中展示，不写入项目。'
        : '项目回归 · 仅登记经核实的脱敏结果及证据摘要，不进入训练集。'}</p>
      <div className="grid gap-2 sm:grid-cols-2">
        {select('scenario', '脱敏复现条件', ['严格选材', '优先选材', '历史版本', '跨仓库同号', '来源撤权', '项目问答'])}
        {select('before', '修复前结果', results)}
        {select('after', '修复后结果', results)}
        {select('check', '退化检查', ['通过', '退化', '受阻'])}
      </div>
      {mode === 'record' && <>
        {[['beforeHash', '修复前'], ['afterHash', '修复后'], ['checkHash', '退化检查']].map(([name, label]) =>
          <label key={name} className="block">{label}证据 SHA-256
            <input required name={name} pattern="[0-9a-f]{64}" placeholder="脱敏报告的 64 位小写十六进制摘要" />
          </label>)}
        <label className="block">写入密钥<input type="password" autoComplete="off" name="reviewKey" required /></label>
        <label className="flex items-center gap-2"><input type="checkbox" required className="m-0 size-4 shrink-0" />已人工核实问题并确认材料脱敏</label>
      </>}
      <div className="flex gap-2">
        <Button type="submit">{mode === 'practice' ? '保存模拟对照' : '确认登记'}</Button>
        <Button type="button" variant="outline" onClick={() => { setMode(undefined); show('') }}>取消</Button>
      </div>
      {result && <p ref={summary} role="status" className="rounded-lg bg-sidebar p-3 font-medium">模拟对照 · {result}</p>}
    </form>}
  </fieldset>
}
