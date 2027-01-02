import type { Selection } from './Materials'
import { useLayoutEffect, useState } from 'react'
import { Button } from '@/ui/button'

export type PageRef = { document: string; version: number }
export type PageObject = { label: string } & (
  | { kind: 'manual'; id: string; version: number }
  | { kind: 'document' } & PageRef
  | { kind: 'report'; project: string; repository: string; issue: number; mr: number }
  | { kind: 'readonly' }
)
type Source = { id: number; path: string }
type Attachment = Extract<PageObject, { kind: 'report' | 'document' }>
type Choice = { page?: Attachment; compare?: boolean }
export type QuestionBody = {
  question: string; detail?: string; conversationId: string | null; asOf: string
  scope: (Filters & Partial<Selection>) | null
}
export type ProjectQueue = { after: string; status: 'complete' | 'stopped'; body: QuestionBody }
export type ProjectDraft = {
  materials?: Selection
  queued?: ProjectQueue
  revision: string; selected?: string; fresh?: boolean; access?: string
  fields?: Record<string, string>; choice?: Choice
}
export type ProjectAssistant = {
  page?: PageObject
  host: HTMLElement | null
  draft?: ProjectDraft
  resumeDraft?: () => void
  save: (draft: ProjectDraft) => void
  remember: (id?: string) => void
}

type Filters = {
  repositoryId: number | null; mr: number | null; issue: number | null; business: string; branch: string
}

function conflict(question: string, pages: PageRef[]) {
  const versions = Array.from(question.matchAll(/(?:\bv|版本\s*|第\s*(?=\d+版))(\d+)(?!\d)/gi))
  return versions.some(match => !pages.some(page => page.version === Number(match[1])))
}

export function usePageContext(assistant: ProjectAssistant | undefined, project: string,
  selected: string | undefined, previous: PageRef[] = [], sources: Source[], reset: () => void, queued?: ProjectQueue) {
  const [materials, setMaterials] = useState(assistant?.draft?.materials)
  const [fields, setFields] = useState<Record<string, string>>(assistant?.draft?.fields ?? {})
  const [choice, choose] = useState(assistant?.draft?.choice)
  const object = assistant?.page
  const page = object?.kind === 'document' || object?.kind === 'report' && object.project === project ? object : undefined
  const explicit = !!(fields.repository || fields.mr || fields.issue || fields.branch || fields.asOf)
  // Empty conversations follow a page only while the user hasn't fixed a range or started a draft.
  const attached = choice ? choice.page : !selected && !explicit ? page : undefined
  useLayoutEffect(() => {
    if (assistant && !selected && page && !choice && !explicit && fields.question) choose({ page })
  }, [assistant, page, choice, selected, explicit, fields.question])
  useLayoutEffect(() => {
    if (assistant?.draft) assistant.save({ ...assistant.draft, fields, materials, selected, fresh: !selected, choice, queued })
  }, [assistant, fields, materials, selected, choice, queued])

  function resolve(scope: Filters, question: string) {
    if (!assistant) return { scope }
    const paths = question.matchAll(/[\w.-]+(?:\/[\w.-]+)+/g)
    const otherSource = /[#!]\d+|分支|\.md\b|\.markdown\b/i.test(question) ||
      Array.from(paths).some(match => {
        const path = match[0].replace(/\.+$/, '')
        if (sources.some(source => source.path === path)) return true
        if (!/^(ci\/cd|i\/o|tcp\/ip|http\/https|ssl\/tls|a\/b|b\/s|c\/s|ac\/dc|ui\/ux)$/i.test(path)) return true
        const start = match.index ?? 0
        return /(?:改查|换成|我问的是|我指的是|切换到|仓库)\s*[:：]?\s*$/.test(question.slice(0, start)) ||
          /^\s*仓库/.test(question.slice(start + path.length))
      })
    if (!attached) {
      if (selected && previous.length && conflict(question, previous))
        return { error: '问题中的版本与上轮不同，请先加入对应页面或新开会话。' }
      if (selected && previous.length) {
        if (otherSource || scope.branch || scope.mr || scope.issue || scope.repositoryId)
          return { error: '上轮已限定文档版本，请新开会话再查其他范围。' }
        return { scope: { ...scope, repositoryId: 0, pages: previous } }
      }
      return { scope }
    }
    if (scope.branch || scope.mr || scope.issue || scope.repositoryId !== null)
      return { error: '已指定查证范围。请移除页面或清空冲突条件后再发送。' }
    if (attached.kind === 'report') {
      if (previous.length || otherSource || conflict(question, []))
        return { error: '报告已限定关联仓库、MR 和票据。请移除页面、删除冲突条件或新开会话。' }
      const repo = sources.find(source => source.path === attached.repository)
      if (!repo) return { error: '报告对应仓库不可读，请移除页面并重新选择。' }
      return { scope: { ...scope, repositoryId: repo.id, mr: attached.mr, issue: attached.issue } }
    }
    const { document, version } = attached
    const pages = [...previous.filter(p => p.document !== document || p.version !== version), { document, version }]
    if (pages.length > 2) return { error: '请新开会话再选择需要对照的两个版本。' }
    if (conflict(question, pages) || otherSource)
      return { error: '请核对问题中的版本或仓库范围，选择对应页面后再发送。' }
    return { scope: { ...scope, repositoryId: 0, pages } }
  }

  const same = page?.kind === 'document' && previous.some(p => p.document === page.document && p.version === page.version)
  const alreadyAttached = page?.kind === 'document' && attached?.kind === 'document'
    ? page.document === attached.document && page.version === attached.version : page === attached
  const prompt = page && !same && !alreadyAttached && (selected || explicit || choice)
  const controls = assistant && <div className="space-y-2 text-sm">
    {attached && <div className="rounded-lg bg-tint p-2">
      <p>{choice?.compare ? '对比' : '本轮加入'} · {attached.label}</p>
      {attached.kind === 'report' && <p>仅查证关联的 MR !{attached.mr} 和票据 #{attached.issue}，不发送报告正文。</p>}
      <Button variant="link" size="sm" onClick={() => choose({})}>移除页面</Button>
    </div>}
    {prompt && <div className="flex flex-wrap gap-1">
      <p className="w-full text-muted">当前页面尚未加入，原范围保持不变。</p>
      <Button size="sm" variant="outline" onClick={() => choose({ page })}>加入当前页面</Button>
      <Button size="sm" variant="outline" onClick={() => choose({ page, compare: true })}>对比</Button>
      <Button size="sm" variant="outline" onClick={() => { reset(); choose({ page }) }}>新开会话</Button>
    </div>}
  </div>
  return { fields, attached, materials, setMaterials, controls, resolve, compare: choice?.compare,
    capture(form: HTMLFormElement) {
      if (assistant) setFields(Object.fromEntries(Array.from(new FormData(form), ([k, v]) => [k, String(v)])))
    },
    clear() { setMaterials(undefined); setFields({}); choose(undefined) },
  }
}
