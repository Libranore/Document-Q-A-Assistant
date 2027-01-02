import { RecentList } from './Recent'
import { useFold } from './Fold'
import { FollowButton } from '@/app/Follows'
import { ArrowUpRight, Boxes, CalendarDays, ChevronRight, Mail, Settings2, Star } from 'lucide-react'
import { AcceptInvitation, CreateProject, Management } from '@/features/settings/Membership'
import { legacy } from '@/transport/api'
import { Drafts } from '@/features/draft/Drafts'
import { Button } from '@/ui/button'
import { Responsibility } from '@/features/responsibility/Responsibility'
import { Link } from 'react-router'
import { Todos } from '@/features/todos/Todos'
import { ProjectActivity } from '@/features/overview/ProjectActivity'
import { TaskSummary } from '@/features/work/TaskSummary'
import { Landscape } from '@/ui/Landscape'
import { Repositories } from '@/features/repositories/Repositories'
import { Badge } from '@/ui/Brand'
import { Decisions } from '@/features/decisions/Decisions'
import { type Space, useWorkspace } from './session'

function Projects({ identity, joined, invitations }: Space) {
  const { go, settings, save } = useWorkspace()
  const projects = useFold('projects')
  const invited = useFold('invitations')
  const favorites = new Set(settings.data?.favorites)
  const sorted = [...joined].sort((a, b) => Number(favorites.has(b.id)) - Number(favorites.has(a.id)))
  return (
    <div className="mt-6 grid min-w-0 content-start gap-5">
      <section aria-labelledby="joined">
        <div className="section-head">
          <Boxes size={18} /><h2 id="joined">已加入项目</h2>{projects.toggle}
          <CreateProject identity={identity} />
        </div>
        {!projects.folded && sorted.map(project => {
          const favorite = favorites.has(project.id)
          const label = (favorite ? '取消收藏项目 ' : '收藏项目 ') + project.name
          return <div key={project.id} className="flex items-center gap-1">
            <Button variant="ghost" className="entry min-w-0 flex-1" aria-label={project.name}
              onClick={() => go(project.id)}>
              <Badge project={project} /> <span>{project.name}</span>
              <ChevronRight size={16} className="ml-auto text-muted" />
            </Button>
            <Button variant="ghost" size="icon" aria-label={label} title={label} aria-pressed={favorite}
              onClick={() => save.mutate({ kind: 'favorite', value: project.id, enabled: !favorite })}>
              <Star size={17} className={favorite ? 'fill-current text-amber-600 dark:text-amber-400' : 'text-muted'} />
            </Button>
          </div>
        })}
        {!projects.folded && !joined.length && (
          <div className="empty">
            <p>创建项目或接受邀请，和团队一起核对交付。没有 GitLab 也可以先使用个人资料。</p>
            <Button asChild variant="link" className="mt-2 px-0">
              <a href={legacy('/?library')}>跳过引导，前往个人资料</a>
            </Button>
          </div>
        )}
      </section>
      <section aria-labelledby="invited">
        <div className="section-head">
          <Mail size={18} /><h2 id="invited">待接受邀请</h2>{invited.toggle}
        </div>
        {!invited.folded && invitations.map(project =>
          <div className="entry" key={project.id}>
            <Badge project={project} /><span>{project.name}</span>
            <AcceptInvitation identity={identity} project={project} />
          </div>
        )}
        {!invited.folded && !invitations.length && <p className="empty">暂无待接受邀请</p>}
      </section>
    </div>
  )
}

function ContinueWork({ identity, joined }: Space) {
  const { go, view } = useWorkspace()
  const resume = useFold('continue')
  const available = new Map(joined.map(project => [project.id, project.name]))
  return <section className="mt-6" aria-label="继续工作">
    <div className="section-head"><h2>继续工作</h2>{resume.toggle}</div>
    {!resume.folded && <RecentList identity={identity} joined={joined} />}
    {!resume.folded && <div className="mt-3 flex flex-wrap gap-2">
      <Button variant="outline" onClick={() => document.getElementById('deliveries')?.focus()}>继续核对交付</Button>
      <Button variant="outline" asChild><Link to="?view=library">打开我的资料库</Link></Button>
      <Button variant="outline" asChild><Link to="?view=history">继续历史会话</Link></Button>
      {view.recent.filter(id => available.has(id)).slice(0, 3).map(id =>
        <Button variant="ghost" key={id} onClick={() => go(id)}>返回 {available.get(id)}</Button>)}
    </div>}
  </section>
}

export function Overview(space: Space) {
  const { current, identity, joined, invitations } = space
  const { go, save } = useWorkspace()
  const date = new Date().toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai', month: 'long', day: 'numeric', weekday: 'long' })
  return (
    <main>
      <div className="content">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
          <h1>{current ? '项目概览' : '工作概览'}</h1>
          {current && <FollowButton generation={identity.generation} project={current.id} kind="project" id={current.id} />}
          {current && <div className="ml-auto"><Repositories project={current} identity={identity} /></div>}
          <span className="flex items-center gap-2 text-[13px] text-muted"><CalendarDays size={16} />{date}</span>
        </div>
        {save.isError && <p role="alert">未能保存偏好，请重试。</p>}
        <div className="landscape grid min-h-40 content-center gap-3 px-6 py-5">
          <Landscape />
          <h2 className="max-w-2/3 text-xl">{current?.name ?? '你好，' + identity.account}</h2>
          {current
            ? <p>创建者　{current.creator}</p>
            : <p>已加入 <b>{joined.length}</b> 个项目<span className="mx-2">·</span><b>{invitations.length}</b> 份待接受邀请</p>}
        </div>
        {current && <Responsibility key={'responsibility:' + current.id} project={current.id} generation={identity.generation} />}
        <ProjectActivity key={'activity:' + (current?.id ?? 'me')} project={current?.id} generation={identity.generation}
          membership={current ? undefined : joined.map(p => p.id).sort().join(',')} />
        {current ? <TaskSummary key={current.id} {...space} /> : <>
          <div className="columns">
            <div className="min-w-0"><Todos {...space} /></div>
            <Projects {...space} />
          </div>
          <TaskSummary key="me" {...space} />
          <ContinueWork {...space} />
        </>}
        {current && (
          <div className="columns">
            <section>
              <div className="section-head">
                <Settings2 size={18} /><h2>项目工作区</h2>
                <Management identity={identity} project={current} />
              </div>
              <div className="mt-5"><Decisions identity={identity} project={current} /></div>
              <Button asChild variant="outline" className="mt-5">
                <a href={legacy('/projects.html?project=' + encodeURIComponent(current.id))}>
                  打开项目资料与交付任务 <ArrowUpRight size={16} />
                </a>
              </Button>
              <div><Drafts identity={identity} project={current} /></div>
            </section>
            <section>
              <div className="section-head"><Boxes size={18} /><h2>我的项目</h2></div>
              <Button variant="link" className="mt-4" onClick={() => go()}>返回个人空间 <ChevronRight size={16} /></Button>
            </section>
          </div>
        )}
      </div>
    </main>
  )
}
