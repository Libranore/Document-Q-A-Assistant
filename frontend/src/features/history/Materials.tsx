import { useLayoutEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/ui/button'
import type { PageObject, PageRef } from './ContextPanel'

type Merge = { repositoryId: number; mr: number; sha: string }
type DocumentVersion = PageRef & { filename?: string }
type Source = Merge | DocumentVersion
export type Selection = { mode: 'prefer' | 'strict'; pages: DocumentVersion[]; merges: Merge[] }
const key = (item: Source) => 'document' in item ? item.document + '/' + item.version
  : [item.repositoryId, item.mr, item.sha].join('/')
type Props = {
  conversationId?: string; page?: PageObject
  value?: Selection; change: (value: Selection) => void; owner: string[]
  repositories: { id: number; path: string }[]
  read: (path: string, signal: AbortSignal) => Promise<Response>
}
type Option = { item: Source; label: string; group?: string; reason?: string }
type Result = { items: Option[]; partial: boolean }
const groups = ['直接相关', '补充', '影响', '冲突']

function localMatch(option: Option, draft: string): Option {
  if (option.group !== '补充') return option
  const label = option.label.toLowerCase()
  const terms = draft.toLowerCase().match(/[!#]?[a-z0-9_-]{2,}|[\u4e00-\u9fff]{2,}/g) ?? []
  const title = label.split(' · ')[0].replace(/\.md$|\.markdown$/, '')
  return terms.some(word => label.includes(word) || title.length > 1 && word.includes(title))
    ? { ...option, group: '直接相关', reason: '名称匹配本地草稿 · ' + option.reason }
    : option
}

export function Materials({ value, change, owner, repositories, read, page, conversationId }: Props) {
  const [open, setOpen] = useState(false)
  const [manual, setManual] = useState(false)
  const [draft, setDraft] = useState('')
  const [asOf, setDate] = useState('')
  const mode = value?.mode ?? 'prefer'
  const selected = [...value?.pages ?? [], ...value?.merges ?? []]
  const references = selected.map(item => 'document' in item ? { document: item.document, version: item.version } : item)
  const browse = manual
  const emptyStrict = mode === 'strict' && !selected.length
  const [, generation, project] = owner
  const report = page?.kind === 'report' && repositories.find(r => r.path === page.repository)
  const body = {
    project, conversationId, asOf: asOf || undefined,
    scope: references.length ? { mode, references }
      : report && page?.kind === 'report' ? { repositoryId: report.id, mr: page.mr, issue: page.issue } : undefined,
    page: !references.length && page?.kind === 'document' ? { document: page.document, version: page.version } : undefined,
  }
  const access = repositories.map(r => r.id)
  const [expired, setExpired] = useState(false)
  const recommend = open && !browse && !emptyStrict && !expired
  const recommendations = useQuery({
    queryKey: ['recommendations', ...owner, access, body, recommend], enabled: recommend, retry: false, gcTime: 0,
    refetchInterval: 10000,
    queryFn: async ({ signal }): Promise<Result> => {
      if (page?.kind === 'report' && !report && !references.length) throw new Error()
      const result = await fetch('/api/workbench/recommendations', {
        method: 'POST', signal, cache: 'no-store', redirect: 'error', mode: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Session-Generation': generation },
        body: JSON.stringify(body),
      })
      if (!result.ok) throw new Error(String(result.status))
      return result.json()
    },
  })
  const [search, filter] = useState('')
  const { data, isError, isPending } = useQuery({
    queryKey: ['materials', ...owner, access, open && browse], enabled: open && browse, gcTime: 0, retry: false, refetchInterval: 10000,
    queryFn: async ({ signal }) => {
      const get = async <T,>(path: string): Promise<T> => (await read(path, signal)).json()
      const options: Option[] = []
      const documents = await get<{ id: string }[]>('/documents')
      for (const { id } of documents) {
        const versions = await get<{ number: number; filename: string }[]>('/documents/' + id + '/versions')
        for (const version of versions) options.push({
          item: { document: id, version: version.number, filename: version.filename }, label: version.filename + ' · V' + version.number,
        })
      }
      if (repositories.length) for (const item of await get<Merge[]>('/materials')) {
        const repo = repositories.find(r => r.id === item.repositoryId)
        if (repo) options.push({ item, label: repo.path + ' !' + item.mr + ' · ' + item.sha.slice(0, 8) })
      }
      return options
    },
  })
  const missing = browse && data && !isError && selected.some(item => !data.some(o => key(o.item) === key(item)))
  const invalid = open && selected.length > 0 && (missing || recommend && recommendations.error?.message === '404')
  useLayoutEffect(() => {
    if (!invalid) return
    setExpired(true)
    change({ mode, pages: [], merges: [] })
  }, [invalid, mode, change])
  const options = !open ? [] : browse ? (isError ? [] : data ?? [])
    : recommendations.isError ? [] : (recommendations.data?.items ?? []).map(option => localMatch(option, draft))
  const shown = options.filter(o => o.label.toLowerCase().includes(search.trim().toLowerCase()))
  function toggle(item: Source) {
    setExpired(false)
    const items = selected.some(s => key(s) === key(item))
      ? selected.filter(s => key(s) !== key(item)) : [...selected, item]
    change({ mode, pages: items.filter(i => 'document' in i), merges: items.filter(i => 'mr' in i) })
  }
  return <div className="space-y-2 rounded-lg border p-3 text-sm">
    {value && <p className="font-medium">已选 {selected.length} 项 · {mode === 'strict' ? '仅使用所选资料' : '优先使用所选资料'}</p>}
    {selected.map(item => {
      const label = options.find(o => key(o.item) === key(item))?.label ??
        ('document' in item ? (item.filename ?? '项目文档 ' + item.document.slice(0, 8)) + ' · V' + item.version : '仓库 ' + item.repositoryId + ' !' + item.mr + ' · ' + item.sha.slice(0, 8))
      return <Button key={key(item)} type="button" size="sm" variant="outline" className="max-w-full"
        onClick={() => toggle(item)} aria-label={'移除 ' + label}><span className="truncate">{label}</span> ×</Button>
    })}
    {expired && <p role="alert">所选资料已失效，请重新选择。</p>}
    <details onToggle={event => {
      const panel = event.currentTarget
      setOpen(panel.open)
      setManual(false)
      filter('')
      const form = panel.closest('form')
      const data = panel.open && form ? new FormData(form) : undefined
      setDraft(String(data?.get('question') ?? ''))
      setDate(String(data?.get('asOf') ?? ''))
    }}>
      <summary className="cursor-pointer text-link">选择参考资料</summary>
      <div className="mt-2 grid gap-2">
        {(['prefer', 'strict'] as const).map(option => <label key={option} className="flex items-center gap-2">
          <input className="m-0 size-4 shrink-0" type="radio" checked={mode === option} onChange={() => change({ pages: [], merges: [], ...value, mode: option })} />
          {option === 'strict' ? '仅使用所选资料' : '优先使用所选资料'}
        </label>)}
        <p className="text-muted">{mode === 'strict' ? '依据不足时停止，不补查其他来源。' : '可在当前授权的项目范围内补查，并标记补查来源。'}</p>
        <div className="flex gap-1" role="group" aria-label="查找方式">
          <Button size="sm" variant={!browse ? 'default' : 'outline'} type="button" aria-pressed={!browse}
            disabled={emptyStrict || expired} onClick={() => { setManual(false); filter('') }}>推荐</Button>
          <Button size="sm" variant={browse ? 'default' : 'outline'} type="button" aria-pressed={browse}
            onClick={() => { setManual(true); filter('') }}>浏览</Button>
        </div>
        <input aria-label="搜索资料或版本" placeholder="搜索文档、版本或 MR" value={search}
          onKeyDown={event => { if (event.key === 'Enter') event.preventDefault() }}
          onChange={event => { setManual(true); filter(event.target.value) }} />
        {!browse && recommendations.data?.partial && !recommendations.isError &&
          <p className="text-muted">部分检索暂不可用，可浏览其他可读资料。</p>}
        <div className="grid max-h-52 gap-2 overflow-auto">
          {!browse && (emptyStrict || expired) ? <p>请先通过搜索或浏览选择资料。</p>
            : (browse ? isError : recommendations.isError)
            ? <p role="alert">{browse ? '无法读取资料，请重新核对权限。' : '推荐暂不可用，请搜索或浏览资料。'}</p>
            : (browse ? isPending : recommendations.isPending) ? '正在核对版本…'
            : !shown.length ? <p>{browse ? '暂无匹配的可读资料' : '暂无推荐，可手动浏览资料。'}</p>
            : (browse ? [undefined] : groups).map(group => {
              const rows = shown.filter(o => o.group === group)
              return rows.length > 0 && <div className="grid gap-2" key={group ?? 'manual'}>
                {group && <p className="font-semibold">{group}</p>}
                {rows.map(({ item, label, reason }) => <div key={key(item)}>
                  <label className="flex items-baseline gap-2 [overflow-wrap:anywhere]">
                    <input className="m-0 size-4 shrink-0" type="checkbox" checked={selected.some(s => key(s) === key(item))}
                      onChange={() => toggle('document' in item ? { ...item, filename: label.split(' · V')[0] } : item)} />
                    {label}
                  </label>
                  {reason && <p className="ml-5 text-xs text-muted">{reason}</p>}
                </div>)}
              </div>
            })}
        </div>
      </div>
    </details>
  </div>
}
