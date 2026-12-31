import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChartNoAxesColumn, RotateCw } from 'lucide-react'
import { request, type Identity } from '@/transport/api'
import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'

const dimensions = { scene: '场景', project: '项目', model: '模型', task: '任务', conversation: '会话', user: '用户' }
const scenes: Record<string, string> = {
  manual: '个人手册问答', project: '项目问答', brief: '动态简报', delivery: '交付核对', release: '上线查证',
}
type Totals = {
  calls: number; failures: number; retries: number; timeouts: number; possiblyBilled: number; unconfirmed: number
  tokens: number | null; costMicros: number | null; unknownTokens: number; unknownCosts: number; cacheHits: number
}
type Report = { totals: Totals; groups: { key: string; label: string; totals: Totals }[] }

function amount(value: number | null, missing: number, unit = '') {
  return <>{value === null ? '—' : value.toLocaleString() + unit}
    {missing > 0 && <span className="block text-xs font-normal text-muted">{missing} 次未知</span>}</>
}

// Civil days follow the browser timezone, including 23- and 25-hour days.
function boundary(day: string, next = false) {
  const date = new Date(day + 'T00:00:00')
  if (next) date.setDate(date.getDate() + 1)
  return date.toISOString()
}

function ReportBody({ identity }: { identity: Identity }) {
  const [group, setGroup] = useState<keyof typeof dimensions>('scene')
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const invalid = !!end && start > end
  const result = useQuery({
    queryKey: ['usage', identity.generation, group, start, end],
    enabled: !invalid, refetchInterval: 5000,
    queryFn: async ({ signal }): Promise<Report> => {
      const params = new URLSearchParams({ group })
      if (start) params.set('from', boundary(start))
      if (end) params.set('until', boundary(end, true))
      const response = await request('/api/workbench/usage?' + params, {
        signal, headers: { 'X-Session-Generation': identity.generation },
      })
      return response.json()
    },
  })
  const data = result.data
  const t = data?.totals
  return (
    <>
      <div className="mt-4 grid grid-cols-2 items-end gap-3 text-xs text-muted sm:grid-cols-[1fr_1fr_1fr_auto]">
        <label>开始日期<input type="date" value={start} onChange={e => setStart(e.target.value)} /></label>
        <label>结束日期<input type="date" value={end} onChange={e => setEnd(e.target.value)} /></label>
        <label>汇总方式
          <select className="mt-2 block h-9 w-full rounded-lg border border-input bg-background px-2"
            value={group} onChange={e => setGroup(e.target.value as keyof typeof dimensions)}>
            {Object.entries(dimensions).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
          </select>
        </label>
        <Button size="sm" variant="outline" disabled={invalid || result.isFetching} onClick={() => result.refetch()}>
          <RotateCw size={14} />刷新
        </Button>
      </div>
      {invalid ? <p role="alert" className="my-6">结束日期不能早于开始日期。</p>
        : result.isError ? <p role="alert" className="my-6">暂时无法核验个人用量，请刷新重试。</p>
        : !data || !t ? <p role="status" className="my-6">正在核对用量…</p>
        : data.groups.length === 0 ? <p role="status" className="my-8 text-muted">这段时间没有调用或缓存复用。</p>
        : <>
          <dl className="mt-5 grid grid-cols-2 gap-4 rounded-xl bg-sidebar p-4 sm:grid-cols-4">
            {[
              ['模型请求', t.calls], ['缓存复用', t.cacheHits], ['已知 Token', amount(t.tokens, t.unknownTokens)],
              ['已知预估费用', amount(t.costMicros, t.unknownCosts, ' 微美元')],
            ].map(([name, value]) => <div key={String(name)}>
              <dt className="text-xs text-muted">{name}</dt><dd className="mt-1 text-lg font-semibold">{value}</dd>
            </div>)}
          </dl>
          <p className="my-3 text-[13px] text-body">失败 {t.failures} 次，含超时 {t.timeouts} 次 · 重试 {t.retries} 次 · 可能计费 {t.possiblyBilled} 次</p>
          {t.unconfirmed > 0 && <p className="mb-3 text-xs text-muted">其中 {t.unconfirmed} 次简报任务中断后无法确认是否外发，按任务申请时间列入可能计费，未计入请求和重试。</p>}
          <div className="max-h-60 overflow-auto">
            <table className="w-full min-w-[580px] text-right text-[13px] tabular-nums">
              <thead className="sticky top-0 bg-background text-muted"><tr>
                {[dimensions[group], '请求', '失败', '重试', '缓存', 'Token', '预估微美元'].map((h, i) =>
                  <th key={h} className={'border-b py-2 font-normal ' + (!i ? 'text-left' : '')}>{h}</th>)}
              </tr></thead>
              <tbody>{data.groups.map(({ key, label, totals: row }) =>
                <tr className="border-b" key={key}>
                  <th className="max-w-48 py-2 pr-2 text-left font-medium">
                    {group === 'scene' ? scenes[key] ?? label : label}
                    {key !== label && <span className="block text-xs text-muted">{key}</span>}
                  </th>
                  <td>{row.calls}</td><td>{row.failures}</td><td>{row.retries}</td><td>{row.cacheHits}</td>
                  <td>{amount(row.tokens, row.unknownTokens)}</td><td>{amount(row.costMicros, row.unknownCosts)}</td>
                </tr>)}</tbody>
            </table>
          </div>
        </>}
      <p className="mt-4 text-xs leading-5 text-muted">按本地日期统计本人已记录的调用。重试计入请求，缓存复用单列。
        预估费用按服务方回报的 Token 数乘以调用时的许可单价上限计算。未回报或缺少费率的费用未知，超时仍可能计费。实际金额以服务方账单为准。</p>
    </>
  )
}

export function UsageDialog({ identity }: { identity: Identity }) {
  return <Dialog>
    <DialogTrigger asChild>
      <Button variant="ghost" className="nav-item"><ChartNoAxesColumn size={18} />个人用量</Button>
    </DialogTrigger>
    <DialogContent className="left-1/2 top-1/2 w-[min(740px,94vw)] -translate-x-1/2 -translate-y-1/2 rounded-xl p-5 sm:p-6">
      <DialogTitle>个人用量</DialogTitle>
      <ReportBody key={identity.generation} identity={identity} />
    </DialogContent>
  </Dialog>
}
