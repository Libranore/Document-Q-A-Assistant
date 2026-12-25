import { ArrowUpRight, Boxes, CalendarDays, ChevronRight, Mail, Settings2 } from 'lucide-react'
import { AcceptInvitation, CreateProject, Management } from '@/features/settings/Membership'
import { legacy } from '@/transport/api'
import { Button } from '@/ui/button'
import { Responsibility } from '@/features/responsibility/Responsibility'
import { Todos } from '@/features/todos/Todos'
import { ProjectActivity } from '@/features/overview/ProjectActivity'
import { TaskSummary } from '@/features/work/TaskSummary'
import { Landscape } from '@/ui/Landscape'
import { Repositories } from '@/features/repositories/Repositories'
import { Badge } from '@/ui/Brand'
import { type Space, useWorkspace } from './session'

function Projects({ identity, joined, invitations }: Space) {
  const { go } = useWorkspace()
  return (
    <div className="columns">
      <section aria-labelledby="joined">
        <div className="section-head">
          <Boxes size={18} /><h2 id="joined">已加入项目</h2>
          <CreateProject identity={identity} />
        </div>
        {joined.map(project =>
          <Button key={project.id} variant="ghost" className="entry" aria-label={project.name}
            onClick={() => go(project.id)}>
            <Badge project={project} /> <span>{project.name}</span>
            <ChevronRight size={16} className="ml-auto text-muted" />
          </Button>
        )}
        {!joined.length && (
          <div className="empty">
            <p>创建项目或接受邀请，和团队一起核对交付。没有 GitLab 也可以先使用个人资料。</p>
            <Button asChild variant="link" className="mt-2 px-0">
              <a href={legacy('/')}>跳过引导，前往个人资料</a>
            </Button>
          </div>
        )}
      </section>
      <section aria-labelledby="invited">
        <div className="section-head">
          <Mail size={18} /><h2 id="invited">待接受邀请</h2>
        </div>
        {invitations.map(project =>
          <div className="entry" key={project.id}>
            <Badge project={project} /><span>{project.name}</span>
            <AcceptInvitation identity={identity} project={project} />
          </div>
        )}
        {!invitations.length && <p className="empty">暂无待接受邀请</p>}
      </section>
    </div>
  )
}

export function Overview(space: Space) {
  const { current, identity, joined, invitations } = space
  const { go } = useWorkspace()
  const date = new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' })
  return (
    <main>
      <div className="content">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
          <h1>{current ? '项目概览' : '工作概览'}</h1>
          {current && <div className="ml-auto"><Repositories project={current} identity={identity} /></div>}
          <span className="flex items-center gap-2 text-[13px] text-muted"><CalendarDays size={16} />{date}</span>
        </div>
        <div className="landscape grid min-h-40 content-center gap-3 px-6 py-5">
          <Landscape />
          <h2 className="max-w-2/3 text-xl">{current?.name ?? '你好，' + identity.account}</h2>
          {current
            ? <p>创建者　{current.creator}</p>
            : <p>已加入 <b>{joined.length}</b> 个项目<span className="mx-2">·</span><b>{invitations.length}</b> 份待接受邀请</p>}
        </div>
        {current && <Responsibility key={'responsibility:' + current.id} project={current.id} generation={identity.generation} />}
        <ProjectActivity key={'activity:' + (current?.id ?? 'me')} project={current?.id} generation={identity.generation} />
        {!current && <Todos {...space} />}
        <TaskSummary key={current?.id ?? 'me'} {...space} />
        {current ? (
          <div className="columns">
            <section>
              <div className="section-head">
                <Settings2 size={18} /><h2>项目工作区</h2>
                <Management identity={identity} project={current} />
              </div>
              <Button asChild variant="outline" className="mt-5">
                <a href={legacy('/projects.html?project=' + encodeURIComponent(current.id))}>
                  打开项目资料与交付任务 <ArrowUpRight size={16} />
                </a>
              </Button>
            </section>
            <section>
              <div className="section-head"><Boxes size={18} /><h2>我的项目</h2></div>
              <Button variant="link" className="mt-4" onClick={() => go()}>返回个人空间 <ChevronRight size={16} /></Button>
            </section>
          </div>
        ) : <Projects {...space} />}
      </div>
    </main>
  )
}
