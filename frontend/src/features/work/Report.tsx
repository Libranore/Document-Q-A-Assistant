import { AssistantFrame } from '@/features/history/Assistant'
import type { PageObject } from '@/features/history/ContextPanel'
import { useEffect, useMemo, useRef } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, FileText, RefreshCw } from 'lucide-react'
import { RequestError } from '@/transport/api'
import { Button } from '@/ui/button'
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { checkAccess, reportApi, type Citation, type ReportView, type Requirement, type Scope, type Snapshot } from './reportApi'

function Sources({ items, label = '查看依据' }: { items?: Citation[]; label?: string }) {
  if (!items?.length) return null
  return (
    <details className="mt-2 text-sm">
      <summary className="cursor-pointer text-link">{label} · {items.length}</summary>
      {items.map((item, index) => (
        <div className="mt-2 border-l-2 pl-3" key={item.digest + index}>
          <p className="whitespace-pre-wrap">{item.quote}</p>
          {/^https?:\/\//i.test(item.url) &&
            <a className="text-link underline" href={item.url} target="_blank" rel="noreferrer">打开原始证据</a>}
        </div>
      ))}
    </details>
  )
}

const decisions = { IN_PROGRESS: '尚未确认', COMPLETED: '已确认交付', CANCELLED: '已取消' }
const time = (at: string) => new Date(at).toLocaleString('zh-CN')

function Reasons({ snapshot }: { snapshot: Snapshot }) {
  const failures = new Set<string>()
  const pending = new Set<string>()
  function test(label: string, result?: string) {
    if (result === '失败' || result === '结果矛盾') failures.add(label + result)
    if (result === '待测试') pending.add('待补' + label + '证据')
  }
  for (const item of snapshot.items) {
    test('联调', item.integrationTest)
    if (item.approval !== '已获批') pending.add(item.approval)
    if (item.implementation === '缺口') pending.add('实现缺口')
    if (item.implementation === '无法确定') pending.add('实现待核实')
    if (!item.merges.length) test('单仓测试', item.test)
    for (const merge of item.merges) {
      test('单仓测试', merge.test)
      if (merge.review !== '已获批') pending.add('MR 审批 · ' + merge.review)
    }
  }
  const reasons = [...failures, ...pending]
  if (!reasons.length) return null
  return (
    <ul className="mt-2 flex flex-wrap gap-2" aria-label="当前可见的核对原因">
      {reasons.map(reason => <li className="rounded-md border bg-background px-2 py-1 text-sm" key={reason}>{reason}</li>)}
    </ul>
  )
}

function RequirementCard({ row, deployment, decision }: { row: Requirement; deployment: Citation[]; decision?: string }) {
  const deployed = row.merges.length ? row.merges.every(m => m.deployment?.length) : deployment.length > 0
  const joint = row.integrationTest === '待测试' ? '未知，缺少匹配组合的可核实结果' : row.integrationTest
  return (
    <article className="rounded-xl border p-4">
      <h4 className="font-semibold">{row.scenario}</h4>
      <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1">
        <span>批准 · {row.approval}</span>
        <span>实现 · {row.implementation}</span>
        {!row.merges.length && <span>单仓测试{row.test}</span>}
        <span>联调{joint || '不涉及跨仓组合'}</span>
        <span>交付决定 · {decision ?? '历史修订，参见责任记录'}</span>
        <span>实际部署 · {deployed ? '存在匹配的部署记录' : '部署未知'}</span>
      </div>
      {row.todo && <p className="mt-2 font-medium">待处理 · {row.todo}</p>}
      {!row.merges.length && <Sources items={deployment} label="部署依据" />}
      <Sources items={row.evidence} />
      <Sources items={row.integration} label="联调依据" />
      {row.merges.map(m => (
        <div className="mt-3 rounded-lg bg-sidebar p-3 text-sm" key={m.repositoryId + '/' + m.mr}>
          <b>{m.repository} !{m.mr}</b>
          <code className="ml-2 text-muted">{m.sha}</code>
          <p className="mt-1 flex flex-wrap gap-x-4">
            <span>MR 审批 · {m.review}</span><span>实现 · {m.implementation}</span><span>单仓测试{m.test}</span>
          </p>
          <Sources items={m.evidence} label="单仓依据" />
          <Sources items={m.deployment} label="本仓部署依据" />
          <Sources items={m.discussions} label="讨论记录" />
          <Sources items={m.suggestions} label="修改建议" />
        </div>
      ))}
    </article>
  )
}

function Revision({ snapshot, decision }: { snapshot: Snapshot; decision?: string }) {
  return (
    <div className="grid min-w-0 gap-3">
      <p className="text-sm text-muted">报告 v{snapshot.revision} · {time(snapshot.at)} · 环境 {snapshot.environment} · 配置 {snapshot.configuration || '未指定'}</p>
      {snapshot.sha && <code>提交 {snapshot.sha}</code>}
      {snapshot.items.length ? snapshot.items.map(row => <RequirementCard key={row.scenario} row={row} deployment={snapshot.deployment} decision={decision} />)
        : <p>暂无可核实的需求点。</p>}
      <section className="rounded-xl border p-4">
        <h4 className="font-semibold">实际部署</h4>
        <p>{snapshot.deployment.length ? '存在匹配的部署记录' : '部署未知'}</p>
        <Sources items={snapshot.deployment} label="部署依据" />
        <Sources items={snapshot.release} label="发布决定，不能证明已部署" />
      </section>
    </div>
  )
}

function Completion({ report, submit }: { report: ReportView; submit: () => void }) {
  const latest = report.snapshots.at(-1)
  const target = report.target
  if (!report.canComplete || !report.read || !target || !latest?.verified) return null
  return (
    <Dialog>
      <DialogTrigger asChild><Button className="mt-3">正式确认完成</Button></DialogTrigger>
      <DialogContent className="top-1/2 left-1/2 grid w-[min(32rem,92vw)] -translate-1/2 gap-4 rounded-2xl p-6 [overflow-wrap:anywhere]">
        <DialogTitle className="text-lg font-semibold">确认完成交付</DialogTitle>
        <div>
          <p>{target.repository} · 需求 #{target.issue}{target.mr > 0 && ' · MR !' + target.mr}</p>
          <p className="text-sm text-muted">交付 {report.id} · 负责人 {report.owner}</p>
        </div>
        <div className="grid min-w-0 gap-2 rounded-xl bg-tint p-3 text-sm">
          <b>报告 v{latest.revision} · {latest.environment} · 配置 {latest.configuration || '未指定'}</b>
          {latest.versions?.length ? latest.versions.map(v => (
            <div key={v.repositoryId + '/' + v.mr}>
              仓库 #{v.repositoryId} · MR !{v.mr}<code className="block break-all">{v.sha}</code>
            </div>
          )) : <code className="break-all">{latest.sha}</code>}
        </div>
        <p>将重新核实审批和测试，成功后封存本次交付并记录你的决定。完成后不能取消或转交，也不会触发部署。</p>
        <div className="flex flex-wrap justify-end gap-2">
          <DialogClose asChild><Button variant="outline">返回核对</Button></DialogClose>
          <Button onClick={submit}>确认完成</Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function Document({ report, read, complete }: { report: ReportView; read: () => void; complete: () => void }) {
  const latest = report.snapshots.at(-1)
  const target = report.target
  return (
    <div className="mt-4 grid gap-4 [overflow-wrap:anywhere]">
      <section className="rounded-xl bg-tint p-4">
        <p className="font-medium">交付决定 · {decisions[report.status]} · 负责人 {report.owner}</p>
        {target && <p>{target.repository} · 需求 #{target.issue}{target.mr > 0 && ' · MR !' + target.mr}</p>}
        {report.versionStatus && <p>{report.versionStatus}</p>}
        {latest && report.status === 'IN_PROGRESS' && <Reasons snapshot={latest} />}
      </section>
      {latest ? <Revision snapshot={latest} decision={decisions[report.status]} /> : <p>当前无法核实报告内容。</p>}
      {report.status === 'IN_PROGRESS' && (
        <div>
          {report.canRead && latest ?
            <Button onClick={read}>我已阅读最新完整报告</Button>
            : <p role="status">{report.read ? '负责人已阅读本版报告' : '仅当前负责人可以记录完整可见的最新报告阅读。'}</p>}
          <Completion report={report} submit={complete} />
        </div>
      )}
      <h3 className="font-semibold">责任与版本记录</h3>
      {report.history.map((event, i) => (
        <p key={i}>{time(event.at)} · {event.actor} · {event.action} · {event.assignee} {event.reason}</p>
      ))}
      {report.snapshots.slice(0, -1).reverse().map(s => (
        <details key={s.revision}>
          <summary className="cursor-pointer text-link">历史报告 v{s.revision}</summary>
          <Revision snapshot={s} />
        </details>
      ))}
    </div>
  )
}

export function Report(scope: Scope) {
  const controller = useRef<AbortController | null>(null)
  const client = useQueryClient()
  const wrote = useRef<'read' | 'complete' | null>(null)
  function refreshRelated(completed: boolean) {
    const { generation, projectId, taskId } = scope
    void client.invalidateQueries({ predicate: ({ queryKey: [session, space, kind, id] }) => {
      if (session !== generation) return false
      if (space === 'todos') return Array.isArray(kind) && kind.includes(projectId)
      if (space === projectId && kind === 'responsibility') return true
      if (space !== 'me' && space !== projectId) return false
      return kind === 'activity' || (completed && kind === 'workbench' && (id === 'overview' || id === taskId))
    } })
  }
  const command = useMutation({ mutationFn: reportApi(scope), gcTime: 0, retry: false })
  const access = command.data?.access
  const check = useQuery({
    queryKey: ['report-access', scope.generation, scope.projectId, scope.taskId, access, command.submittedAt],
    enabled: !!access,
    initialData: true,
    staleTime: Infinity,
    refetchInterval: 5000,
    gcTime: 0,
    queryFn: async ({ signal }) => await checkAccess(scope, signal) === access,
  })
  const invalid = check.isError || check.data === false
  const report = invalid ? undefined : command.data?.report
  const page = useMemo<PageObject | undefined>(() => {
    const latest = report?.snapshots.at(-1)
    if (!latest) return
    const label = '完整报告 · v' + latest.revision
    return report?.target ? { kind: 'report', project: scope.projectId, label, ...report.target }
      : { kind: 'readonly', label }
  }, [report, scope.projectId])
  useEffect(() => () => controller.current?.abort(), [])
  function open(read?: ReportView, complete = false) {
    controller.current?.abort()
    controller.current = new AbortController()
    if (complete) wrote.current = 'complete'
    else if (read && !wrote.current) wrote.current = 'read'
    command.mutate({ signal: controller.current.signal, read, complete })
  }
  return (
    <Dialog onOpenChange={visible => {
      if (visible) open()
      else {
        controller.current?.abort()
        if (wrote.current) refreshRelated(wrote.current === 'complete')
        wrote.current = null
        command.reset()
      }
    }}>
      <DialogTrigger asChild><Button className="mt-5 mr-2"><FileText size={16} />查看完整报告</Button></DialogTrigger>
      <DialogContent className="inset-0 h-dvh max-h-dvh w-full">
        <AssistantFrame detail page={page}>
        <div className="mx-auto max-w-4xl px-4 pb-12 sm:px-8">
          <header className="sticky top-0 z-10 flex flex-wrap items-center gap-3 border-b bg-background py-3 pr-10">
            <DialogClose asChild><Button variant="ghost"><ArrowLeft size={16} />返回摘要</Button></DialogClose>
            <DialogTitle className="text-lg font-semibold">完整报告</DialogTitle>
            <Button variant="outline" disabled={command.isPending} onClick={() => open()}><RefreshCw size={16} />刷新报告</Button>
          </header>
          {command.isPending && <p className="my-5" role="status">正在核实当前版本和证据…</p>}
          {command.isError && <p className="my-5" role="alert">{command.error instanceof RequestError && command.error.status === 409
            ? '责任、权限或版本已变化，请刷新报告并重新核对。完成前请重新阅读并确认。' : '无法核实报告，请检查权限并刷新报告。'}</p>}
          {invalid && <p className="my-5" role="alert">报告或可见范围已变化，请刷新并重新核对。</p>}
          {!invalid && command.data && <Document report={command.data.report} read={() => open(command.data?.report)} complete={() => open(command.data?.report, true)} />}
        </div>
        </AssistantFrame>
      </DialogContent>
    </Dialog>
  )
}
