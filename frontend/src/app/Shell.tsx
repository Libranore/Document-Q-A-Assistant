import { useEffect, useState, useMemo, useRef, useLayoutEffect, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useLocation, useMatch } from 'react-router'
import { Boxes, LogOut, PanelLeft, Moon, Sun, Monitor, Check, ChevronRight, ChevronsUpDown, Files, LayoutDashboard, Settings } from 'lucide-react'
import { type Identity, legacy, projects, identity as checkIdentity, RequestError } from '@/transport/api'
import { Button } from '@/ui/button'
import { Badge, Mark } from '@/ui/Brand'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/ui/dialog'
import { type Space, useWorkspace } from './session'
import { Overview } from './Overview'
import { Link } from 'react-router'
import { Library, useLibraryView } from '@/features/library/Library'

function Switcher({ current, joined }: Space) {
  const { go } = useWorkspace()
  const [open, setOpen] = useState(false)
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" aria-label="切换工作空间" className="mb-5 mt-2 gap-2.5 py-2.5 shadow-sm">
          <Badge project={current} />
          <span className="grow truncate text-left">{current?.name ?? '个人空间'}</span>
          <ChevronsUpDown size={15} />
        </Button>
      </DialogTrigger>
      <DialogContent className="left-1/2 top-1/2 w-[min(420px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-xl p-5">
        <DialogTitle className="mb-4">切换工作空间</DialogTitle>
        {[undefined, ...joined].map(project => (
          <Button key={project?.id ?? 'me'} variant="ghost" className="nav-item h-auto"
            aria-current={current?.id === project?.id ? 'page' : undefined}
            onClick={() => { setOpen(false); go(project?.id) }}>
            <Badge project={project} />{project?.name ?? '个人空间'}
            {current?.id === project?.id && <Check className="ml-auto" size={16} />}
          </Button>
        ))}
      </DialogContent>
    </Dialog>
  )
}

function Navigation(space: Space & { toggle?: ReactNode }) {
  const { current, joined, identity } = space
  const { view, go, dispatch } = useWorkspace()
  const library = useLibraryView()
  const recent = view.recent.map(id => joined.find(p => p.id === id)).filter(p => !!p)
  return (
    <>
      <div className="flex h-[66px] shrink-0 items-center gap-2 px-2 text-xl font-bold tracking-wider">
        <Mark />研据{space.toggle}
      </div>
      <Switcher {...space} />
      <nav className="grow">
        <Button variant="ghost" className="nav-item" aria-current={library ? undefined : 'page'} onClick={() => go(current?.id)}>
          <LayoutDashboard size={18} />{current ? '项目概览' : '工作概览'}
        </Button>
        <Button asChild variant="ghost" className="nav-item">
          <Link to="?view=library" aria-current={library ? 'page' : undefined}
            onClick={() => dispatch({ type: 'mobile', open: false })}>
            <Files size={18} />{current ? '项目资料' : '个人资料'}
          </Link>
        </Button>
        <Button asChild variant="ghost" className="nav-item">
          <a href={legacy('/projects.html')}><Boxes size={18} />我的项目</a>
        </Button>
        {!!recent.length && <p className="mb-2 mt-5 border-t px-3 pt-4 text-xs text-muted">最近项目</p>}
        {recent.map(p => (
          <Button variant="ghost" key={p.id} className="nav-item" onClick={() => go(p.id)}>
            <Badge project={p} /><span className="truncate">{p.name}</span>
          </Button>
        ))}
      </nav>
      <Button asChild variant="ghost" className="nav-item">
        <a href={legacy('/projects.html?account')}><Settings size={18} />账号设置</a>
      </Button>
      <div className="mt-3 flex items-center gap-3 border-t px-2 py-4">
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-tint text-link">{identity.account[0]}</span>
        <b className="truncate">{identity.account}</b>
      </div>
    </>
  )
}

function Workspace(space: Space & { onExit: () => void; projectsUnavailable: boolean }) {
  const { dispatch, view, narrow, theme, cycleTheme } = useWorkspace()
  const library = useLibraryView()
  const ThemeIcon = theme === '浅色' ? Sun : theme === '深色' ? Moon : Monitor
  const button = useRef<HTMLButtonElement>(null)
  const restore = useRef(false)
  useLayoutEffect(() => {
    if (restore.current) button.current?.focus()
    restore.current = false
  }, [view.collapsed])
  const label = view.collapsed ? '打开导航' : '收起导航'
  const toggle = (
    <Button ref={button} variant="ghost" size="icon" title={label} aria-label={label}
      className={view.collapsed ? '' : 'ml-auto'}
      onClick={() => { restore.current = true; dispatch({ type: 'desktop' }) }}>
      <PanelLeft size={18} />
    </Button>
  )
  const { current, joined } = space
  useEffect(() => {
    dispatch({ type: 'visit', id: current?.id ?? '', allowed: joined.map(p => p.id) })
  }, [dispatch, current, joined])
  return (
    <div className="flex h-dvh">
      {!narrow && !view.collapsed && <aside className="side"><Navigation {...space} toggle={toggle} /></aside>}
      <div className="flex min-w-0 grow flex-col">
        <header className="flex h-[61px] shrink-0 items-center gap-2.5 border-b px-3 text-[13px] sm:px-7">
          {narrow ? (
            <Dialog open={view.mobile} onOpenChange={open => dispatch({ type: 'mobile', open })}>
              <DialogTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="打开导航"><PanelLeft size={18} /></Button>
              </DialogTrigger>
              <DialogContent className="side inset-y-0 left-0 max-h-dvh w-[270px]">
                <DialogTitle className="sr-only">工作台导航</DialogTitle>
                <Navigation {...space} />
              </DialogContent>
            </Dialog>
          ) : view.collapsed && toggle}
          <span className="truncate text-muted">{current?.name ?? '个人空间'}</span>
          <ChevronRight size={14} className="text-muted" />
          <span className="shrink-0">{library ? (current ? '项目资料' : '个人资料') : (current ? '项目概览' : '工作概览')}</span>
          <Button className="ml-auto" variant="ghost" size="icon" title={'切换主题 · ' + theme}
            aria-label="切换主题" aria-description={theme} onClick={cycleTheme}>
            <ThemeIcon size={18} />
          </Button>
          <Button variant="ghost" size="icon" title="退出登录" aria-label="退出登录" onClick={space.onExit}>
            <LogOut size={18} />
          </Button>
        </header>
        {library ? <Library key={JSON.stringify([current?.id, joined.map(p => [p.id, p.membershipRevision]).sort()])} {...space} /> : <Overview {...space} />}
      </div>
    </div>
  )
}

export function Shell({ identity, onExit, onChange }: {
  identity: Identity; onExit: () => void; onChange: () => void
}) {
  const { go } = useWorkspace()
  const location = useLocation()
  const id = useMatch('/p/:id')?.params.id
  const firstVisit = useRef(true)
  const library = useLibraryView()
  const result = useQuery({
    // Personal sharing dialogs also depend on project membership.
    ...(library ? { refetchInterval: 2000, refetchIntervalInBackground: true } : {}),
    queryKey: [identity.generation, id ?? 'me', 'projects', location.key],
    queryFn: async ({ signal }) => {
      const check = library ? AbortSignal.any([signal, AbortSignal.timeout(4000)]) : signal
      if (!firstVisit.current) {
        const latest = await checkIdentity(check)
        if (latest?.generation !== identity.generation || latest.account !== identity.account)
          throw new RequestError(409)
      }
      firstVisit.current = false
      try {
        return await projects(identity.generation, check)
      } catch (error) {
        // A project outage must not grant access to cached projects or block personal manuals.
        if (!library || id || signal.aborted ||
            (error instanceof RequestError && [401, 409].includes(error.status))) throw error
        const current = await checkIdentity(AbortSignal.any([signal, AbortSignal.timeout(4000)]))
        if (current?.generation !== identity.generation || current.account !== identity.account)
          throw new RequestError(409)
        return null
      }
    },
  })
  const joined = useMemo(() => result.data?.filter(p => p.accepted) ?? [], [result.data])
  const stale = result.error instanceof RequestError && [401, 409].includes(result.error.status)
  useEffect(() => { if (stale) onChange() }, [stale, onChange])
  if (result.isPending || stale) return <p role="status">正在读取项目…</p>
  if (result.isError) return <div role="alert">无法读取项目。<Button onClick={() => result.refetch()}>重试</Button></div>
  const current = joined.find(p => p.id === id)
  if (id && !current) return (
    <div role="alert">无法访问该项目。<Button onClick={() => go()}>返回个人空间</Button></div>
  )
  return <Workspace onExit={onExit} identity={identity} joined={joined} current={current} projectsUnavailable={result.data === null}
    invitations={result.data?.filter(p => !p.accepted) ?? []} />
}
