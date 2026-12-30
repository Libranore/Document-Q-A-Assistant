import { useState } from 'react'
import { Button } from '@/ui/button'
import type { Citation } from './Answer'

const modes = ['解释', '举例', '简化', '对比版本'] as const
type Mode = typeof modes[number]

export function AnswerViews({ citations, detailed }: { citations: Citation[]; detailed?: boolean }) {
  const [mode, setMode] = useState<Mode | undefined>(detailed ? '解释' : undefined)
  const approved = citations.filter(c => c.version?.decision)
  const conflict = approved.some(c => c.version?.decision?.relation === 'conflict')
  const samples = approved.length ? approved : citations
  const sample = samples[0]
  return (
    <div className="space-y-2 text-sm">
      <div className="flex flex-wrap gap-1" role="group" aria-label="核对回答">
        {modes.map(action => (
          <Button key={action} type="button" variant={mode === action ? 'default' : 'outline'} size="sm"
            aria-pressed={mode === action} onClick={() => setMode(mode === action ? undefined : action)}>
            {action}
          </Button>
        ))}
      </div>
      {mode === '解释' && (
        <p className="leading-6">
          {approved.length
            ? '可确认的是这些版本的整体审批记录。只有原文明确替代范围，才能把较新的获批规则当作对旧决定的修订。'
            : '本轮引用能证明原文怎么写，未核实与所问要求匹配的整体批准。'}
          {conflict && '当前有多份获批内容不同。请先核实分支、环境和生效条件。'}
          提交、测试和部署各自需要对应的记录。
        </p>
      )}
      {mode === '举例' && (
        <div className="border-l-2 pl-3">
          <p>以本轮引用为例 · {sample.path} · {sample.sha.slice(0, 8)}</p>
          <p className="my-1 whitespace-pre-wrap">{sample.quote}{sample.quote.length === 160 && '…'}</p>
          <p className="text-muted">示意 · 即使这个版本已合并，也要核对同一提交在目标环境的部署记录。</p>
        </div>
      )}
      {mode === '简化' && (
        <p>{conflict ? '获批规则有冲突，先核对适用范围。' : approved.length
          ? '已找到整体批准，生效条件仍以原文为准。' : '已有原文，整体批准未核实。'}
          仅凭这些引用不能确认线上行为。</p>
      )}
      {mode === '对比版本' && (
        <div className="overflow-x-auto">
          <table aria-label="版本差异" className="w-full min-w-80 text-left">
            <caption className="pb-2 text-left text-muted">实际引用的片段对照 · {citations.length === 1
              ? '仅一个片段，无法确认差异' : '按来源分别核对'}</caption>
            <thead><tr><th className="p-2">来源和版本</th><th className="p-2">原文片段</th></tr></thead>
            <tbody>
              {citations.map(c => (
                <tr key={c.href} className="border-t align-top">
                  <td className="w-2/5 p-2">
                    {c.repository} {c.version && '!' + c.version.mr + ' · ' + c.version.branch}
                    <p>{c.path} · {c.sha.slice(0, 8)}</p>
                    <p className="text-muted">{c.version?.decision ? '获批需求' : c.label}</p>
                  </td>
                  <td className="whitespace-pre-wrap p-2">{c.quote}{c.quote.length === 160 && '…'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
