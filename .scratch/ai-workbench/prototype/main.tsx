import { createRoot } from 'react-dom/client'
import { useSyncExternalStore } from 'react'
import {
  d,
  ui,
  names,
  roles,
  label,
  chat,
  go,
  home,
  pop,
  open,
  ask,
  draw,
  tasks,
  allProjects,
  full,
  git,
  live,
  reason,
  refresh,
  report,
  job,
  permissions,
  changeUser,
  back,
  ongoing,
  update,
  stop,
  restoreVisibleState,
  subscribe,
  snapshot,
  can,
} from './state'
import { Badge, Btn, Empty, Icon, Select, Stars, Mark, Modal } from './ui'
import { Home, Projects, Todos, DeliveryList, messages, coverage } from './Home'
import { Reader, Diff, Library, Report, Settings, Manage, Dialogs } from './Work'
import { Assistant, context } from './Assistant'
import './style.css'

const nav = {
  工作概览: 'LayoutDashboard',
  我的待办: 'CircleCheckBig',
  项目概览: 'LayoutDashboard',
  'AI 助手': 'Sparkles',
  个人资料: 'Files',
  我的项目: 'Boxes',
  项目资料: 'FolderOpen',
  交付任务: 'Box',
  项目管理: 'Settings2',
  账号设置: 'Settings',
} as const
function sidebar() {
  if (innerWidth < 900) ui.mobile = !ui.mobile
  else d.small = !d.small
  draw()
}
function showAI() {
  const c = chat(),
    x = context()
  if (!d.side && x && x.s === c.s && !c.turns.length && !c.draft && !c.refs.length && !c.strict)
    c.refs = [x.id]
  d.side = !d.side
  draw()
}
function Sidebar() {
  const list = (
    d.space === 'me'
      ? ['工作概览', '我的待办', 'AI 助手', '个人资料', '我的项目']
      : ['项目概览', 'AI 助手', '项目资料', '交付任务', '项目管理']
  ) as (keyof typeof nav)[]
  return (
    <>
      <div className="mobileShade" onClick={sidebar} />
      <aside className="sidebar">
        <div className="brand row">
          <Mark />
          <b className="grow">研据</b>
          <Btn i="PanelLeft" t="切换侧栏" on={sidebar} />
        </div>
        <Btn k="switch" t="切换工作空间" on={() => pop('切换工作空间')}>
          <Badge s={d.space} />
          <span className="grow">{label(d.space)}</span>
          <Icon i="ChevronsUpDown" n={15} />
        </Btn>
        <nav>
          {list.map((k) => (
            <Btn key={k} t={k} k={d.page === k ? 'chosen' : ''} on={() => go(k)}>
              {k === 'AI 助手' ? <Stars n={19} /> : <Icon i={nav[k]} n={18} />}
              <span className="grow">{k}</span>
              {k === '我的待办' && <em>{tasks().filter((t) => !t.done).length}</em>}
            </Btn>
          ))}
          <h4 className="row">
            最近项目
            <div className="grow" />
            <Btn t="管理我的项目" i="ChevronDown" on={() => go('我的项目', 'me')} />
          </h4>
          {allProjects().map((s) => (
            <Btn key={s} t={label(s)} on={() => home(s)}>
              <Badge s={s} />
              <span className="grow">{label(s)}</span>
            </Btn>
          ))}
        </nav>
        <div className="grow" />
        <nav>
          <Btn
            t="演示控制"
            i="SlidersHorizontal"
            on={() => {
              ui.demo = true
              ui.mobile = false
              draw()
            }}
          >
            <span className="grow">演示控制</span>
            <em>V1</em>
          </Btn>
          <Btn i="Settings" t="账号设置" on={() => go('账号设置', 'me')}>
            <span>账号设置</span>
          </Btn>
        </nav>
        <Btn k="account" t="个人账号" on={() => go('账号设置', 'me')}>
          <span className="avatar">{names[d.user][0]}</span>
          <span className="grow">
            {names[d.user]}
            <small>{['技术负责人', '研发工程师', '测试工程师', '新成员'][d.user]}</small>
          </span>
          <Icon i="ChevronsUpDown" n={15} />
        </Btn>
      </aside>
    </>
  )
}
function Header() {
  const unread = messages().some((m) => !d.readMsgs.includes(m.id) && !d.snooze.includes(m.id))
  return (
    <header className="row">
      <Btn k="expand" t="打开导航" i="PanelLeft" on={sidebar} />
      {!!d.history.length && <Btn t="返回上页" i="ArrowLeft" on={back} />}
      <button className="crumb" onClick={() => home(d.space)}>
        {label(d.space)}
        <Icon i="ChevronRight" n={14} />
      </button>
      <b className="current">{d.page}</b>
      <div className="grow" />
      <Btn k="searchBox" i="Search" t="全局搜索" on={() => pop('全局搜索')}>
        <span className="grow">搜索工作台</span>
        <kbd>Ctrl K</kbd>
      </Btn>
      <Btn k="primary new" i="Plus" t="全局新建" on={() => pop('新建')}>
        <span>新建</span>
      </Btn>
      <div className="divider" />
      <Btn
        i="ListChecks"
        t="任务中心"
        k={d.jobs.some(ongoing) ? 'marked' : ''}
        on={() => pop('任务中心')}
      />
      <Btn i="Bell" t="消息中心" k={unread ? 'marked alert' : ''} on={() => pop('消息中心')} />
      <Btn
        i={d.theme === '浅色' ? 'Moon' : d.theme === '深色' ? 'Sun' : 'Monitor'}
        t="切换主题"
        on={() => {
          d.theme = d.theme === '浅色' ? '深色' : '浅色'
          draw()
        }}
      />
    </header>
  )
}
const variants = ['A', 'B', 'C']
function cycle(delta: number) {
  ui.variant = variants[(variants.indexOf(ui.variant) + 3 + delta) % 3]
  const url = new URL(location.href)
  url.searchParams.set('variant', ui.variant)
  history.replaceState({}, '', url)
  if (!['工作概览', '项目概览'].includes(d.page)) home(d.space)
  draw()
}
function PrototypeSwitcher() {
  if (
    !import.meta.env.DEV ||
    ui.hide ||
    !['工作概览', '项目概览'].includes(d.page) ||
    d.side ||
    ui.modal
  )
    return null
  return (
    <div className="prototype">
      <Btn t="上一布局" i="ChevronLeft" on={() => cycle(-1)} />
      <button
        title="演示控制"
        onClick={() => {
          ui.demo = true
          draw()
        }}
      >
        {ui.variant}　{['双栏概览', '项目看板', '专注处理'][variants.indexOf(ui.variant)]}
      </button>
      <Btn t="下一布局" i="ChevronRight" on={() => cycle(1)} />
      <Btn
        t="隐藏布局条"
        i="X"
        on={() => {
          ui.hide = true
          draw()
        }}
      />
    </div>
  )
}
const scenarios = [
  '早上开始工作',
  '搜索与核对原文',
  '处理交付提醒',
  '跨页面继续工作',
  '跨项目及撤权',
  '服务异常与恢复',
  '反馈定位与回归',
]
function scenario(i: number) {
  changeUser(0, true)
  if (i === 1) {
    home('a')
    pop('全局搜索')
    ui.q = '支付重试'
  }
  if (i === 2) pop('消息中心')
  if (i === 3) {
    open('guide')
    showAI()
  }
  if (i === 4) {
    home('a')
    ask('a', ['mr'], '已经上线了吗？')
  }
  if (i === 5) {
    d.network = '部分失败'
    d.offline = true
    d.brief = ''
  }
  if (i === 6) {
    home('a')
    ask('a', ['req', 'mr'], '遗漏示例 · 请核对支付重试的所有 MR')
  }
  draw('S' + (i + 1) + ' · ' + scenarios[i])
}
function Feedback() {
  const f = d.feedback[ui.review]
  if (!f || !can(f.s)) return <Empty text="暂无可查看的反馈" />
  return (
    <>
      <h3>维护视角 · 脱敏演练</h3>
      <Select
        title="选择反馈"
        v={f.turn.id + ' · ' + (ui.review + 1)}
        items={d.feedback.map((r, i) => r.turn.id + ' · ' + (i + 1))}
        on={(v) => (ui.review = Number(v.split(' · ')[1]) - 1)}
      />
      <p>
        {label(f.s)} / Trace {f.turn.id} / {f.kind} / {f.turn.model}
      </p>
      <p>原回答　{f.turn.answer}</p>
      <p>实际引用　{f.turn.refs.map((x) => x.title + ' ' + x.ver).join('、')}</p>
      <p>
        用户说明　{f.note}　补充证据　{f.ref?.title} {f.ref?.ver}
      </p>
      <Select
        title="问题定位"
        v={f.cause}
        items={['同步', '权限', '召回', '排序', '筛选', '范围', '截断', '推理', '业务规则', '表达']}
        on={(v) => (f.cause = v)}
      />
      {f.stage === 0 ? (
        <Btn
          k="primary"
          on={() => {
            f.stage++
            draw()
          }}
        >
          模拟人工确认问题
        </Btn>
      ) : (
        <>
          {(['caseText', 'before', 'after', 'check'] as const).map((k, i) => (
            <input
              key={k}
              disabled={f.stage === 2}
              placeholder={['脱敏用例与复现条件', '修复前结果', '修复后结果', '退化检查记录'][i]}
              value={f[k]}
              onChange={(e) => {
                f[k] = e.target.value
                draw()
              }}
            />
          ))}
          <Btn
            k="primary"
            disabled={f.stage === 2 || ![f.caseText, f.before, f.after, f.check].every((x) => x.trim())}
            on={() => {
              f.stage = 2
              draw()
            }}
          >
            {f.stage === 2 ? '已记录模拟回归' : '保存模拟对照'}
          </Btn>
        </>
      )}
      <p>仅供原型演练，不写入训练集、知识库或真实缺陷库。</p>
    </>
  )
}
function Demo() {
  const close = () => {
    ui.demo = false
    ui.maint = false
    draw()
  }
  return (
    <div className="demo">
      <Modal title="演示控制 · 合成数据" close={close}>
        {ui.maint ? (
          <Feedback />
        ) : (
          <>
            <div className="row wrap">
              <Select
                title="模拟身份"
                v={roles[d.user]}
                items={roles}
                on={(v) => changeUser(roles.indexOf(v))}
              />
              <Btn k="outline" i="RotateCcw" on={() => changeUser(0, true)}>
                重置样例
              </Btn>
              <Btn
                k="link"
                on={() => {
                  ui.hide = !ui.hide
                  close()
                }}
              >
                {ui.hide ? '显示' : '隐藏'}布局条
              </Btn>
            </div>
            <h3>验收起点 · 选择后重置样例</h3>
            <div className="grid">
              {scenarios.map((v, i) => (
                <Btn key={v} on={() => scenario(i)}>
                  S{i + 1}　{v}
                </Btn>
              ))}
            </div>
            <h3>交付与版本</h3>
            {can('a') && (
              <>
                <small>
                  {report()} / {reason()} / {names[d.owner]} / {d.read === d.rev ? '已读' : '未读'}
                </small>
                <div className="grid">
                  {['新提交', '补齐匹配证据', '撤回批准', '测试失败', '转交负责人'].map((v) => (
                    <Btn
                      key={v}
                      disabled={!live()}
                      on={() => {
                        update(v)
                        close()
                      }}
                    >
                      {v}
                    </Btn>
                  ))}
                  <Btn
                    on={() => {
                      d.gitDone = !d.gitDone
                      close()
                    }}
                  >
                    切换 MR 已处理
                  </Btn>
                </div>
              </>
            )}
            <h3>权限与可用性</h3>
            <div className="grid">
              <Btn
                on={() => {
                  d.revoked = !d.revoked
                  permissions()
                }}
              >
                {d.revoked ? '恢复' : '撤销'}项目 A
              </Btn>
              <Btn
                on={() => {
                  d.limited = !d.limited
                  permissions()
                }}
              >
                {d.limited ? '恢复' : '撤销'}辅助仓库
              </Btn>
              <Select
                title="GitLab 授权"
                v={d.auth}
                items={['已授权', '未绑定', '授权过期']}
                on={(v) => {
                  d.auth = v
                  permissions()
                }}
              />
              <Select
                title="网络状态"
                v={d.network}
                items={['正常', '网络延迟', '部分失败']}
                on={(v) => {
                  d.network = v
                  refresh()
                }}
              />
              <Btn
                on={() => {
                  d.offline = !d.offline
                  refresh()
                }}
              >
                {d.offline ? '恢复模型' : '模拟模型超时'}
              </Btn>
              <Btn
                on={() => {
                  d.jobs
                    .filter((j) => ongoing(j) && j.status !== '待确认')
                    .forEach((j) => stop(j, '中断'))
                  close()
                  pop('任务中心')
                }}
              >
                模拟服务重启
              </Btn>
              <Btn
                disabled={!git()}
                on={() => {
                  job('仓库同步', d.space)
                  close()
                  pop('任务中心')
                }}
              >
                启动后台同步
              </Btn>
              <Btn
                on={() => {
                  d.readMsgs = []
                  d.snooze = []
                  close()
                }}
              >
                恢复未读
              </Btn>
            </div>
            <h3>反馈与诊断</h3>
            <Btn
              k="outline"
              disabled={d.user !== 0}
              on={() => {
                ui.review = 0
                ui.maint = true
                draw()
              }}
            >
              进入维护视角 · {d.feedback.length} 条反馈
            </Btn>
          </>
        )}
      </Modal>
    </div>
  )
}
function Body() {
  switch (d.page) {
    case '我的待办':
      return <Todos />
    case '我的项目':
      return <Projects />
    case '交付任务':
      return <DeliveryList />
    case '完整交付报告':
      return <Report />
    case '原文阅读':
      return <Reader />
    case '版本对比':
      return <Diff />
    case '项目管理':
      return <Manage />
    case '个人资料':
    case '项目资料':
      return <Library />
    case '账号设置':
      return <Settings />
    default:
      return <Home />
  }
}
function App() {
  useSyncExternalStore(subscribe, snapshot)
  const page = d.page === 'AI 助手'
  return (
    <div
      className={
        'app ' +
        (d.theme === '深色'
          ? 'dark'
          : d.theme === '跟随系统' && matchMedia('(prefers-color-scheme: dark)').matches
            ? 'dark'
            : '') +
        (d.small ? ' small' : '') +
        (ui.mobile ? ' mobile' : '') +
        (d.side ? ' withAI' : '')
      }
    >
      {!d.login ? (
        <div className="login">
          <Mark />
          <h1>登录研据</h1>
          <p>选择模拟身份进入工作台</p>
          {roles.map((r, i) => (
            <Btn k="result" key={r} on={() => changeUser(i)}>
              {names[i]} · {r}
            </Btn>
          ))}
        </div>
      ) : (
        <>
          <Sidebar />
          <div className="workspace">
            <Header />
            {(!git() || d.network !== '正常' || d.offline || !full()) && (
              <div className="banner">
                {coverage()} {d.offline ? ' · AI 暂不可用，保留本地检索与交付管理' : ''}{' '}
                <Btn
                  k="link"
                  on={() => {
                    if (!git()) go('账号设置', 'me')
                    else {
                      ui.demo = true
                      draw()
                    }
                  }}
                >
                  {git() ? '检查服务' : '管理授权'}
                </Btn>
              </div>
            )}
            <div className="body">
              {!page && (
                <main>
                  <div className="content" key={d.space + d.page}>
                    <Body />
                  </div>
                </main>
              )}
              {(page || d.side) && <Assistant page={page} />}
            </div>
          </div>
          {!page && !d.side && (
            <Btn k="float" t="打开 AI 助手" on={showAI}>
              <Stars n={25} />
            </Btn>
          )}
          <PrototypeSwitcher />
          {ui.modal && (
            <Modal
              title={ui.modal}
              wide={['全局搜索', '添加参考资料'].includes(ui.modal)}
              drawer={['交付摘要', '消息中心', '任务中心'].includes(ui.modal)}
            >
              <Dialogs />
            </Modal>
          )}
          {ui.modal && !ui.demo && (
            <Btn
              k="demoShortcut"
              i="SlidersHorizontal"
              t="演示控制"
              on={() => {
                ui.demo = true
                draw()
              }}
            />
          )}
          {ui.demo && <Demo />}
          {ui.toast && (
            <div className="toast" role="status">
              {ui.toast}
            </div>
          )}
        </>
      )}
    </div>
  )
}
window.addEventListener('keydown', (e) => {
  if (!d.login || e.isComposing) return
  if (e.key === 'Escape') {
    if (ui.demo) {
      ui.demo = false
      ui.maint = false
      draw()
    } else if (ui.modal || ui.mobile) pop()
    else if (d.side) showAI()
    else if (d.history.length) back()
    return
  }
  if ((e.target as HTMLElement)?.closest('input,textarea,select,[contenteditable]') || ui.demo) return
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    pop('全局搜索')
    return
  }
  if (
    !ui.modal &&
    !d.side &&
    d.page !== 'AI 助手' &&
    import.meta.env.DEV &&
    ['ArrowLeft', 'ArrowRight'].includes(e.key) &&
    !e.altKey
  )
    cycle(e.key === 'ArrowLeft' ? -1 : 1)
})
if (!variants.includes(ui.variant)) ui.variant = 'A'
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => draw())
restoreVisibleState()
createRoot(document.getElementById('root')!).render(<App />)
