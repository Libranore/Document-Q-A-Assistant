import { useState } from 'react'
import { LockKeyhole, X } from 'lucide-react'
import { Button } from '@/ui/button'
import type { Command, Merge, Scope, Source } from './api'

type Props = { task?: Scope; account: string; sources: Source[]; busy: boolean; submit: (command: Command) => void }
const positive = (value: string) => /^[1-9]\d{0,9}$/.test(value) && Number(value) <= 2147483647
const pair = 'grid grid-cols-[minmax(0,1fr)_minmax(6rem,30%)] items-end gap-3'

function Repository({ label, sources, id, change }: {
  label: string; sources: Source[]; id: number; change: (value: number) => void
}) {
  return (
    <label className="min-w-0">{label}
      <select className="mt-2 block w-full rounded-lg border border-input bg-background px-2 py-2"
        value={id} onChange={event => change(Number(event.target.value))}>
        {sources.map(source => <option key={source.id} value={source.id}>{source.path}</option>)}
      </select>
    </label>
  )
}

function mergeName(merge: Merge) {
  return merge.repository + ' !' + merge.mr
}

export function Editor({ task, account, sources, busy, submit }: Props) {
  const target = task?.target
  const [issueRepo, setIssueRepo] = useState(task?.issueRepositoryId ?? sources[0]?.id)
  const [issue, setIssue] = useState(target ? String(target.issue) : '')
  const [environment, setEnvironment] = useState(target?.environment ?? '')
  const [configuration, setConfiguration] = useState(target?.configuration ?? '')
  const [merges, setMerges] = useState(task?.mergeRequests ?? [])
  const [repo, setRepo] = useState(issueRepo)
  const [mr, setMr] = useState('')
  const [dirty, setDirty] = useState(false)
  const [lostSelection, setLostSelection] = useState(false)
  const source = sources.find(s => s.id === repo)
  const duplicate = merges.some(m => m.repositoryId === repo && m.mr === Number(mr))
  const canAdd = source && positive(mr) && !duplicate
  const draft = task?.status === 'DRAFT'
  const editable = !task || (draft && task.owner === account && target)
  const changed = dirty || !!task?.repair
  const canStart = task && !changed && !mr && environment.trim() && merges.length
  const pinned = task?.sha && merges.length === 1 && task.mergeRequests.length === 1 &&
    issueRepo === merges[0].repositoryId && task.mergeRequests[0].repositoryId === issueRepo &&
    task.mergeRequests[0].mr === merges[0].mr ? task.sha : undefined

  function add() {
    if (!canAdd || !source) return
    setMerges([...merges, { repositoryId: source.id, repository: source.path, mr: Number(mr) }])
    setMr('')
    setDirty(true)
  }

  // Reconcile unsaved selections before rendering the next permission snapshot.
  const issueReadable = sources.some(s => s.id === issueRepo)
  const readable = merges.filter(m => sources.some(s => s.id === m.repositoryId && s.path === m.repository))
  if (editable && ((!issueReadable && issueRepo != null) || (!source && repo != null) || readable.length !== merges.length)) {
    if (!issueReadable) {
      setIssueRepo(sources[0]?.id)
      setIssue('')
      setEnvironment('')
      setConfiguration('')
    }
    if (!source) {
      setRepo(issueReadable ? issueRepo : sources[0]?.id)
      setMr('')
    }
    setMerges(readable)
    setDirty(true)
    setLostSelection(true)
  }
  if (editable && issueRepo == null && sources.length) {
    setIssueRepo(sources[0].id)
    setRepo(sources[0].id)
  }
  if (editable && !issueReadable) return (
    <p role="alert">没有可用的需求仓库，请检查项目关联和个人 GitLab 授权。</p>
  )

  return (
    <fieldset disabled={busy} className="grid min-w-0 gap-4">
      <h3 className="flex flex-wrap items-center gap-2 font-semibold">
        {!task ? '新建草稿' : draft ? '草稿 v' + task.draftVersion : <><LockKeyhole size={15} />清单已锁定</>}
        {task && <span className="font-normal text-muted">负责人 · {task.owner}</span>}
      </h3>
      {lostSelection && <p role="alert">临时选择的仓库已变化，已移除不可读项，请核对后重新保存。</p>}
      {task?.repair && <p role="alert" className="text-destructive">原清单含不可读资料。仅保留以下可读项，请重新保存后再开始。</p>}
      {editable ? (
        <>
          <div className={pair}>
            <Repository label="需求仓库" sources={sources} id={issueRepo} change={id => { setIssueRepo(id); setDirty(true) }} />
            <label>需求编号<input inputMode="numeric" value={issue} maxLength={10}
              onChange={e => { setIssue(e.target.value); setDirty(true) }} /></label>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label>目标环境<input value={environment} maxLength={120}
              onChange={e => { setEnvironment(e.target.value); setDirty(true) }} /></label>
            <label>配置<input value={configuration} maxLength={120} placeholder="选填"
              onChange={e => { setConfiguration(e.target.value); setDirty(true) }} /></label>
          </div>
          <div className={pair}>
            <Repository label="MR 所属仓库" sources={sources} id={repo} change={setRepo} />
            <label>MR 编号<input inputMode="numeric" maxLength={10} value={mr}
              onChange={e => setMr(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) add() }} /></label>
          </div>
          <div className="flex items-center gap-3">
            <Button size="sm" variant="outline" disabled={!canAdd} onClick={add}>添加 MR</Button>
            {mr && <span className="text-muted">{duplicate ? '已在清单中' : canAdd ? '请先添加到清单' : '请输入有效编号'}</span>}
          </div>
        </>
      ) : target ? (
        <p>{target.repository} · 需求 #{target.issue}<br />目标环境 · {target.environment || '未选'}　配置 · {target.configuration || '未选'}</p>
      ) : <p>仅展示当前可读的 MR。</p>}
      <ul className="divide-y rounded-lg bg-sidebar px-3" aria-label="MR 清单">
        {merges.map(item => (
          <li key={item.repositoryId + '-' + item.mr} className="flex items-center justify-between gap-2 py-1.5">
            {mergeName(item)}
            {editable && <Button size="sm" variant="ghost" aria-label={'移除 ' + mergeName(item)}
              onClick={() => { setMerges(merges.filter(other => other !== item)); setDirty(true) }}><X size={15} /></Button>}
          </li>
        ))}
      </ul>
      {editable && pinned && <p>指定提交 · {pinned}</p>}
      {editable && <p className="text-muted">选择需求后可保存。开始前请核对环境、配置及 MR，清单锁定后须复制新草稿才能调整。</p>}
      <div className="flex flex-wrap gap-2">
        {editable && <>
          <Button disabled={!positive(issue) || !!mr || (!!task && !changed)}
            onClick={() => submit({ action: 'save', selection: {
              issueRepositoryId: issueRepo, issue: Number(issue), environment, configuration, sha: pinned,
              mergeRequests: merges.map(({ repositoryId, mr }) => ({ repositoryId, mr })),
            } })}>保存草稿</Button>
          <Button variant="outline" disabled={!canStart} onClick={() => submit({ action: 'start' })}>确认开始核对</Button>
        </>}
        {task && <Button variant="outline" disabled={dirty || !!mr} onClick={() => submit({ action: 'copy' })}>复制为新草稿</Button>}
      </div>
    </fieldset>
  )
}
