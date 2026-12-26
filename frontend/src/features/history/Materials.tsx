import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/ui/button'
import type { PageRef } from './ContextPanel'

type Merge = { repositoryId: number; mr: number; sha: string }
type DocumentVersion = PageRef & { filename?: string }
type Source = Merge | DocumentVersion
export type Selection = { mode: 'priority' | 'strict'; pages: DocumentVersion[]; merges: Merge[] }
const key = (item: Source) => 'document' in item ? item.document + '/' + item.version
  : [item.repositoryId, item.mr, item.sha].join('/')
type Props = {
  value?: Selection; change: (value: Selection) => void; owner: string[]
  repositories: { id: number; path: string }[]
  read: (path: string, signal: AbortSignal) => Promise<Response>
}
type Option = { item: Source; label: string }

export function Materials({ value, change, owner, repositories, read }: Props) {
  const [browse, setBrowse] = useState(false)
  const [search, filter] = useState('')
  const { data, isError, isPending } = useQuery({
    queryKey: ['materials', ...owner, repositories.map(r => r.id)], enabled: browse, gcTime: 0, retry: false,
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
  const options = isError ? [] : data ?? []
  const mode = value?.mode ?? 'priority'
  const selected = [...value?.pages ?? [], ...value?.merges ?? []]
  function toggle(item: Source) {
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
    <details onToggle={event => setBrowse(event.currentTarget.open)}>
      <summary className="cursor-pointer text-link">选择参考资料</summary>
      <div className="mt-2 grid gap-2">
        {(['priority', 'strict'] as const).map(option => <label key={option}>
          <input type="radio" checked={mode === option} onChange={() => change({ pages: [], merges: [], ...value, mode: option })} />
          {option === 'strict' ? '仅使用所选资料' : '优先使用所选资料'}
        </label>)}
        <p className="text-muted">{mode === 'strict' ? '依据不足时停止，不补查其他来源。' : '可在当前授权的项目范围内补查，并标记补查来源。'}</p>
        <input aria-label="搜索资料或版本" placeholder="搜索文档、版本或 MR" value={search}
          onKeyDown={event => { if (event.key === 'Enter') event.preventDefault() }}
          onChange={event => filter(event.target.value)} />
        <div className="grid max-h-44 gap-2 overflow-auto">
          {isError ? <p role="alert">无法读取资料，请重新核对权限。</p> : isPending ? '正在核对版本…' :
            options.filter(o => o.label.toLowerCase().includes(search.trim().toLowerCase())).map(({ item, label }) =>
              <label key={key(item)}><input type="checkbox" checked={selected.some(s => key(s) === key(item))}
                onChange={() => toggle(item)} /> {label}</label>)}
          {!isPending && !isError && !options.length && <p>暂无可读资料</p>}
        </div>
      </div>
    </details>
  </div>
}
