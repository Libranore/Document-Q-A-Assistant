import { QuickAction, shortcuts, type Action } from './QuickAction'
import { RecentList, Remember } from './Recent'
import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate, useNavigationType } from 'react-router'
import { ArrowLeft, ArrowUpRight, Search } from 'lucide-react'
import { request, RequestError } from '@/transport/api'
import { Button } from '@/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { useAssistant, type Destination } from '@/features/history/Assistant'
import type { Selection } from '@/features/history/Materials'
import { TaskDetails } from '@/features/work/TaskSummary'
import { useWorkspace, type Space } from './session'

type Item = { key: string; group: string; title: string; space: string; project?: string; version: string; id: string }
type Results = { items: Item[]; next?: string; partial: boolean }
type Detail = { item: Item; text: string; url?: string }
type Position = { query: string; pages: string[]; focus?: string }
export type SearchReturn = { saved?: Position & { generation: string; location: string } }

const personal = { id: undefined, name: '个人空间' }
function selectable(item: Item) {
  return item.group === '文档与需求' || item.group === 'GitLab' && item.id.includes('!')
}

export function GlobalSearch({ identity, current, joined, search }: Space & { search: SearchReturn }) {
  const location = useLocation()
  const navigate = useNavigate()
  const action = useNavigationType()
  const { view, go } = useWorkspace()
  const assistant = useAssistant()
  const [picks, choose] = useState<Item[]>([])
  const [review, setReview] = useState<(Destination & { join: boolean })>()
  const [notice, notify] = useState('')
  const [checking, setChecking] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const space = (item: Item) => item.project ? joined.find(p => p.id === item.project) : personal
  const target = picks.length ? space(picks[0]) : undefined
  const { generation } = identity
  const saved = search.saved
  const restored = action === 'POP' && saved?.generation === generation && saved.location === location.key ? saved : null
  const [shown, show] = useState(!!restored)
  const [position, setPosition] = useState<Position>(restored ?? { query: '', pages: [] })
  const { query, pages } = position
  const [results, setResults] = useState<Results>()
  const [selected, select] = useState<string>()
  const [detail, setDetail] = useState<Detail>()
  const [error, fail] = useState('')
  const [retry, restart] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const focus = useRef(restored?.focus)
  const opener = useRef<HTMLButtonElement>(null)
  const after = pages.at(-1)
  const [quick, setQuick] = useState<Action>()
  const [saving, lock] = useState(false)
  const previous = useRef<HTMLElement | null>(null)
  const handoff = useRef(false)

  function close() {
    show(false)
    setQuick(undefined)
    lock(false)
    reset()
    delete search.saved
    change({ query: '', pages: [] })
  }

  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'k' ||
        e.altKey || e.shiftKey || e.isComposing || e.keyCode === 229) return
      if (e.target instanceof HTMLElement && (e.target.isContentEditable ||
        e.target.closest('input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])'))) return
      if (document.querySelector('[role="dialog"]') && !shown) return
      e.preventDefault()
      if (e.repeat) return
      if (shown) input.current?.focus()
      else {
        previous.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
        opener.current?.click()
      }
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [shown])

  function reset() {
    pending.current?.abort()
    choose([])
    setReview(undefined)
    setChecking(false)
    notify('')
  }
  useEffect(() => () => pending.current?.abort(), [])

  function toggle(item: Item) {
    notify('')
    if (picks.length && (picks[0].project ?? null) !== (item.project ?? null))
      return notify('不能混选不同空间的资料，请清空后另开会话。')
    const exists = picks.some(p => p.key === item.key)
    if (!exists && picks.filter(p => p.group === item.group).length >= 8)
      return notify('手册、文档和 MR 各可选择 8 项。')
    choose(exists ? picks.filter(p => p.key !== item.key) : [...picks, item])
  }

  function prepare(join: boolean, single?: Item) {
    const to = single ? space(single) : target
    if (!to) return
    const destination = assistant.prepare(to.id ? to : undefined, join)
    if (!destination) return notify('请先核对助手当前会话、排队问题和已有范围，或另开会话。')
    notify('')
    if (single) choose([single])
    setReview({ ...destination, join })
  }

  function verify(signal: AbortSignal, destination?: Destination) {
    const items = picks.map(({ key, project, id, version }) => ({ key, project, id, version }))
    const current = destination?.existing
    const keep = current && (current.pages.length || current.merges.length)
      ? { mode: 'strict', pages: current.pages.map(({ document, version }) => ({ document, version })), merges: current.merges }
      : undefined
    return request('/api/workbench/search/handoff', {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json', 'X-Session-Generation': generation },
      body: JSON.stringify({ project: target?.id, items, conversationId: destination?.conversationId, afterTurn: destination?.afterTurn, keep }),
    })
  }

  function unavailable() {
    reset()
    change({ query, pages: [] })
    notify('版本、权限或目标会话无法核实，请重新选择或另开会话。')
    restart(i => i + 1)
  }

  // Selections can outlive the visible results when the query or page changes.
  useEffect(() => {
    if (!shown || !target || checking) return
    const controller = new AbortController()
    let timer: number
    async function refresh() {
      try {
        await verify(controller.signal, review)
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, 3500)
      } catch {
        if (!controller.signal.aborted) unavailable()
      }
    }
    timer = window.setTimeout(refresh, 3500)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [shown, target, generation, checking, picks, review, query])
  useEffect(() => {
    if (!picks.length) return
    function hide() { if (document.hidden) reset() }
    document.addEventListener('visibilitychange', hide)
    return () => document.removeEventListener('visibilitychange', hide)
  }, [picks])

  async function confirm() {
    if (!target || !review || checking) return
    const controller = new AbortController()
    pending.current = controller
    setChecking(true)
    const { signal } = controller
    try {
      const response = await verify(signal, review)
      const selection: Selection = await response.json()
      if (signal.aborted) return
      if (!review.apply(selection)) throw new Error()
      show(false)
      reset()
      delete search.saved
      change({ query: '', pages: [] })
    } catch {
      if (signal.aborted) return
      unavailable()
    }
  }

  function change(next: Position) {
    setResults(undefined)
    fail('')
    select(undefined)
    setDetail(undefined)
    setPosition(next)
  }

  function visit(path: string, key?: string) {
    search.saved = { ...position, generation, location: location.key, focus: key }
    reset()
    show(false)
    void navigate(path)
  }

  useEffect(() => {
    if (!shown || quick || !query.trim() || review) return
    let active = true
    let timer: number
    let controller: AbortController
    function clear() {
      setResults(undefined)
      setDetail(undefined)
    }
    async function load() {
      controller = new AbortController()
      const { signal } = controller
      try {
        const response = await request('/api/workbench/search' + (selected ? '/open' : ''), {
          signal, method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session-Generation': generation },
          body: JSON.stringify(selected ? { key: selected } : { query, after }),
        })
        const value = await response.json()
        if (!active || signal.aborted) return
        fail('')
        if (selected) {
          const item: Item = value.item
          const path = item.project ? '/p/' + encodeURIComponent(item.project) : '/'
          if (item.group === '项目') return visit(path, selected)
          if (item.group === '本人会话') return visit(path + '?view=history&turn=' + encodeURIComponent(item.id), selected)
          setDetail(value)
        } else setResults(value)
        timer = window.setTimeout(load, 3500)
      } catch (e) {
        if (!active || signal.aborted) return
        clear()
        if (selected) select(undefined)
        fail(e instanceof RequestError && [403, 404, 409].includes(e.status)
          ? '来源或权限已变化，请重新搜索。' : '暂时无法核实来源，请重试。')
      }
    }
    function visibility() {
      controller?.abort()
      window.clearTimeout(timer)
      clear()
      if (!document.hidden) void load()
    }
    timer = window.setTimeout(load, selected ? 0 : 220)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      active = false
      controller?.abort()
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [shown, generation, query, after, selected, retry, review, quick])

  useEffect(() => {
    if (!results || !focus.current || selected) return
    const next = list.current?.querySelector<HTMLButtonElement>('[data-key="' + focus.current + '"]')
    next?.focus()
    focus.current = undefined
  }, [results, selected])

  const recent = view.recent.map(id => joined.find(p => p.id === id)).filter(p => !!p)
  const actions = shortcuts.filter(({ title }) => title.includes(query.trim()))
  const commands = [['个人资料', '/?view=library'], ['个人问答', '/?view=history'], ['工作概览', '/']]
    .filter(([name]) => name.includes(query.trim()))
  const item = detail?.item
  const label = 'mb-1 mt-3 text-xs font-semibold text-muted'
  const row = 'flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-tint focus-visible:bg-tint'
  return <Dialog open={shown} onOpenChange={value => {
    if (value) show(true)
    else if (!saving) close()
  }}>
    <DialogTrigger asChild>
      <Button ref={opener} className="ml-auto shrink-0" variant="ghost" aria-label="全局搜索" title="全局搜索 (Ctrl + K)">
        <Search size={17} /><span className="hidden sm:inline">搜索　Ctrl K</span>
      </Button>
    </DialogTrigger>
    <DialogContent onCloseAutoFocus={event => {
      const prior = previous.current
      previous.current = null
      if (handoff.current) {
        handoff.current = false
        event.preventDefault()
      } else if (prior?.isConnected && prior !== document.body) {
        event.preventDefault()
        prior.focus({ preventScroll: true })
      }
    }} onOpenAutoFocus={e => { e.preventDefault(); input.current?.focus() }}
      className="left-1/2 top-[9dvh] w-[min(620px,94vw)] -translate-x-1/2 rounded-xl p-4 sm:p-6">
      <DialogTitle className="mb-3 font-semibold">全局搜索</DialogTitle>
      {notice && <p className="mb-2 text-sm text-muted" role="alert">{notice}</p>}
      {quick ? <QuickAction action={quick} identity={identity} current={current} joined={joined}
        busy={saving} lock={lock} back={() => {
          setQuick(undefined)
          requestAnimationFrame(() => input.current?.focus())
        }} close={() => { handoff.current = quick === '快捷提问'; close() }} />
        : review && target ? <section aria-label="确认选材" className="space-y-3 text-sm [overflow-wrap:anywhere]">
        <h2 className="font-semibold">{review.join ? '加入当前会话' : '新建问答'} · {target.name}
          {review.conversationId && ' · ' + review.conversationId.slice(0, 8)}</h2>
        {review.existing && <p>保留原选材 · {[
          ...review.existing.pages.map(p => p.document.slice(0, 8) + ' V' + p.version),
          ...review.existing.merges.map(m => m.repositoryId + ' !' + m.mr + ' · ' + m.sha.slice(0, 8)),
        ].join('、')}</p>}
        <p>仅使用所选资料 · {target.id ? '依据不足时停止。切换为优先模式后才可在项目授权范围内补查。'
          : '只使用本人手册的当前可问版本，版本变化后请重新选择。'}</p>
        <ul className="space-y-2">{picks.map(p => <li className="rounded-lg bg-tint p-2" key={p.key}>
          {p.title}<span className="block text-xs text-muted">{p.version}</span>
        </li>)}</ul>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => {
            pending.current?.abort()
            setChecking(false)
            setReview(undefined)
          }}>返回选择</Button>
          <Button disabled={checking} onClick={() => void confirm()}>{checking ? '正在核实…' : '确认交给助手'}</Button>
        </div>
      </section> : <>
      <input ref={input} type="search" maxLength={200} value={query} aria-label="搜索项目、资料、任务、GitLab 或会话"
        placeholder="搜索项目、资料、任务、GitLab 或会话…" autoComplete="off" spellCheck={false}
        className="w-full rounded-lg border bg-background p-3 text-base"
        onChange={e => change({ query: e.target.value, pages: [] })} />
      {target && <div className="mt-3 flex flex-wrap items-center gap-2 border-b pb-2 text-sm">
        <span className="mr-auto break-words">{target.name} · 已选 {picks.length} 项</span>
        <Button variant="ghost" size="sm" onClick={reset}>清空</Button>
        <Button size="sm" variant="outline" disabled={!assistant.state.started || assistant.owner?.id !== target.id}
          onClick={() => prepare(true)}>加入当前会话</Button>
        <Button size="sm" onClick={() => prepare(false)}>新建问答</Button>
        {assistant.state.started && assistant.owner?.id !== target.id && <p className="w-full text-xs">
          当前会话属于{assistant.owner?.name ?? '个人空间'}，请在{target.name}另开会话或
          <Button variant="link" size="sm" onClick={() => {
            reset()
            show(false)
            go(assistant.owner?.id)
          }}>切回原空间</Button>
        </p>}
      </div>}
      {error && <p role="alert">{error}<Button variant="link" onClick={() => {
        change({ query, pages: [] }); restart(i => i + 1)
      }}>重试</Button></p>}
      {selected && <Button variant="ghost" className="mt-2" onClick={() => {
        focus.current = selected
        change(position)
      }}><ArrowLeft size={15} />返回搜索结果</Button>}
      {query.trim() && !error && !(selected ? detail : results) && <p role="status" className="mt-3">正在核对可见范围…</p>}
      {item && detail && <article className="mt-3 break-words">
        {item.group === '文档与需求' && <Remember generation={generation} kind="document" project={item.project}
          id={item.id} version={Number(item.version.slice(1))} />}
        <h2 className="font-semibold">{item.title}</h2>
        <p className={label}>{item.space} · {item.version}</p>
        {selectable(item) && !picks.length && <Button className="my-2" size="sm" onClick={() => prepare(false, item)}>询问 AI</Button>}
        {item.group === '任务' && item.project
          ? <TaskDetails generation={generation} projectName={item.space} revision={item.key}
              task={{ taskId: item.id, projectId: item.project }} setOpen={value => { if (!value) change(position) }} />
          : <p className="whitespace-pre-wrap">{detail.text}</p>}
        {detail.url && <a className="mt-3 inline-flex text-link" href={detail.url} target="_blank" rel="noreferrer">在 GitLab 打开<ArrowUpRight size={16} /></a>}
      </article>}
      {!selected && <div ref={list} className="text-sm">
        {!query.trim() && <>
          <h3 className={label}>最近访问</h3>
          <RecentList identity={identity} joined={joined} visit={visit} />
          {recent.map(p => <button key={p.id} className={row} onClick={() => visit('/p/' + p.id)}>{p.name}</button>)}
        </>}
        {results && <>
          <p className="mt-2 text-xs text-muted">按可读原文和标题查找，未覆盖语义与关联索引。{results.partial && '部分 GitLab 来源暂不可核实。'}</p>
          {results.items.map((result, i) => <div key={result.key}>
            {results.items[i-1]?.group !== result.group && <h3 className={label}>{result.group}</h3>}
            <div className="flex items-center gap-1">
            {selectable(result) &&
              <input type="checkbox" aria-label={'选择 ' + result.title + ' · ' + result.space + ' · ' + result.version}
                className="m-2 size-4 shrink-0 accent-link" checked={picks.some(p => p.key === result.key)}
                onChange={() => toggle(result)} />}
            <button className={row} data-key={result.key} onClick={() => {
              select(result.key)
              setResults(undefined)
            }}>
              <span className="min-w-0 grow break-words">{result.title}
                <span className="block text-xs text-muted">{result.space}</span>
              </span>
              <span className="max-w-32 truncate text-xs text-muted">{result.version}</span>
            </button>
            </div>
          </div>)}
          {!results.items.length && !commands.length && !actions.length && <p className="py-5">当前范围未命中，请调整关键词或检查来源权限。</p>}
          {(after || results.next) && <div className="flex justify-between">
            <Button variant="ghost" disabled={!after} onClick={() => change({ query, pages: pages.slice(0, -1) })}>上一页</Button>
            <Button variant="ghost" disabled={!results.next} onClick={() => change({ query, pages: [...pages, results.next!] })}>下一页</Button>
          </div>}
        </>}
        {(!!commands.length || !!actions.length) && <h3 className={label}>{query.trim() ? '命令' : '快捷操作'}</h3>}
        {actions.map(({ title, icon: Icon }) => <button className={row} key={title}
          onClick={() => { reset(); setQuick(title) }}>
          <Icon size={16} className="shrink-0 text-link" />{title}
        </button>)}
        {commands.map(([title, path]) => <button className={row} key={title} onClick={() => visit(path)}>{title}</button>)}
      </div>}
      </>}
    </DialogContent>
  </Dialog>
}
