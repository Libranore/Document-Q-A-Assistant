import type { Detail } from './Detail'
import { AnswerViews } from './AnswerViews'

type Decision = { approvedAt: string; approvedSha: string; relation: 'conflict' | 'replaces' | 'previous' | '' }
type Version = { at: string; mr: number; branch: string; decision?: Decision }
export type Citation = {
  repository?: string; href: string; path: string; sha: string; label: string; quote: string; version?: Version
}

function time(value: string) {
  return value.replace('T', ' ').replace(/(\.\d+)?Z$/, ' UTC')
}

function Review({ citation, decision }: { citation: Citation; decision: Decision }) {
  return (
    <p>
      <span className="text-xs text-muted">{time(decision.approvedAt)} · {citation.repository} !{citation.version?.mr}
        {' · '}{decision.approvedSha.slice(0, 8)}</span>
      <span className="block">{citation.quote}{citation.quote.length === 160 && '…'}</span>
    </p>
  )
}

export function Answer({ text, citations, detail }: { text: string; citations?: Citation[]; detail?: Detail }) {
  const commits = (citations ?? []).flatMap(c => c.version ? [{ citation: c, version: c.version }] : [])
  const approvals = commits.flatMap(({ citation, version }) => version.decision
    ? [{ citation, decision: version.decision }] : [])
  const newest = Math.max(...approvals.map(a => Date.parse(a.decision.approvedAt)))
  const latest = approvals.filter(a => Date.parse(a.decision.approvedAt) === newest)
  const past = approvals.filter(a => Date.parse(a.decision.approvedAt) < newest)
  const conflict = approvals.some(a => a.decision.relation === 'conflict')
  const replaced = latest.some(a => a.decision.relation === 'replaces')
  const unique = new Map(commits.map(c => [JSON.stringify([c.citation.repository, c.version.mr, c.citation.sha]), c]))
  return (
    <div className="space-y-3 [overflow-wrap:anywhere]">
      {!approvals.length && <p className="whitespace-pre-wrap leading-7">{text}</p>}
      {commits.length > 0 && (
        <section aria-label="版本核对" className="space-y-2">
          {conflict ? <p className="font-semibold">冲突 · 获批内容有差异，无法确认替代关系或当前规则。</p>
            : replaced && <p className="font-semibold">事实 · 获批修订明确替代旧决定，仍须核对生效条件。</p>}
          <dl className="grid grid-cols-[6.25em_minmax(0,1fr)] gap-2 rounded-lg bg-sidebar p-3 text-sm leading-6">
            <dt className="font-semibold">最新获批需求</dt>
            <dd>{latest.length ? latest.map(a => <Review key={a.citation.href} {...a} />) : '未知 · 本轮未确认整体获批。'}</dd>
            <dt className="font-semibold">历史决定</dt>
            <dd>{past.length ? past.map(a => <Review key={a.citation.href} {...a} />) : '未核实更早的决定。'}</dd>
            <dt className="font-semibold">当前代码</dt>
            <dd>
              {[...unique.values()].map(({ citation: c, version: v }) => (
                <p key={c.href}>{time(v.at)} · {c.repository} !{v.mr} · {v.branch} · {c.sha.slice(0, 8)}</p>
              ))}
              <p>仅核实引用所在提交，当前实现未知。</p>
            </dd>
            <dt className="font-semibold">实际部署</dt>
            <dd>未知 · 本轮无对应环境的部署记录。</dd>
          </dl>
        </section>
      )}
      {!!approvals.length && <p className="whitespace-pre-wrap leading-7">{text}</p>}
      {detail === 'detailed' && !!citations?.length && (
        <section className="space-y-1 rounded-lg bg-sidebar p-3 text-sm">
          <h3 className="font-semibold">依据说明</h3>
          <p>本轮核对了 {citations.length} 个引用片段。请按下方来源和版本打开原文，逐项核对适用条件。</p>
          {commits.length > 0 && <p>提交记录用于确认代码版本。批准、测试和实际部署需分别核实。</p>}
        </section>
      )}
      {!!citations?.length && citations.every(c => c.quote) && <AnswerViews citations={citations} detailed={detail === 'detailed'} />}
    </div>
  )
}

type Check = { scenario: string; approval: string; implementation: string; test: string; todo: string }
type Release = { repository: string; mr: number; sha: string; deploymentTimes: string[] }
export type Report = { revision: number; at: string; environment: string; versions: Release[]; checks: Check[] }
export type Source = { url: string; quote: string; digest: string }

export function AnswerReport({ reports = [], sources, detail }: { reports?: Report[]; sources: Source[]; detail?: Detail }) {
  return (
    <div className="space-y-2 [overflow-wrap:anywhere]">
      {reports.map((report, i) => (
        <div key={i} className={detail === 'concise' ? 'text-sm' : 'space-y-1 rounded-lg bg-sidebar p-3 text-sm'}>
          {report.versions.map(v => (
            <p key={v.repository + v.mr}>
              事实 · {report.environment} · {v.repository} !{v.mr} · {v.sha.slice(0, 8)} ·
              {v.deploymentTimes.length ? ' 已上线，部署完成时间 ' + v.deploymentTimes.map(t => t || '未知').join('、') : ' 实际部署未知'}
            </p>
          ))}
          {report.checks.map((row, index) => (
            <p key={index}>{row.scenario} · {row.test === '结果矛盾' ? '冲突 · ' : ''}{row.test === '待测试' ? row.test : '测试' + row.test}
              {row.todo && ' · 建议' + row.todo}</p>
          ))}
        </div>
      ))}
      <details open={detail === 'detailed'}>
        <summary className="cursor-pointer font-semibold">{detail === 'detailed' ? '交付证据' : '展开交付证据'} · {sources.length}</summary>
        <section aria-label="交付证据" className="space-y-2 text-sm">
          {reports.map((report, i) => (
            <div key={i} className="space-y-2 pt-2">
              <h3 className="font-semibold">交付报告 V{report.revision} · {report.environment} · {report.at}</h3>
              {report.versions.map(v => (
                <p key={v.repository + v.mr}>{v.repository} · MR !{v.mr} · {v.sha}</p>
              ))}
              {!!report.checks.length && (
                <div className="overflow-auto">
                  <table className="w-full min-w-96 text-left">
                    <thead><tr>{['用例', '审批', '实现推断', '测试', '待确认'].map(h =>
                      <th className="p-2" key={h}>{h}</th>)}</tr></thead>
                    <tbody>{report.checks.map((row, index) => (
                      <tr key={index} className="border-t align-top">
                        {[row.scenario, row.approval, row.implementation, row.test, row.todo].map((v, j) =>
                          <td className="p-2" key={j}>{v || '—'}</td>)}
                      </tr>
                    ))}</tbody>
                  </table>
                </div>
              )}
            </div>
          ))}
          <h3 className="font-semibold">实际引用 · GitLab 原文与代码片段</h3>
          {sources.map(source => (
            <p key={source.digest} className="whitespace-pre-wrap border-t pt-2">
              {/^https?:\/\//i.test(source.url)
                ? <a className="text-link underline" target="_blank" rel="noreferrer" href={source.url}>
                    {source.url.includes('/-/blob/') ? <code>{source.quote}</code> : source.quote}
                  </a>
                : source.quote}
            </p>
          ))}
        </section>
      </details>
    </div>
  )
}
