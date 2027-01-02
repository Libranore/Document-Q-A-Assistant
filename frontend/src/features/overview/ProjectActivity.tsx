import { type Ref, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Activity, ArrowLeft, RefreshCw } from 'lucide-react'
import { repositoryApi } from '@/features/repositories/api'
import { Button } from '@/ui/button'
import { BriefAnalysis } from './BriefAnalysis'

const labels = { open: '当前未结', risks: '需要关注', changes: '最近变化', documents: '近期资料' }
type Section = keyof typeof labels
type Entry = { key: string; title: string; at?: string; fresh?: boolean; reason: string }
type Snapshot = {
  factsRevision: string
  accessRevision?: string
  counts: Record<Section, number>; highlights: Record<Section, Entry[]>; zone: string
  items: Entry[]; receipt?: { token: string }; previous?: string; joined?: Record<string, string>; asOf: string; nextCursor?: string
}
type Scope = { generation: string; project?: string }
const endpoint = '/api/workbench/activity'
function time(value?: string | null) {
  return value ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '未知'
}

function Rows({ entries, label, previous }: { entries: Entry[]; label: string; previous?: string }) {
  if (!entries.length) return <p className="py-3 text-sm text-muted">暂无记录</p>
  return <ol aria-label={label}>{entries.map(entry =>
    <li className="grid gap-1 border-b py-3 text-sm break-all" key={entry.key}>
      <span>{entry.title} · {entry.reason}</span>
      <small className="text-muted">
        {previous && (entry.fresh ?? (entry.at && Date.parse(entry.at) > Date.parse(previous))) && <b className="mr-2 text-link">新增</b>}
        {time(entry.at)}
      </small>
    </li>)}</ol>
}

function SyncPosition({ project, generation, refresh, names }: Required<Scope> & { refresh: number; names?: boolean }) {
  const result = useQuery({
    queryKey: [generation, project, 'activity-sync', refresh],
    gcTime: 0, retry: false, refetchInterval: 3000, refetchOnWindowFocus: 'always',
    queryFn: ({ signal }) => repositoryApi(project, generation).read(false, signal),
  })
  const { refetch } = result
  useEffect(() => {
    const check = () => { void refetch() }
    window.addEventListener('repository-access-changed', check)
    return () => window.removeEventListener('repository-access-changed', check)
  }, [refetch])
  const repos = result.isSuccess && !result.isFetching ? result.data.repositories : undefined
  return <div className="mt-3 text-xs text-muted">
    {result.isPending || result.isFetching ? '正在核实同步范围…' : !repos?.length ? '同步范围未知 · 请在仓库与同步中核实授权' :
      <><p>GitLab 最近成功同步 · 仅限当前可核实来源{result.data?.partial && ' · 部分同步未完成'}</p>
        {repos.map(repo => <p className="break-all" key={repo.id}>{names ? repo.path : '已授权来源'} · {time(repo.lastSuccess)}
          {repo.failed ? ' · 同步失败' : !repo.connected && ' · 待复核'}</p>)}</>}
  </div>
}

function BriefSources({ generation, joined, refresh, selected, select }: {
  generation: string; joined?: Record<string, string>; refresh: number; selected: string; select: (id: string) => void
}) {
  const projects = Object.entries(joined ?? {})
  return <div className="mb-3 text-xs text-muted">
    <p>仅含已加入项目的本地交付职责 · 外部证据待核实，打开报告查看当前结论。</p>
    {!!projects.length && <label className="mt-2 flex flex-wrap items-center gap-2">核实同步来源
      <select className="max-w-full rounded-md border bg-background p-1" value={selected}
        onChange={event => select(event.target.value)}>
        <option value="">选择项目查看同步时间和缺口</option>
        {projects.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select>
    </label>}
    {selected && joined?.[selected] &&
      <SyncPosition names key={selected} generation={generation} project={selected} refresh={refresh} />}
  </div>
}

function PersonalBrief({ data, more, heading }: { data: Snapshot; more: () => void; heading: Ref<HTMLHeadingElement> }) {
  return <div className="mt-4 grid min-w-0 gap-5 rounded-2xl bg-tint p-4 lg:grid-cols-2">
    <div>
      <h3 className="font-semibold">当前未结</h3>
      {data.counts.open > data.highlights.open.length && <p className="text-xs text-muted">仅列前三项，点上方「当前未结」查看全部。</p>}
      {data.highlights.open.length ? <Rows entries={data.highlights.open} label="未结交付" /> : <p className="py-3 text-sm text-muted">暂无未结交付</p>}
      <h3 className="mt-2 font-semibold">建议行动</h3>
      <p className="mt-1 text-sm">{data.counts.open
        ? '未结按截止时间排列，优先级请查看下方待办。打开完整报告核实证据。时间窗只筛选变化。'
        : '可在下方查看待办、进入已加入项目或继续工作。'}</p>
    </div>
    <div>
      <h3 tabIndex={-1} ref={heading} className="font-semibold">上次查看后变化</h3>
      {data.items.length ? <Rows entries={data.items} label="本次变化" /> : <p className="py-3 text-sm text-muted">本窗口暂无新变化</p>}
      {data.nextCursor && <Button variant="outline" onClick={more}>继续查看变化</Button>}
    </div>
  </div>
}

export function ProjectActivity({ generation, project, membership }: Scope & { membership?: string }) {
  const [selected, select] = useState('')
  const [briefCursor, setBriefCursor] = useState<string>()
  const [period, setPeriod] = useState('today')
  const [section, setSection] = useState<Section>()
  const [cursor, setCursor] = useState<string>()
  const [automatic, setAutomatic] = useState(false)
  const [refresh, reload] = useState(0)
  const restore = useRef<{ key: Section; top: number } | null>(null)
  const panel = useRef<HTMLElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const [failed, setFailed] = useState(false)
  const headers = { 'X-Session-Generation': generation }
  const params = new URLSearchParams({ window: period })
  if (project) params.set('project', project)
  const scope = [generation, project ?? 'me', 'activity', period, refresh, membership]
  async function read(query: URLSearchParams, signal: AbortSignal): Promise<Snapshot> {
    const response = await fetch(endpoint + '?' + query, { headers, signal, cache: 'no-store', redirect: 'error' })
    if (!response.ok) throw new Error()
    return response.json()
  }
  const access = useQuery({
    queryKey: [...scope, 'brief-access'],
    meta: { live: 'activity', params: { window: period, project } }, retry: false, gcTime: 0,
    queryFn: async ({ signal }) => {
      const result = await read(new URLSearchParams({ access: 'brief', window: period, ...(project ? { project } : {}) }), signal)
      if (!result.accessRevision) throw new Error()
      return result
    },
  })
  useEffect(() => { if (access.isRefetchError) setAutomatic(true) }, [access.isRefetchError])
  const { refetch: checkAccess } = access
  useEffect(() => {
    const check = () => { void checkAccess() }
    window.addEventListener('repository-access-changed', check)
    return () => window.removeEventListener('repository-access-changed', check)
  }, [checkAccess, project])
  const summary = useQuery({
    queryKey: [...scope, 'summary', briefCursor], gcTime: 0,
    queryFn: ({ signal }) => {
      const query = new URLSearchParams(params)
      if (briefCursor) query.set('cursor', briefCursor)
      return read(query, signal)
    },
  })
  const detail = useQuery({
    queryKey: [...scope, section, cursor], enabled: !!section, gcTime: 0,
    queryFn: ({ signal }) => {
      const query = new URLSearchParams(params)
      if (section) query.set('section', section)
      if (cursor) query.set('cursor', cursor)
      return read(query, signal)
    },
  })
  const permitted = (project && !summary.data?.accessRevision) || (access.isSuccess &&
    access.data.accessRevision === summary.data?.accessRevision &&
    (!access.data.factsRevision || access.data.factsRevision === summary.data?.factsRevision) &&
    (!section || !detail.isSuccess || detail.data.accessRevision === access.data.accessRevision))
  useEffect(() => {
    // Refresh the displayed facts first. A changed revision also unmounts both previous AI outputs.
    if (permitted || !summary.isSuccess || !access.data?.factsRevision || access.isError || section) return
    // On a visibility change keep old content hidden until the viewer refreshes.
    // Automatic updates may only replace facts inside the same authorized scope.
    if (summary.data.accessRevision !== access.data.accessRevision) return
    setAutomatic(true)
    setBriefCursor(undefined)
    reload(n => n + 1)
  }, [permitted, summary.isSuccess, summary.data, access.data, access.isError, section])
  const data = permitted && summary.isSuccess && summary.data.counts && (project || Array.isArray(summary.data.items))
    ? summary.data : undefined
  // Returning from detail reuses the mounted summary and its single-use receipt.
  const receipt = section
    ? data && detail.isSuccess && !detail.isFetching ? detail.data.receipt : undefined
    : (!automatic || briefCursor) && !summary.isFetching ? data?.receipt : undefined
  const acknowledged = useRef(new WeakSet<NonNullable<Snapshot['receipt']>>())
  useEffect(() => {
    if (!receipt || !panel.current || acknowledged.current.has(receipt)) return
    const controller = new AbortController()
    const reportDisplay = () => {
      if (document.visibilityState !== 'visible' || !panel.current || acknowledged.current.has(receipt)) return
      acknowledged.current.add(receipt)
      setFailed(false)
      void fetch(endpoint + '/seen', {
        method: 'POST', headers: { 'X-Session-Generation': generation, 'Content-Type': 'application/json' },
        signal: controller.signal, redirect: 'error', body: JSON.stringify(receipt),
      }).then(res => { if (!controller.signal.aborted) setFailed(!res.ok) })
        .catch(() => { if (!controller.signal.aborted) setFailed(true) })
    }
    let frame = 0
    const schedule = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => { frame = requestAnimationFrame(reportDisplay) })
    }
    schedule()
    document.addEventListener('visibilitychange', schedule)
    return () => {
      document.removeEventListener('visibilitychange', schedule)
      cancelAnimationFrame(frame)
      controller.abort()
    }
  }, [receipt, generation])

  useLayoutEffect(() => {
    if (section) { heading.current?.focus(); return }
    const saved = restore.current
    const main = panel.current?.closest('main')
    if (saved && main) {
      panel.current?.querySelector<HTMLButtonElement>('[data-metric="' + saved.key + '"]')?.focus({ preventScroll: true })
      main.scrollTop = saved.top
      restore.current = null
    }
  }, [section, cursor])
  const focusNext = useRef(false)
  useLayoutEffect(() => {
    if (!briefCursor || section || summary.isError) focusNext.current = false
    if (focusNext.current && data && heading.current) {
      focusNext.current = false
      // The pagination button unmounts while loading. Respect any focus moved by the user.
      if (document.activeElement === document.body) heading.current.focus()
    }
  }, [briefCursor, section, summary.isError, data])
  const refreshPage = () => { setAutomatic(false); setFailed(false); setBriefCursor(undefined); setCursor(undefined); setSection(undefined); reload(n => n + 1) }
  const metrics = (Object.keys(labels) as Section[]).filter(k => project || k !== 'documents')
  return <section ref={panel} aria-label="工作动态" className="mt-5">
    <div className="flex flex-wrap items-center gap-2">
      <Activity size={18} /><h2 className="mr-auto">{project ? '项目动态' : '个人简报'}</h2>
      {!section && [['today', '今天'], ['week', '近七天']].map(([value, text]) =>
        <Button key={value} size="sm" variant={period === value ? 'default' : 'ghost'}
          aria-pressed={period === value} onClick={() => { setBriefCursor(undefined); setAutomatic(false); setPeriod(value); setFailed(false) }}>{text}</Button>)}
      <Button size="sm" variant="outline" onClick={refreshPage}><RefreshCw size={14} />刷新动态</Button>
    </div>
    {!data ? summary.isPending || access.isPending ? <p role="status">正在读取动态…</p> :
      <Button variant="link" onClick={refreshPage}>动态暂不可用，重新加载</Button> : <>
    <p className="my-3 text-xs text-muted">截至 {time(data.asOf)} · {data.zone} · {data.previous ? '上次查看 ' + time(data.previous) : '本窗口首次查看'}
      {failed && ' · 查看时间未保存'}</p>
    {!project && <BriefSources generation={generation} joined={data.joined} refresh={refresh} selected={selected} select={select} />}
    {section ? <>
      <Button variant="link" onClick={() => { setCursor(undefined); setSection(undefined) }}><ArrowLeft size={14} />{project ? '返回项目指标' : '返回个人简报'}</Button>
      <h3 tabIndex={-1} ref={heading}>{labels[section]} · {period === 'week' ? '近七天' : '今天'}</h3>
      {detail.isPending ? <p role="status">读取明细…</p> : detail.isError ? <p role="alert">范围已变化或不可用，请刷新动态。</p> :
        <>
          <p>共 {detail.data.counts[section]} 项</p>
          <Rows entries={detail.data.items} label="指标明细" previous={detail.data.previous ?? data.previous} />
          {cursor && <Button variant="link" onClick={() => setCursor(undefined)}>首批动态</Button>}
          {detail.data.nextCursor && <Button variant="outline" onClick={() => setCursor(detail.data.nextCursor)}>下一批动态</Button>}
        </>}
    </> : <>
      <div className="grid grid-cols-2 gap-3 sm:flex">
        {metrics.map(key => <button key={key} data-metric={key}
          className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2 rounded-xl border p-3 text-sm hover:bg-accent"
          onClick={() => {
            restore.current = { key, top: panel.current?.closest('main')?.scrollTop ?? 0 }
            setSection(key)
          }}>{labels[key]} <b className="text-xl text-link">{data.counts[key]}</b></button>)}
      </div>
      {data.accessRevision && data.factsRevision &&
        <BriefAnalysis automatic={automatic} key={[generation, period, data.accessRevision, data.factsRevision].join('/')} generation={generation}
          scope={{ project, window: period, accessRevision: data.accessRevision, factsRevision: data.factsRevision }} />}
      {!project && <PersonalBrief data={data} heading={heading} more={() => {
        focusNext.current = true
        setBriefCursor(data.nextCursor)
      }} />}
      {project && <p className="mt-3 text-sm text-muted">未结不受时间窗限制 · 优先处理待分配、待阅读和本人未结的交付，证据风险请按权限打开摘要核实。</p>}
      {project && <div className="grid gap-5 pt-4 xl:grid-cols-3">
        <div><h3>交付风险与待核对事项</h3><Rows entries={data.highlights.risks} label="需关注的交付" /></div>
        <div><h3>变更时间线</h3><Rows entries={data.highlights.changes} label="时间线" previous={data.previous} /></div>
        <div><h3>近期共享资料</h3><Rows entries={data.highlights.documents} label="已共享版本" previous={data.previous} /></div>
      </div>}
    </>}
    {project && <SyncPosition generation={generation} project={project} refresh={refresh} />}
    </>}
  </section>
}
