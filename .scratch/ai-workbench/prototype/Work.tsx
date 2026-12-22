import {
  d,
  ui,
  Space,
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
  report,
  sha,
  job,
  permissions,
  changeUser,
  uid,
  ongoing,
  update,
  stop,
  retry,
} from './state'
import { Badge, Btn, Empty, Follow, Head, Icon, Line, Select, Stars, Tabs, Field } from './ui'
import { coverage, Notices, finish, handleTodo } from './Home'
import { ChatDialogs, selectChat } from './Assistant'
export function searchAdd(create: boolean) {
  const c = chat(ui.target)
  if (!can(ui.target)) return
  if (ui.modal === '添加参考资料') {
    c.refs = [...ui.sel]
    if (!c.refs.length) c.strict = false
    pop()
    return
  }
  const q = ui.sel.length ? '' : ui.q
  ask(ui.target, ui.sel, q, create)
}
export function Search() {
  const ref = ui.modal === '添加参考资料',
    c = chat(ui.target),
    q = ui.q.trim().toLowerCase()
  const match = (s: string) => s.toLowerCase().includes(q)
  const all = sources().filter(
    (x) =>
      (!ref || (x.s === c.s && (!c.strict || c.refs.includes(x.id)))) &&
      match([x.title, x.kind, x.repo, x.ver, x.text, x.repo && 'main'].join(' ')),
  )
  const group = (title: string, items: Source[]) =>
    items.length ? (
      <div key={title}>
        <h4>{title}</h4>
        {items.map((x) => (
          <Line
            key={x.id}
            x={x}
            check
            info={
              ref
                ? c.refs.includes(x.id)
                  ? '已添加'
                  : x.id === d.id
                    ? '当前页面'
                    : x.kind === '文档'
                      ? '补充 · 同空间手册'
                      : x.id === 'test'
                        ? '冲突核对 · 运行版本'
                        : '直接相关 · 业务关联'
                : ''
            }
          />
        ))}
      </div>
    ) : null
  const projects = allProjects().filter((s) => match(label(s))),
    chats = d.chats.filter((a) => can(a.s) && a.turns.length && match(a.title)),
    cmd = ['新建待办', '上传资料', '新建交付任务'].filter(match)
  const todos = tasks().filter((t) => match(t.title))
  return (
    <>
      {ref && (
        <>
          <Tabs
            items={['推荐', '搜索', '浏览']}
            v={ui.tab}
            on={(v) => {
              ui.tab = v
              ui.q = ''
            }}
          />
          <small>
            {label(c.s)} ·{' '}
            {c.strict
              ? '仅在已选资料内推荐。扩大范围请先切换模式。'
              : '依据当前页面、会话和资料关联推荐'}
          </small>
        </>
      )}
      {(!ref || ui.tab === '搜索') && <Field hint="搜索项目、资料、任务、GitLab 或会话…" field="q" />}
      <div className="results">
        {!q && !ref ? (
          group(
            '最近访问',
            d.recent.map(source).filter((x): x is Source => !!x),
          )
        ) : (
          <>
            {!ref &&
              projects.map((s) => (
                <Btn k="result" key={s} i="Boxes" on={() => home(s)}>
                  项目 · {label(s)}
                </Btn>
              ))}
            {ref && ui.tab === '推荐'
              ? group(
                  '相关资料',
                  all.sort(
                    (a, b) =>
                      Number(b.id === d.id || c.draft.includes(b.title.slice(0, 2))) -
                      Number(a.id === d.id || c.draft.includes(a.title.slice(0, 2))),
                  ),
                )
              : ['需求', 'GitLab', '文档', '交付'].map((k) =>
                  group(
                    k,
                    all.filter((x) => x.kind === k),
                  ),
                )}
            {!ref &&
              todos.map((t) => (
                <Btn k="result" i="CircleCheck" key={t.id} on={() => handleTodo(t)}>
                  待办 · {label(t.s)} / {t.title}
                </Btn>
              ))}
            {!ref &&
              chats.map((a) => (
                <Btn k="result" i="MessageSquare" key={a.id} on={() => selectChat(a)}>
                  会话 · {label(a.s)} / {a.title}
                </Btn>
              ))}
            {!all.length &&
              (ref || (!projects.length && !todos.length && !chats.length && !cmd.length)) && (
                <Empty text="未找到匹配内容，试试其他关键词" />
              )}
          </>
        )}
        {!ref && !!cmd.length && (
          <>
            <h4>快捷操作</h4>
            {cmd.map((k) => (
              <Btn i="Plus" k="result" key={k} on={() => pop(k)}>
                {k}
              </Btn>
            ))}
          </>
        )}
      </div>
      <div className="row wrap foot">
        <small className="grow">
          {label(ui.target)} · 已选 {ui.sel.length} 项
        </small>
        {!ref && (
          <Btn k="outline" disabled={!ui.sel.length} on={() => searchAdd(false)}>
            加入当前会话
          </Btn>
        )}
        <Btn k="primary" on={() => searchAdd(!ref)}>
          <Stars />
          {ref ? '应用选择' : ui.sel.length ? '新建问答' : '询问 AI'}
        </Btn>
      </div>
    </>
  )
}
export function Library() {
  const personal = d.space === 'me',
    data = sources().filter(
      (x) => x.s === d.space && x.kind !== '交付' && (d.filter === '全部' || d.filter === x.kind),
    )
  return (
    <>
      <Head
        title={personal ? '个人资料' : '项目资料'}
        sub={personal ? '默认仅本人可读，指定版本需手动共享。' : coverage() + ' · 仅显示有权读取的资料'}
      >
        <Btn k="outline" i="Search" on={() => pop('全局搜索')}>
          搜索
        </Btn>
        <Btn k="primary" i="Upload" on={() => pop('上传资料')}>
          上传资料
        </Btn>
      </Head>
      {!personal && (
        <Tabs v={d.filter} items={['全部', '需求', '文档', 'GitLab']} on={(v) => (d.filter = v)} />
      )}
      {d.filter === 'GitLab' && (
        <div className="hint row wrap">
          {coverage()}
          <Btn
            k="link"
            on={() => {
              if (git()) {
                job('仓库同步', d.space)
                draw('已提交后台同步')
              } else go('账号设置', 'me')
            }}
          >
            {git() ? '同步仓库' : '连接 GitLab'}
          </Btn>
        </div>
      )}
      {d.jobs
        .filter((j) => j.s === d.space && !j.chat && j.status !== '已完成')
        .map((j) => (
          <Btn k="result" key={j.id} on={() => pop('任务中心')}>
            {j.title} · {j.status} {j.step}
          </Btn>
        ))}
      {data.map((x) => (
        <Line x={x} key={x.id} />
      ))}
      {!data.length && (
        <Empty text="暂无可见资料">
          <Btn k="link" on={() => pop('上传资料')}>
            上传首份资料
          </Btn>
        </Empty>
      )}
    </>
  )
}
export function Reader() {
  const x = d.src
  if (!x || !source(x.id)) return <Empty text="当前资料已不可用" />
  const old = x.stamp && x.stamp !== d.rev
  return (
    <article>
      <Head title={x.title} sub={label(x.s) + ' / ' + (x.repo || x.kind) + ' / ' + x.ver}>
        <Follow id={x.id} />
        <Btn k="primary" disabled={!!old} on={() => ask(x.s, [x.id])}>
          <Stars />
          询问 AI
        </Btn>
      </Head>
      {!!old && (
        <div className="warning">
          正在阅读引用时的版本，当前依据已变化。
          <Btn k="link" on={() => open(x.id, source(x.id))}>
            查看最新
          </Btn>
        </div>
      )}
      <div className="row wrap">
        <span className="tag blue">{x.kind}</span>
        <span>{x.s === 'me' ? '仅自己' : '项目共享 · 按当前权限'}</span>
        {x.repo && <code>{x.repo} / main</code>}
      </div>
      <h2>01　{x.repo ? '变更说明' : '适用范围与依据'}</h2>
      <blockquote>{x.text}</blockquote>
      {x.id === 'req' || x.id === 'guide' || x.id === 'mr' ? (
        <>
          <h2>02　验收条件</h2>
          <p>
            回调超时后进入重试队列。达到次数上限时停止自动重试，保留原支付单与请求标识，以便人工核对。
          </p>
          <h2>03　版本变化</h2>
          <Btn k="outline" i="GitCompare" on={() => go('版本对比', x.s, x.id, '全部', x)}>
            对比上一个版本
          </Btn>
        </>
      ) : null}
      {x.repo && <p>来源为 GitLab 只读快照 · 最近同步 {d.sync}。审阅、指派与合并需在源系统操作。</p>}
      {x.s === 'me' && (
        <Btn
          k="outline"
          i="Share2"
          on={() => pop('共享指定版本', x.id, allProjects()[0])}
          disabled={!allProjects().length}
        >
          共享指定版本
        </Btn>
      )}
      {x.s === 'a' && (
        <>
          <h2>关联记录</h2>
          {sources()
            .filter((y) => y.s === 'a' && y.id !== x.id && ['req', 'task', 'mr', 'guide'].includes(y.id))
            .map((y) => (
              <Line key={y.id} x={y} />
            ))}
        </>
      )}
    </article>
  )
}
export function Diff() {
  const x = d.src!
  return (
    <article>
      <Head title="版本对比" sub={x.title + ' · ' + x.ver} />
      <h3>重试策略</h3>
      <div className="diff">
        <pre>− {x.repo ? 'maxAttempts = 2' : '历史约定 · 最多重试 2 次'}</pre>
        <pre>
          + {x.repo ? 'maxAttempts = 3' : '当前版本 · 最多重试 3 次'}
          <br />+ 间隔 30 秒，按支付单号去重
        </pre>
      </div>
      <p>历史约定与此版本不同。实际部署行为尚无依据。</p>
    </article>
  )
}
export function Report({ summary = false }: { summary?: boolean }) {
  const xs = ['req', 'mr', 'front', 'test'].map(source).filter((x): x is Source => !!x)
  const eligible =
    d.user === d.owner && full() && ok() && live() && d.read === d.rev && d.network === '正常'
  return (
    <article>
      <Head title="支付重试机制优化" sub={'支付中心 / ' + report() + ' / 负责人 ' + names[d.owner]}>
        <Follow id="task" />
      </Head>
      <div className="row wrap">
        <span className="tag blue">{d.status}</span>
        <span className="tag orange">{reason()}</span>
        <small>负责人{d.read === d.rev ? '已读' : '未读'}最新报告</small>
      </div>
      <div className="hint">
        {full()
          ? d.failed
            ? '当前版本测试失败，不能确认。'
            : !d.match
              ? '新提交 ' + sha() + ' 缺少匹配测试。旧版 76cd310 的通过记录不能沿用。'
              : !d.approved
                ? '批准已撤回，需要重新核对。'
                : '测试与当前提交和联调版本匹配。'
          : '仅显示可独立核实的记录。'}{' '}
        生产部署未知。
      </div>
      <div className="row wrap">
        {summary && (
          <Btn k="primary" on={() => go('完整交付报告', 'a', 'task')}>
            查看完整报告
          </Btn>
        )}
        <Btn k="outline" on={() => ask('a', ['task', ...xs.map((x) => x.id)], '这项交付还有哪些风险？')}>
          <Stars />
          追问 AI
        </Btn>
        {summary && (
          <Btn k="link" on={() => home('a')}>
            进入支付中心
          </Btn>
        )}
      </div>
      <h3>核对依据 · 清单已锁定</h3>
      {xs.map((x) => (
        <div key={x.id}>
          <Line x={x} />
          {!summary && <p>{x.text}</p>}
        </div>
      ))}
      {!summary && (
        <>
          <h3>负责人确认与部署</h3>
          <p>交付状态为{d.status}。未提供生产发布单或部署记录。确认完成仅封存本次核对结果。</p>
          {d.user === d.owner && live() && d.read !== d.rev && (
            <small>请完成阅读后点击下方按钮，本人主动确认才计为已读。</small>
          )}
          <h3>责任与版本记录</h3>
          {d.log
            .filter((l) => full() || !/(测试|提交|证据)/.test(l))
            .map((l, i) => (
              <p key={i}>{l}</p>
            ))}
          {live() && (
            <div className="row wrap">
              {d.user === d.owner ? (
                <>
                  <Btn
                    k="outline"
                    disabled={d.read === d.rev}
                    on={() => {
                      d.read = d.rev
                      draw('已记录本人阅读 ' + report())
                    }}
                  >
                    {d.read === d.rev ? '已阅读 ' + report() : '我已阅读最新完整报告'}
                  </Btn>
                  <Btn k="primary" disabled={!eligible} on={() => pop('确认完成交付')}>
                    正式确认完成
                  </Btn>
                  <Btn on={() => pop('转交负责人')}>转交负责人</Btn>
                  <Btn k="red" on={() => pop('取消交付')}>
                    取消交付
                  </Btn>
                </>
              ) : (
                <small>仅当前负责人可以正式确认</small>
              )}
            </div>
          )}
          {live() && !eligible && <p>需当前负责人阅读最新版，并通过批准、精确版本、测试和权限复核。</p>}
          <Btn
            k="link"
            i="Copy"
            on={() => {
              pop('新建交付任务', '', 'a')
              ui.text = '支付重试机制优化 · 副本'
              ui.sel = xs.filter((x) => x.id !== 'test').map((x) => x.id)
              draw()
            }}
          >
            复制为新草稿
          </Btn>
        </>
      )}
    </article>
  )
}
export function Settings() {
  return (
    <article>
      <Head title="账号设置" sub={names[d.user] + ' · 个人账号'}>
        <Btn k="outline" on={() => pop('退出账号')}>
          退出账号
        </Btn>
      </Head>
      <h3>外观与个人偏好</h3>
      <Tabs items={['浅色', '深色', '跟随系统']} v={d.theme} on={(v) => (d.theme = v)} />
      <div className="line">
        默认回答详略
        <Select
          title="默认详略"
          v={chat().detail}
          items={['简洁', '标准', '详细']}
          on={(v) => d.chats.forEach((c) => (c.detail = v))}
        />
      </div>
      <div className="line">
        模型
        <Select
          title="模型"
          items={['内部模型', '备用内部模型']}
          v={d.model}
          on={(v) => (d.model = v)}
        />
        <small>仅合成资料 · 始终禁止外发</small>
      </div>
      <h3>个人 GitLab 授权</h3>
      <p>{d.auth} · 只读。用于同步本人可读的 Issue、MR 和测试依据。授权过期仍保留账号绑定。</p>
      <Btn
        k="outline"
        on={() => {
          d.auth = git() ? '授权过期' : '已授权'
          permissions()
        }}
      >
        {git() ? '撤销授权' : '模拟只读授权'}
      </Btn>{' '}
      {d.auth !== '未绑定' && (
        <Btn
          on={() => {
            d.auth = '未绑定'
            permissions()
          }}
        >
          解绑账号
        </Btn>
      )}
      <h3>本地用量 · 当前账号</h3>
      <p>
        请求 {d.calls} 次 · 超时 {d.failures} 次 · 重试 {d.retries} 次 · Token 与费用未知
      </p>
      {d.jobs
        .filter((j) => j.chat)
        .map((j) => (
          <small key={j.id}>
            {label(j.s)} / {j.title} / {j.turn?.model} / {j.status} / {j.turn?.time}
          </small>
        ))}
    </article>
  )
}
export function Manage() {
  return (
    <>
      <Head title="项目管理" sub={label(d.space) + ' · 项目成员与仓库'}>
        {d.user === 0 && (
          <Btn k="primary" on={() => pop('邀请成员')}>
            邀请成员
          </Btn>
        )}
      </Head>
      {[
        ...new Set([
          names[d.user],
          ...(d.space === 'a' ? names.slice(0, 3) : d.space === 'b' ? names.slice(0, 2) : []),
          ...d.members.filter((x) => x.startsWith(d.space)).map((x) => x.slice(1)),
        ]),
      ].map((n) => (
        <div className="line" key={n}>
          <Icon i="UserRound" />
          {n}
          <small>{d.space === 'a' && n === names[d.owner] ? '交付负责人' : '项目成员'}</small>
        </div>
      ))}
      <h3>GitLab 只读来源</h3>
      {[
        ...new Set(
          sources()
            .filter((x) => x.s === d.space && x.repo)
            .map((x) => x.repo),
        ),
      ].map((r) => (
        <div className="line" key={r}>
          <Icon i="GitBranch" />
          {r}
          <small>main · {coverage()}</small>
        </div>
      ))}
      <div className="row wrap">
        <Btn k="outline" on={() => go('账号设置', 'me')}>
          管理个人授权
        </Btn>
        {git() && (
          <Btn
            on={() => {
              job('仓库同步', d.space)
              pop('任务中心')
            }}
          >
            立即同步
          </Btn>
        )}
        {d.space === 'a' && (
          <Btn k="red" on={() => pop('退出项目')}>
            退出项目
          </Btn>
        )}
      </div>
    </>
  )
}
export function Jobs() {
  return (
    <>
      {!d.jobs.length && <Empty text="暂无后台任务" />}
      {d.jobs.map((j) => (
        <div className="job" key={j.id}>
          <div className="row">
            <b>{j.title}</b>
            <small>{label(j.s)}</small>
            <span className="tag blue">{j.status}</span>
          </div>
          <p>
            {j.status === '已超时'
              ? '模型响应超时'
              : j.status === '部分成功'
                ? '部分来源同步失败，旧数据仅供参考'
                : j.status === '失败'
                  ? '网络延迟，未完成同步'
                  : j.status === '中断'
                    ? '服务重启，保留已完成记录'
                    : j.status === '已完成'
                      ? '结果可回看'
                      : j.status === '待确认'
                        ? '请在业务页确认范围'
                        : ongoing(j)
                          ? j.step
                          : '已停止执行'}{' '}
            · 重试 {j.tries} / 2
          </p>
          <div className="row wrap">
            {ongoing(j) ? (
              <Btn k="outline" on={() => stop(j)}>
                取消任务
              </Btn>
            ) : (
              j.status !== '已完成' && (
                <Btn disabled={j.tries >= 2} on={() => retry(j)}>
                  安全重试
                </Btn>
              )
            )}
            <Btn
              k="link"
              on={() => {
                if (j.chat) {
                  const c = d.chats.find((x) => x.id === j.chat)!
                  selectChat(c)
                  if (j.status === '待确认') pop('确认深度分析', j.id, c.s)
                } else if (j.doc && source(j.doc.id)) open(j.doc.id)
                else go(j.s === 'me' ? '个人资料' : '项目资料', j.s)
              }}
            >
              返回业务页
            </Btn>
          </div>
        </div>
      ))}
    </>
  )
}
function Target({ project = false }: { project?: boolean }) {
  const ss: Space[] = project ? allProjects() : ['me', ...allProjects()]
  if (!ss.includes(ui.target)) ui.target = ss[0] || 'me'
  return (
    <div className="line">
      目标范围{' '}
      {ss.length ? (
        <select
          aria-label="目标范围"
          value={ui.target}
          onChange={(e) => {
            ui.target = e.target.value as Space
            ui.sel = []
            draw()
          }}
        >
          {ss.map((s) => (
            <option key={s} value={s}>
              {label(s)}
            </option>
          ))}
        </select>
      ) : (
        '请先加入项目'
      )}
    </div>
  )
}
export function Dialogs() {
  const m = ui.modal,
    id = ui.item,
    t = tasks().find((x) => x.id === id)
  const submit = (title: string, on: () => void, disabled = false) => (
    <div className="row foot">
      <div className="grow" />
      <Btn k="outline" on={() => pop()}>
        返回
      </Btn>
      <Btn k="primary" disabled={disabled} on={on}>
        {title}
      </Btn>
    </div>
  )
  if (m === '切换工作空间')
    return (
      <>
        {(['me', ...allProjects()] as Space[]).map((s) => (
          <Btn key={s} k="result" on={() => home(s)}>
            <Badge s={s} />
            {label(s)} {s === d.space ? ' · 当前空间' : ''}
          </Btn>
        ))}
        <Btn k="result" i="Plus" on={() => pop('创建或加入项目')}>
          创建或加入项目
        </Btn>
      </>
    )
  if (m === '全局搜索' || m === '添加参考资料') return <Search />
  if (m === '交付摘要') return <Report summary />
  if (m === '消息中心') return <Notices center />
  if (m === '任务中心') return <Jobs />
  if (m === '新建')
    return (
      <>
        {['新建待办', '上传资料', '新建交付任务', '创建或加入项目'].map((k) => (
          <Btn i="Plus" k="result" key={k} on={() => pop(k, '', ui.target)}>
            {k}
          </Btn>
        ))}
      </>
    )
  if (m === '待办详情' && t)
    return (
      <>
        <h2>{t.title}</h2>
        <p>
          {label(t.s)} · {t.src} · P{t.p} · {t.due || '无截止日'}
        </p>
        <p>{t.reason}</p>
        <div className="row wrap">
          <Btn i="Pin" on={() => toggle(d.pinned, id)}>
            {d.pinned.includes(id) ? '取消置顶' : '置顶'}
          </Btn>
          <Btn
            k="primary"
            on={() => (t.src === '手动' ? finish(t) : open(t.src === '手动归档' ? 'task' : id))}
          >
            {t.src === '手动'
              ? t.done
                ? '重新打开'
                : '完成待办'
              : t.src === '手动归档'
                ? '查看当前报告'
                : '查看来源'}
          </Btn>
        </div>
      </>
    )
  if (m === '新建待办')
    return (
      <>
        <Target />
        <Field hint="待办标题" />
        <Field field="note" hint="处理原因" />
        <div className="row">
          <Select
            title="优先级"
            v={'P' + ui.prio}
            items={['P0', 'P1', 'P2', 'P3']}
            on={(v) => (ui.prio = +v[1])}
          />
          <Select
            title="截止日"
            items={['今天', '明天', '无截止日']}
            v={ui.due}
            on={(v) => (ui.due = v)}
          />
        </div>
        {submit(
          '创建待办',
          () => {
            if (!can(ui.target)) return
            d.todos.unshift({
              id: uid(),
              title: ui.text,
              s: ui.target,
              src: '手动',
              reason: ui.note || '个人计划',
              p: ui.prio,
              due: ui.due === '无截止日' ? '' : ui.due,
            })
            go('我的待办', 'me')
            draw('已创建个人待办')
          },
          !ui.text.trim(),
        )}
      </>
    )
  if (m === '上传资料')
    return (
      <>
        <Target />
        <p>使用合成样例模拟上传和解析，请勿填写真实资料。</p>
        <Field hint="模拟文件名" />
        <Field area field="note" hint="样例内容（可选）" />
        {submit(
          '提交解析',
          () => {
            if (!can(ui.target)) return
            job('文档解析', ui.target, {
              doc: {
                id: uid(),
                s: ui.target,
                title: ui.text,
                ver: 'V1',
                kind: '文档',
                text: ui.note || '合成文档 · 发布前需核对版本并记录验证结果。',
              },
            })
            pop('任务中心')
          },
          !ui.text.trim(),
        )}
      </>
    )
  if (m === '共享指定版本')
    return (
      <>
        <Target project />
        <p>
          仅共享 {source(id)?.title} {source(id)?.ver}。个人后续修改不会公开。
        </p>
        {submit('确认共享', () => {
          if (ui.target === 'me' || !can(ui.target)) return
          d.added.unshift({ ...source(id)!, id: uid(), s: ui.target })
          pop()
          draw('已共享指定版本')
        })}
      </>
    )
  if (m === '新建交付任务')
    return (
      <>
        <Target project />
        <Field hint="任务名称" />
        <p>选择核对范围。开始后需复制草稿才能调整。</p>
        {sources()
          .filter((x) => x.s === ui.target && (x.kind === '需求' || (x.repo && x.title.includes('!'))))
          .map((x) => (
            <Line key={x.id} x={x} check />
          ))}
        {submit(
          '保存草稿',
          () => {
            if (ui.target === 'me' || !can(ui.target)) return
            d.extras.unshift({ id: uid(), title: ui.text, s: ui.target, refs: ui.sel, status: '草稿' })
            go('交付任务', ui.target)
          },
          !ui.text.trim() || ui.target === 'me',
        )}
      </>
    )
  if (m === '交付草稿与记录') {
    const e = d.extras.find((x) => x.id === id)!
    return (
      <>
        <h3>
          {e.title} · {e.status}
        </h3>
        {e.status !== '草稿' && e.refs.map(source).map((x) => x && <Line key={x.id} x={x} />)}
        <p>{e.reason || '需绑定可读需求与合并请求。'}</p>
        {e.status === '草稿' && (
          <>
            <p>调整核对范围</p>
            {sources()
              .filter((x) => x.s === e.s && (x.kind === '需求' || (x.repo && x.title.includes('!'))))
              .map((x) => (
                <label className="line" key={x.id}>
                  <input
                    type="checkbox"
                    checked={e.refs.includes(x.id)}
                    onChange={() => toggle(e.refs, x.id)}
                  />
                  {x.title}
                </label>
              ))}
          </>
        )}
        {e.status === '草稿' && (
          <Btn
            k="primary"
            on={() => {
              if (
                !e.refs.every(source) ||
                !e.refs.some((k) => source(k)?.kind === '需求') ||
                !e.refs.some((k) => source(k)?.repo)
              )
                return draw('请补充可读需求与 MR')
              e.status = '进行中'
              e.reason = '清单已锁定，待测试'
              draw()
            }}
          >
            确认开始核对
          </Btn>
        )}
      </>
    )
  }
  if (m === '确认完成交付')
    return (
      <>
        <p>支付重试机制优化 · R{11 + ui.stamp}。封存当前核对范围，不代表已部署。</p>
        {ui.stamp !== d.rev && (
          <div className="warning">当前报告已更新为 {report()}，旧版本无法确认。</div>
        )}
        {submit('确认完成', () => {
          if (
            ui.stamp !== d.rev ||
            d.read !== d.rev ||
            !ok() ||
            !full() ||
            d.owner !== d.user ||
            !live() ||
            d.network !== '正常'
          ) {
            pop()
            return draw('确认已拒绝，请重新核对版本、权限与批准')
          }
          d.status = '已完成'
          refresh()
          d.log.unshift(names[d.user] + ' 确认完成 · ' + report())
          pop()
          draw('交付已完成 · 部署仍未知')
        })}
      </>
    )
  if (m === '转交负责人')
    return (
      <>
        <p>转交给 {names[d.owner === 0 ? 1 : 0]} 后，原阅读资格立即失效。</p>
        {submit('确认转交', () => {
          if (ui.stamp !== d.rev || d.user !== d.owner || !live()) return draw('状态已变化，请重新核对')
          update(m)
          pop()
        })}
      </>
    )
  if (m === '取消交付')
    return (
      <>
        <Field hint="取消原因" />
        {submit(
          '确认取消',
          () => {
            if (ui.stamp !== d.rev || d.user !== d.owner || !live())
              return draw('状态已变化，请重新核对')
            d.status = '已取消'
            refresh()
            d.log.unshift(names[d.user] + ' 取消 · ' + ui.text)
            pop()
          },
          !ui.text.trim(),
        )}
      </>
    )
  if (m === '退出账号')
    return (
      <>
        <p>将清除本机私人会话与草稿。</p>
        {submit('退出登录', () => {
          changeUser(0)
          d.login = false
          draw()
        })}
      </>
    )
  if (m === '退出项目')
    return (
      <>
        <p>请先转交未完成的交付。退出后保留已发布资料。</p>
        {submit(
          '确认退出',
          () => {
            d.revoked = true
            permissions()
          },
          live() && d.owner === d.user,
        )}
      </>
    )
  if (m === '邀请成员')
    return (
      <>
        <Field hint="合成成员姓名" />
        {submit(
          '模拟接受邀请',
          () => {
            d.members.push(d.space + ui.text)
            pop()
          },
          !ui.text.trim(),
        )}
      </>
    )
  if (m === '欢迎使用研据' || m === '创建或加入项目')
    return (
      <>
        <p>加入已有项目，或从个人资料开始提问。</p>
        <Field hint="新项目名称" />
        <div className="row wrap">
          <Btn
            k="primary"
            disabled={!ui.text.trim() || !!d.custom}
            on={() => {
              d.custom = ui.text
              home('c')
            }}
          >
            创建项目
          </Btn>
          {d.user === 3 && !d.joined && (
            <Btn
              on={() => {
                d.joined = true
                home('a')
              }}
            >
              加入支付中心
            </Btn>
          )}
          <Btn on={() => home('me')}>先用个人空间</Btn>
        </div>
      </>
    )
  return <ChatDialogs />
}
