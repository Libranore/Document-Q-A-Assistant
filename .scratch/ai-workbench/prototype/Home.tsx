import {
  d,
  ui,
  Space,
  Todo,
  Source,
  can,
  names,
  label,
  chat,
  go,
  home,
  pop,
  open,
  ask,
  draw,
  source,
  sources,
  tasks,
  allProjects,
  toggle,
  full,
  git,
  live,
  reason,
  ok,
  refresh,
  now,
} from './state'
import { Badge, Btn, Empty, Follow, Head, Icon, Line, Select, Stars, Tabs } from './ui'
import { Landscape } from './Landscape'
import { ReactNode } from 'react'

export const filters = ['全部', '今天', '逾期', '待确认', '已完成']
export const due = (t: Todo) => t.due.startsWith('今天')
export function handleTodo(t: Todo) {
  if (t.id === 'task') return open('task')
  pop('待办详情', t.id, t.s)
}
export function finish(t: Todo) {
  if (t.src !== '手动') return handleTodo(t)
  d.todos = [{ ...t, done: !t.done }, ...d.todos.filter((x) => x.id !== t.id)]
  pop()
  draw(t.done ? '已重新打开' : '待办已完成')
}
function TodoRow({ t }: { t: Todo }) {
  return (
    <div className={'todo row ' + (t.done ? 'done' : '')}>
      <Btn
        i={t.done ? 'CheckCircle2' : 'Circle'}
        k="check"
        t={t.src === '手动' ? '切换完成状态' : '前往来源处理'}
        on={() => finish(t)}
      />
      <button className="grow left" onClick={() => handleTodo(t)}>
        <div className="todoTitle">
          {t.title}
          {d.pinned.includes(t.id) && <Icon i="Pin" n={13} />}
        </div>
        <small className="row">
          <Badge s={t.s} />
          {label(t.s)}
          <b>·</b>
          {t.src}
        </small>
      </button>
      <span className={'priority p' + t.p}>
        <i />P{t.p}
      </span>
      <button
        className={'date ' + (t.due === '昨天' && !t.done ? 'red' : '')}
        onClick={() => handleTodo(t)}
      >
        {t.due === '昨天' && !t.done ? '逾期 1 天' : t.due || '无截止日'}
      </button>
      <Btn i="Ellipsis" t={'操作 ' + t.title} on={() => pop('待办详情', t.id, t.s)} />
    </div>
  )
}
export function Todos({ compact = false }: { compact?: boolean }) {
  const ts = tasks(),
    list = ts.filter(
      (t) =>
        (d.filter === '已完成'
          ? t.done
          : !t.done &&
            (d.filter === '全部' ||
              (d.filter === '今天' && due(t)) ||
              (d.filter === '逾期' && t.due === '昨天') ||
              (d.filter === '待确认' && t.src === '内部交付'))) &&
        (compact ||
          ((ui.project === '全部项目' || label(t.s) === ui.project) &&
            (ui.source === '全部来源' || ui.source === t.src) &&
            (ui.level === '全部优先级' || ui.level === 'P' + t.p))),
    )
  return (
    <div>
      {!compact && (
        <Head title="我的待办" sub="手动待办可直接完成，其他事项随来源更新">
          <Btn i="Plus" k="primary" on={() => pop('新建待办')}>
            新建待办
          </Btn>
        </Head>
      )}
      <div className="row wrap toolbar">
        <Tabs items={filters} v={d.filter} on={(v) => (d.filter = v)} />
        <div className="grow" />
        {compact ? (
          <Btn i="ListFilter" t="筛选全部待办" on={() => go('我的待办', 'me', '', d.filter)} />
        ) : (
          <>
            <Select
              title="项目"
              items={['全部项目', '个人空间', ...allProjects().map(label)]}
              v={ui.project}
              on={(v) => (ui.project = v)}
            />
            <Select
              title="来源"
              items={['全部来源', '内部交付', 'GitLab MR', 'GitLab Issue', '手动']}
              v={ui.source}
              on={(v) => (ui.source = v)}
            />
            <Select
              title="优先级"
              items={['全部优先级', 'P0', 'P1', 'P2', 'P3']}
              v={ui.level}
              on={(v) => (ui.level = v)}
            />
          </>
        )}
      </div>
      {list.slice(0, compact ? 5 : undefined).map((t) => (
        <TodoRow key={t.id} t={t} />
      ))}
      {!list.length && (
        <Empty text="这里没有待办">
          <Btn k="link" on={() => pop('新建待办')}>
            添加个人待办
          </Btn>
        </Empty>
      )}
    </div>
  )
}
export function messages() {
  return [
    ...(can('a') && live()
      ? [
          {
            id: 'task',
            title:
              full() && !ok()
                ? '支付重试机制存在交付风险'
                : ok() && full()
                  ? '支付重试等待负责人确认'
                  : '支付重试交付报告有更新',
            info: full() ? reason() : '请查看共享状态',
            time: '09:32',
            color: 'red',
            icon: 'TriangleAlert' as const,
          },
        ]
      : []),
    ...(source('mr2') && !d.gitDone
      ? [
          {
            id: 'mr2',
            title: '你有一条新的 MR 审阅请求',
            info: '!86',
            time: '09:16',
            color: 'orange',
            icon: 'GitPullRequest' as const,
          },
        ]
      : []),
    ...(source('guide')
      ? [
          {
            id: 'guide',
            title: '支付重试接入手册已更新',
            info: 'V3',
            time: '08:50',
            color: 'blue',
            icon: 'FileText' as const,
          },
        ]
      : []),
    ...d.follows
      .filter((id) => source(id) && !['task', 'guide', 'mr2'].includes(id))
      .map((id) => ({
        id,
        title: '正在关注 ' + source(id)!.title,
        info: source(id)!.ver,
        time: now(),
        color: 'blue',
        icon: 'Bell' as const,
      })),
  ]
}
export function Notices({ center = false }: { center?: boolean }) {
  const ms = messages().filter(
    (m) =>
      (center || d.space === 'me' || source(m.id)?.s === d.space) &&
      !d.snooze.includes(m.id) &&
      (!center || ui.view !== '未读' || !d.readMsgs.includes(m.id)),
  )
  return (
    <>
      {center && (
        <div className="row wrap">
          <Tabs items={['全部', '未读']} v={ui.view} on={(v) => (ui.view = v)} />
          <Btn
            k="link"
            on={() => {
              d.readMsgs = messages().map((m) => m.id)
              draw('通知已读，业务状态未改变')
            }}
          >
            全部已读
          </Btn>
        </div>
      )}
      {ms.map((m) => (
        <div key={m.id} className="notice row">
          <button
            className="grow left row"
            onClick={() => {
              if (center && !d.readMsgs.includes(m.id)) d.readMsgs.push(m.id)
              open(m.id)
            }}
          >
            <span className={'tile ' + m.color}>
              <Icon i={m.icon} n={18} />
            </span>
            <div className="grow">
              {m.title}
              <small>
                {label(source(m.id)!.s)}　·　{m.info}　·　{m.time}
              </small>
            </div>
            {center && !d.readMsgs.includes(m.id) ? (
              <i className="dot" />
            ) : (
              <Icon i="ChevronRight" n={15} />
            )}
          </button>
          {center && (
            <Btn
              i="Clock3"
              t="稍后提醒"
              on={() => {
                toggle(d.snooze, m.id)
                draw('已暂缓提醒，待办仍保留')
              }}
            />
          )}
        </div>
      ))}
      {!ms.length && <Empty text="暂无提醒" />}
      {center && !!d.snooze.length && (
        <Btn
          k="link"
          on={() => {
            d.snooze = []
            draw()
          }}
        >
          恢复稍后提醒
        </Btn>
      )}
    </>
  )
}
export function Projects({ compact = false }: { compact?: boolean }) {
  return (
    <>
      {!compact && (
        <Head title="我的项目" sub="只显示你已加入的项目">
          <Btn i="Plus" k="primary" on={() => pop('创建或加入项目')}>
            创建或加入
          </Btn>
        </Head>
      )}
      {allProjects()
        .sort((a, b) => Number(d.stars.includes(b)) - Number(d.stars.includes(a)))
        .map((s) => (
          <div className="project row" key={s}>
            <button className="row grow left" onClick={() => home(s)}>
              <Badge s={s} />
              <div className="grow">
                {label(s)}
                {!compact && (
                  <small>
                    {s === 'a' && d.owner === d.user ? '交付负责人' : '项目成员'} · {coverage()}
                  </small>
                )}
              </div>
              <small>{tasks().filter((t) => t.s === s && !t.done).length} 项待办</small>
            </button>
            <Btn
              i="Star"
              k={d.stars.includes(s) ? 'gold' : ''}
              t="收藏项目"
              on={() => toggle(d.stars, s)}
            />
          </div>
        ))}
      {!allProjects().length && (
        <Empty text="还没有加入项目">
          <Btn k="link" on={() => pop('创建或加入项目')}>
            创建或加入项目
          </Btn>
        </Empty>
      )}
    </>
  )
}
export const coverage = () =>
  !git()
    ? d.auth + ' · 仅本地资料'
    : d.network !== '正常'
      ? d.network + ' · 最近成功 ' + d.sync
      : !full()
        ? '部分可见 · ' + d.sync
        : '已同步 ' + d.sync
function Brief() {
  const personal = d.space === 'me',
    a = can('a') && (personal || d.space === 'a'),
    ts = tasks().filter((t) => !t.done),
    today = ts.filter(due).length
  const ids = sources()
    .filter((x) => x.s === d.space && ['task', 'req', 'mr', 'test', 'order', 'btask'].includes(x.id))
    .map((x) => x.id)
  const recent = d.period === '今天' ? '上次查看后' : '近七天'
  return (
    <div className="brief">
      <Landscape />
      <div className="briefText">
        <div className="row">
          <Stars n={20} />
          <h2>{personal ? '今日简报' : '项目简报'}</h2>
          <span className="stamp">
            {d.offline ? '仅事实' : d.brief ? 'AI 解读于 ' + d.brief : '正在更新解读'}
          </span>
          <Btn i="RefreshCw" k={d.briefDue ? 'spin' : ''} t="刷新简报" on={refresh} />
        </div>
        {personal ? (
          <p>
            你有 <button onClick={() => go('我的待办')}>{ts.length} 项待办</button>，其中{' '}
            <button onClick={() => go('我的待办', 'me', '', '今天')}>{today} 项今天到期</button>
            {ts.some((t) => t.due === '昨天') && (
              <>
                ，
                <button className="red" onClick={() => go('我的待办', 'me', '', '逾期')}>
                  1 项已逾期
                </button>
              </>
            )}
            。
          </p>
        ) : (
          <p>
            {label(d.space)}当前有{' '}
            {
              sources().filter(
                (x) => x.s === d.space && x.kind === '交付' && (x.id !== 'task' || live()),
              ).length
            }{' '}
            项进行中的交付。{coverage()}。
          </p>
        )}
        <p>
          {a ? (
            <>
              {recent}，<button onClick={() => open('task')}>支付重试机制优化</button>
              {live()
                ? full()
                  ? ok()
                    ? '已具备确认条件'
                    : !d.approved
                      ? '的批准已撤回'
                      : d.failed
                        ? '联调失败'
                        : '有新提交，缺少匹配的测试记录'
                  : '的报告已更新'
                : '已归档'}
              。{d.brief && !d.offline && live() && '建议优先核对。'}
            </>
          ) : d.space === 'b' ? (
            '订单取消流程正在等待产品确认。'
          ) : ts.length ? (
            '从今天到期的工作开始。'
          ) : (
            '暂无新变化，可先上传资料或创建待办。'
          )}
        </p>
        {d.period === '近七天' && (
          <p>
            本周还更新了{' '}
            {sources().filter((x) => x.kind === '文档' && (personal || x.s === d.space)).length}{' '}
            份可见资料。未结事项跨天保留。
          </p>
        )}
        <div className="row bottom">
          <Btn
            k="ask"
            on={() =>
              ask(d.space, ids, '请解释' + d.period + label(d.space) + '简报中的未结事项与下一步', true)
            }
          >
            <Stars n={15} />
            追问 AI <Icon i="ArrowUpRight" n={14} />
          </Btn>
          <small>
            {personal ? '仅本人可见范围 · ' + coverage() : '范围 · ' + label(d.space) + ' · ' + d.period}
          </small>
        </div>
      </div>
    </div>
  )
}
function Block({
  title,
  count,
  action,
  children,
}: {
  title: string
  count?: number
  action?: ReactNode
  children: ReactNode
}) {
  const hidden = d.hidden.includes(title)
  return (
    <section className="block">
      <div className="row sectionHead">
        <button className="row" onClick={() => toggle(d.hidden, title)}>
          <h2>{title}</h2>
          {count != null && <span className="count">{count}</span>}
          {hidden && <Icon i="ChevronDown" />}
        </button>
        <div className="grow" />
        {action}
      </div>
      {!hidden && children}
    </section>
  )
}
const more = (fn: () => void) => (
  <Btn k="more" on={fn}>
    查看全部
    <Icon n={14} i="ChevronRight" />
  </Btn>
)
function Activity() {
  const xs = sources()
    .filter((x) => d.space === 'me' || x.s === d.space)
    .filter((x) => x.s !== 'me')
    .slice(0, 4)
  return (
    <Block
      title="最近动态"
      action={
        d.newEvent && (
          <Btn
            k="link"
            on={() => {
              d.newEvent = false
              draw()
            }}
          >
            有新动态 · 刷新
          </Btn>
        )
      }
    >
      {xs.map((x, i) => (
        <button className="event row" key={x.id} onClick={() => open(x.id)}>
          <small>{['09:32', '09:16', '08:50', '昨天'][i]}</small>
          <Icon i={x.repo ? 'GitCommitHorizontal' : 'FileText'} />
          <div>
            {['周岚', '林澈', '许宁', '周岚'][i]} 更新了 {x.title} · {x.ver}
          </div>
        </button>
      ))}
      {!xs.length && <Empty />}
    </Block>
  )
}
function Continue() {
  const c = chat()
  return (
    <Block title="继续工作">
      <button className="event row" onClick={() => go('AI 助手')}>
        <Stars />
        {c.title}
      </button>
      {d.recent
        .map(source)
        .filter((x): x is Source => !!x && (d.space === 'me' || d.space === x.s))
        .slice(0, 3)
        .map((x) => (
          <Line key={x.id} x={x} />
        ))}
    </Block>
  )
}
function KeyWork() {
  const personal = d.space === 'me',
    count = tasks().filter((t) => !t.done).length
  return personal ? (
    <Block
      title="我的待办"
      count={count}
      action={
        <>
          <Btn i="Plus" t="新建待办" on={() => pop('新建待办')} />
          {more(() => go('我的待办'))}
        </>
      }
    >
      <Todos compact />
    </Block>
  ) : (
    <Block title="重点交付" action={more(() => go('交付任务'))}>
      <DeliveryList compact />
    </Block>
  )
}
function Attention() {
  return (
    <Block title={d.space === 'me' ? '需要关注' : '风险与变更'} action={more(() => pop('消息中心'))}>
      <Notices />
    </Block>
  )
}
function Assets() {
  return d.space === 'me' ? (
    <Block title="我的项目" action={more(() => go('我的项目'))}>
      <Projects compact />
    </Block>
  ) : (
    <Block title="近期共享资料" action={more(() => go('项目资料'))}>
      {sources()
        .filter((x) => x.s === d.space && x.kind === '文档')
        .map((x) => (
          <Line x={x} key={x.id} />
        ))}
    </Block>
  )
}
// Three home hierarchies on one route, ?variant=A|B|C.
export function VariantA() {
  return (
    <div className="columns">
      <div>
        <KeyWork />
        <Activity />
      </div>
      <div>
        <Attention />
        <Assets />
        <Continue />
      </div>
    </div>
  )
}
export function VariantB() {
  const personal = d.space === 'me'
  return (
    <>
      <div className="board">
        {(personal ? [...allProjects(), 'me' as Space] : ['需求', '交付', '文档']).map((s) => (
          <section key={s}>
            <h2>{personal ? label(s as Space) : s}</h2>
            {personal
              ? tasks()
                  .filter((t) => !t.done && t.s === s)
                  .map((t) => (
                    <button className="sheet" key={t.id} onClick={() => handleTodo(t)}>
                      <span className={'priority p' + t.p}>P{t.p}</span> {t.title}
                      <small>
                        {t.due || '无截止日'} · {t.src}
                      </small>
                    </button>
                  ))
              : sources()
                  .filter((x) => x.kind === s && x.s === d.space)
                  .map((x) => <Line key={x.id} x={x} />)}
            <Btn
              k="link"
              i="Plus"
              on={() => pop(personal ? '新建待办' : '新建', '', personal ? (s as Space) : d.space)}
            >
              新建
            </Btn>
          </section>
        ))}
      </div>
      <div className="columns">
        <div>
          <KeyWork />
          <Assets />
        </div>
        <div>
          <Attention />
          <Activity />
          <Continue />
        </div>
      </div>
    </>
  )
}
export function VariantC() {
  const ts = tasks().filter((t) => !t.done && (d.space === 'me' || t.s === d.space)),
    active = ts.find((t) => t.id === ui.active) || ts[0]
  return (
    <>
      {active && (
        <div className="focusGrid">
          <div>
            {ts.map((t) => (
              <button
                className={active === t ? 'selected' : ''}
                key={t.id}
                onClick={() => {
                  ui.active = t.id
                  draw()
                }}
              >
                {t.due || '稍后'}　{t.title}
              </button>
            ))}
          </div>
          <section>
            <small>
              {label(active.s)} / P{active.p} / {active.src}
            </small>
            <h2>{active.title}</h2>
            <p>{active.reason}</p>
            <Btn k="primary" on={() => handleTodo(active)}>
              开始处理
            </Btn>
          </section>
        </div>
      )}
      <Attention />
      <KeyWork />
      <Assets />
      <Activity />
      <Continue />
    </>
  )
}
export function deliveries() {
  return [
    ...sources()
      .filter((x) => x.s === d.space && x.kind === '交付')
      .map((x) => ({ ...x, status: x.id === 'task' ? d.status : '进行中' })),
    ...d.extras
      .filter((x) => x.s === d.space)
      .map((x) => ({ ...x, kind: '交付', ver: 'V1', text: x.reason || '自定义核对范围' })),
  ]
}
export function DeliveryList({ compact = false }: { compact?: boolean }) {
  const items = deliveries().filter(
    (x) =>
      compact ||
      d.filter === '全部' ||
      x.status === d.filter ||
      (d.filter === '风险' && x.id === 'task' && full() && !ok() && live()),
  )
  return (
    <>
      {!compact && (
        <>
          <Head title="交付任务">
            <Btn i="Plus" k="primary" on={() => pop('新建交付任务')}>
              新建交付任务
            </Btn>
          </Head>
          <Tabs
            v={d.filter}
            items={['全部', '进行中', '风险', '草稿', '已完成', '已取消']}
            on={(x) => (d.filter = x)}
          />
        </>
      )}
      {items.map((x) => (
        <div className="delivery" key={x.id}>
          <button
            className="row left"
            onClick={() => (source(x.id) ? open(x.id) : pop('交付草稿与记录', x.id))}
          >
            <span className="tile blue">
              <Icon i="Box" />
            </span>
            <div className="grow">
              <strong>{x.title}</strong>
              <small>
                {x.status} · {x.ver} ·{' '}
                {x.id === 'task' ? names[d.owner] : x.id === 'btask' ? '周岚' : names[d.user]}
              </small>
            </div>
            <Icon i="ChevronRight" />
          </button>
          {x.id === 'task' ? (
            <>
              <p>
                <span className="tag orange">{reason()}</span>　
                {full() && live() && !ok() ? '请核对最新提交与联调依据。' : '查看当前可见范围内的报告。'}
              </p>
              <div className="row wrap">
                <Btn k="outline" on={() => open('task')}>
                  查看摘要
                </Btn>
                <Btn k="link" on={() => go('完整交付报告', 'a', 'task')}>
                  完整报告 · {d.read === d.rev ? '已读' : '未读'}
                </Btn>
              </div>
            </>
          ) : (
            <p>{x.text}</p>
          )}
        </div>
      ))}
      {!items.length && <Empty text="没有符合条件的交付任务" />}
    </>
  )
}
export function Home() {
  const personal = d.space === 'me'
  return (
    <>
      <div className="welcome row wrap">
        <h1 className="grow">{personal ? '早上好，' + names[d.user] : label(d.space)}</h1>
        {!personal && <Follow id={d.space} />}
        <div className="row cal">
          <Icon i="CalendarDays" n={16} />
          12 月 21 日　星期一
        </div>
        <Select
          title="简报时间范围"
          v={d.period}
          items={['今天', '近七天']}
          on={(v) => {
            d.period = v
            refresh()
          }}
        />
      </div>
      <Brief />
      {!personal && (
        <div className="metrics">
          {['进行中', '风险', '已完成', '项目资料'].map((v) => (
            <button
              key={v}
              onClick={() => (v === '项目资料' ? go('项目资料') : go('交付任务', d.space, '', v))}
            >
              {v}
              <strong>
                {v === '项目资料'
                  ? sources().filter((x) => x.s === d.space && x.kind !== '交付').length
                  : v === '风险'
                    ? d.space === 'a'
                      ? full()
                        ? Number(live() && !ok())
                        : '待核实'
                      : '—'
                    : deliveries().filter((x) => x.status === v).length}
              </strong>
              <Icon i="ChevronRight" n={14} />
            </button>
          ))}
        </div>
      )}
      {ui.variant === 'B' ? <VariantB /> : ui.variant === 'C' ? <VariantC /> : <VariantA />}
    </>
  )
}
