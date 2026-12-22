// PROTOTYPE • 数据仅在本标签页存活，用于演练刷新与恢复
export type Space = 'me' | 'a' | 'b' | 'c'
export const spaces: Space[] = ['me', 'a', 'b', 'c']
export const names = ['林澈', '周岚', '许宁', '沈乔']
export const roles = ['甲 · 交付负责人', '乙 · 部分仓库', '丙 · 未绑定', '新账号']
export type Source = {
  id: string
  s: Space
  title: string
  ver: string
  kind: string
  text: string
  repo?: string
  stamp?: number
  deps?: string[]
}
export type Todo = {
  id: string
  s: Space
  title: string
  reason: string
  src: string
  p: number
  due: string
  done?: boolean
  owner?: number
}
export type Turn = {
  q: string
  answer: string
  refs: Source[]
  id: string
  scope: string
  rev: number
  liked?: boolean
  time: string
  cost: number
  model: string
  elapsed?: number
}
export type Chat = {
  s: Space
  id: string
  title: string
  draft: string
  refs: string[]
  strict: boolean
  depth: string
  detail: string
  turns: Turn[]
  fav?: boolean
}
export type Job = {
  id: string
  s: Space
  title: string
  status: string
  start: number
  tries: number
  rev: number
  chat?: string
  turn?: Turn
  doc?: Source
  step?: string
  checked?: boolean
}
export type Route = {
  s: Space
  page: string
  id: string
  filter: string
  scroll: number
  focus: string
  side: boolean
  src?: Source
}
export type Feedback = {
  turn: Turn
  s: Space
  kind: string
  note: string
  ref?: Source
  stage: number
  cause: string
  caseText: string
  before: string
  after: string
  check: string
}
export type Extra = {
  s: Space
  title: string
  refs: string[]
  status: string
  id: string
  reason?: string
}
export const uid = () => Math.random().toString(36).slice(2, 9)
export function blank(s: Space): Chat {
  return {
    id: uid(),
    s,
    title: '新会话',
    refs: [],
    draft: '',
    strict: false,
    depth: '自动',
    detail: '标准',
    turns: [],
  }
}
function init() {
  const b = blank('b')
  b.title = '订单回调如何处理？'
  b.turns = [
    {
      id: 'B102',
      q: b.title,
      answer: '订单中心按订单号去重，重复通知只记录一次。',
      refs: [order],
      scope: '订单中心 · 共享文档',
      rev: 1,
      time: '昨天',
      cost: 0,
      model: '本地模拟',
    },
  ]
  return {
    user: 0,
    login: true,
    theme: '浅色',
    small: false,
    side: false,
    width: 408,
    space: 'me' as Space,
    page: '工作概览',
    id: '',
    filter: '全部',
    history: [] as Route[],
    src: undefined as Source | undefined,
    auth: '已授权',
    revoked: false,
    limited: false,
    offline: false,
    network: '正常',
    owner: 0,
    approved: true,
    match: false,
    failed: false,
    rev: 1,
    head: 1,
    read: 0,
    status: '进行中',
    log: ['林澈 发起核对 · 锁定需求 V3 与 MR 清单'],
    sync: '09:36',
    minute: 40,
    brief: '09:38',
    briefDue: 0,
    period: '今天',
    newEvent: false,
    pin: '',
    chats: [blank('me'), blank('a'), b, blank('c')],
    jobs: [] as Job[],
    feedback: [] as Feedback[],
    extras: [] as Extra[],
    added: [] as Source[],
    todos: [] as Todo[],
    stars: ['a'],
    follows: [] as string[],
    pinned: [] as string[],
    readMsgs: [] as string[],
    snooze: [] as string[],
    recent: ['req', 'order', 'task'],
    hidden: [] as string[],
    members: [] as string[],
    custom: '',
    joined: false,
    model: '内部模型',
    calls: 0,
    failures: 0,
    retries: 0,
    gitDone: false,
    muted: false,
    sort: ['a', 'b'] as Space[],
    lost: false,
  }
}
const order: Source = {
  id: 'order',
  s: 'b',
  kind: '文档',
  title: '支付重试接入手册',
  ver: 'V2',
  text: '订单中心按订单号去重，重复通知只记录一次。订单服务不主动重试扣款。',
}
const key = 'PROTOTYPE-yanju-v1.4'
function restore(): ReturnType<typeof init> {
  try {
    const raw = sessionStorage.getItem(key)
    if (raw) return JSON.parse(raw)
  } catch {}
  return init()
}
export let d = restore()
export const ui = {
  modal: '',
  item: '',
  text: '',
  note: '',
  sel: [] as string[],
  target: 'me' as Space,
  tab: '',
  q: '',
  type: '',
  prio: 2,
  due: '今天',
  toast: '',
  demo: false,
  mobile: false,
  variant: new URLSearchParams(location.search).get('variant') || 'A',
  hide: false,
  review: 0,
  stamp: 0,
  project: '全部项目',
  source: '全部来源',
  level: '全部优先级',
  view: '全部',
  active: '',
  maint: false,
  archive: '',
  jobTime: 0,
}
let version = 0,
  listener = () => {},
  timer = 0
export const subscribe = (fn: () => void) => {
  listener = fn
  return () => {
    listener = () => {}
  }
}
export const snapshot = () => version
export function draw(msg = '') {
  if (msg) {
    ui.toast = msg
    clearTimeout(timer)
    timer = window.setTimeout(() => {
      ui.toast = ''
      draw()
    }, 3000)
  }
  try {
    if (d.login) sessionStorage.setItem(key, JSON.stringify(d))
    else sessionStorage.removeItem(key)
  } catch {}
  version++
  listener()
}
export const label = (s: Space) =>
  ({ me: '个人空间', a: '支付中心', b: '订单中心', c: d.custom || '新项目' })[s]
export const now = () =>
  String(9 + Math.floor(d.minute / 60)).padStart(2, '0') + ':' + String(d.minute % 60).padStart(2, '0')
export const can = (s: Space) =>
  s === 'me' ||
  (s === 'c' ? !!d.custom : (d.user !== 3 || d.joined) && (s === 'a' ? !d.revoked : d.user === 0))
export const git = () => d.auth === '已授权'
export const full = () => git() && !d.limited && d.user !== 1
export const live = () => d.status === '进行中'
export const ok = () => d.match && d.approved && !d.failed
export const sha = () => (d.head === 1 ? 'a8f3c21' : 'b5c89' + String(d.head).padStart(2, '0'))
export const testState = () => (d.failed ? '测试失败' : d.match ? '测试通过' : '待补充测试')
export const reason = () =>
  !live() ? d.status : !full() ? '待核实' : !d.approved ? '待批准' : ok() ? '待负责人确认' : testState()
export const report = () => 'R' + (11 + d.rev)
export const chatSpace = () => (d.pin || d.space) as Space
export const chat = (s = chatSpace()) => d.chats.find((c) => c.s === s)!
export const ongoing = (j: Job) => ['排队中', '处理中', '待确认'].includes(j.status)
export const running = (c = chat()) => d.jobs.find((j) => j.chat === c.id && ongoing(j))
export const allProjects = () => [...new Set<Space>([...d.sort, 'a', 'b', 'c'])].filter(can)
export function sources(): Source[] {
  const a: Source[] = [
    {
      id: 'req',
      s: 'a',
      title: '支付重试机制优化',
      kind: '需求',
      ver: 'V3',
      text:
        '支付回调失败后最多重试 3 次，每次间隔 30 秒。同一支付单只允许扣款一次。需求' +
        (d.approved ? '已批准。' : '批准已撤回，待重新核实。'),
      stamp: d.rev,
    },
    {
      id: 'mr',
      s: 'a',
      title: '支付重试策略调整 · !128',
      kind: 'GitLab',
      repo: 'payment-service',
      ver: sha(),
      text:
        '已合并至 main。回调超时按 30 秒间隔重试，增加幂等校验。当前提交 ' +
        sha() +
        '，' +
        testState() +
        '。旧版 76cd310 测试通过，不能复用。',
      stamp: d.rev,
    },
    {
      id: 'front',
      s: 'a',
      title: '支付重试状态展示 · !64',
      kind: 'GitLab',
      repo: 'checkout-web',
      ver: 'e63c102',
      text: '已合并至 main。收银台新增重试状态与重复提交保护。单仓测试通过。',
    },
    {
      id: 'test',
      s: 'a',
      title: '支付重试联调记录',
      kind: 'GitLab',
      repo: 'integration',
      ver: d.match || d.failed ? sha() : '76cd310',
      text:
        '运行组合 ' +
        (d.match || d.failed ? sha() : '76cd310') +
        ' + e63c102，联调' +
        (d.failed ? '失败。' : '通过。') +
        ' 不包含生产发布记录。',
      stamp: d.rev,
    },
    {
      id: 'task',
      s: 'a',
      title: '支付重试机制优化',
      kind: '交付',
      ver: report(),
      text:
        '正式状态为' + d.status + '。负责人为' + names[d.owner] + '。' + reason() + '。生产部署未知。',
      stamp: d.rev,
    },
    {
      id: 'guide',
      s: 'a',
      title: '支付重试接入手册',
      kind: '文档',
      ver: 'V3',
      text: '支付中心回调采用固定间隔重试。最多 3 次，每次间隔 30 秒。接入方需要以支付单号作为幂等键。',
    },
    {
      id: 'api',
      s: 'a',
      title: '支付回调接口说明',
      kind: '文档',
      ver: 'V2',
      text: '接口 POST /payments/notify 按支付单号去重，重复回调返回已受理。',
    },
    {
      id: 'my',
      s: 'me',
      title: '支付重试接入手册',
      kind: '文档',
      ver: 'V4',
      text: '个人修订提议将重试次数调整为 7 次。尚未共享，不能作为正式批准依据。',
    },
    {
      id: 'note',
      s: 'me',
      title: '发布值班清单',
      kind: '文档',
      ver: 'V1',
      text: '值班研发在发布前核对变更单与回滚方案，发布后观察错误率。',
    },
    order,
    {
      id: 'issue',
      s: 'b',
      title: '订单超时自动关闭 · #342',
      kind: 'GitLab',
      repo: 'order-service',
      ver: 'Issue',
      text: '订单超过 30 分钟未支付后关闭。已指派给林澈，待核实边界。',
    },
    {
      id: 'mr2',
      s: 'b',
      title: '订单状态流转优化 · !86',
      kind: 'GitLab',
      repo: 'order-service',
      ver: 'f83ca30',
      text: '请求林澈审阅。已补充关闭订单后的状态校验，等待审核。',
    },
    {
      id: 'btask',
      s: 'b',
      title: '订单取消流程优化',
      kind: '交付',
      ver: 'R07',
      text: '负责人周岚。进行中，等待产品确认取消窗口。',
    },
    ...d.added,
  ]
  return a.filter(
    (x) =>
      can(x.s) &&
      (!x.repo || (git() && (x.s !== 'a' || x.id === 'mr' || full()))) &&
      (x.id !== 'my' || d.user === 0) &&
      (x.id !== 'note' || d.user !== 3) &&
      (!x.deps ||
        x.deps.every((id) =>
          a.some((y) => y.id === id && can(y.s) && (!y.repo || (git() && (y.id === 'mr' || full())))),
        )),
  )
}
export const source = (id: string) => sources().find((x) => x.id === id)
export function tasks(): Todo[] {
  const base: Todo[] = [
    {
      id: 'task',
      s: 'a',
      title: '核对支付重试机制交付报告',
      reason: reason() + '，你是当前交付负责人。需本人阅读完整报告。',
      src: '内部交付',
      p: 0,
      due: '今天 11:00',
      done: !live(),
      owner: d.owner,
    },
    {
      id: 'mr2',
      s: 'b',
      title: '审阅订单状态流转优化 MR !86',
      reason: 'GitLab 请求你审阅代码，合并窗口临近。',
      src: 'GitLab MR',
      p: 1,
      due: '今天 14:00',
      done: d.gitDone,
      owner: 0,
    },
    {
      id: 'manual',
      s: 'a',
      title: '补充支付回调接口文档',
      reason: '个人计划，需补充幂等键示例。',
      src: '手动',
      p: 1,
      due: '昨天',
      owner: 0,
    },
    {
      id: 'issue',
      s: 'b',
      title: '排查订单超时自动关闭问题 #342',
      reason: 'GitLab 已指派给你，需要复现关闭时点。',
      src: 'GitLab Issue',
      p: 2,
      due: '明天',
      owner: 0,
    },
    {
      id: 'plan',
      s: 'me',
      title: '整理本周技术分享提纲',
      reason: '个人计划，无截止时间。',
      src: '手动',
      p: 3,
      due: '',
      owner: 0,
    },
    {
      id: 'prev',
      s: 'me',
      title: '更新发布值班清单',
      reason: '已手动完成',
      src: '手动',
      p: 2,
      due: '昨天',
      done: true,
      owner: 0,
    },
    {
      id: 'local',
      s: 'me',
      title: '核对发布值班手册',
      reason: '个人计划',
      src: '手动',
      p: 2,
      due: '今天',
      owner: d.user === 1 || d.user === 2 ? d.user : -1,
    },
  ]
  return [...d.todos, ...base.filter((t) => !d.todos.some((x) => x.id === t.id))]
    .filter(
      (t) =>
        can(t.s) &&
        (t.owner == null || t.owner === d.user) &&
        (!t.src.startsWith('Git') || !!source(t.id)),
    )
    .sort((a, b) => Number(d.pinned.includes(b.id)) - Number(d.pinned.includes(a.id)) || a.p - b.p)
}
export function toggle(arr: string[], id: string) {
  arr.includes(id) ? arr.splice(arr.indexOf(id), 1) : arr.push(id)
  draw()
}
export function pop(modal = '', item = '', target = d.space) {
  Object.assign(ui, {
    modal,
    item,
    target,
    text: '',
    note: '',
    sel: [],
    q: '',
    tab: '推荐',
    type: '遗漏',
    due: '今天',
    prio: 2,
    mobile: false,
    view: '全部',
    stamp: d.rev,
  })
  draw()
}
export function go(page: string, s = d.space, id = '', filter = '全部', src?: Source) {
  if (!can(s)) return draw('无权进入此空间')
  const main = document.querySelector('main')
  d.history.push({
    s: d.space,
    page: d.page,
    id: d.id,
    filter: d.filter,
    side: d.side,
    scroll: main?.scrollTop || 0,
    focus: (document.activeElement as HTMLElement)?.innerText || '',
    src: d.src,
  })
  d.history = d.history.slice(-25)
  if (s !== 'me') d.sort = [s, ...d.sort.filter((x) => x !== s)]
  Object.assign(d, { space: s, page, id, filter, src })
  if (page === 'AI 助手' || innerWidth < 900) d.side = false
  if (page === '我的待办')
    Object.assign(ui, { level: '全部优先级', source: '全部来源', project: '全部项目' })
  if (main) main.scrollTop = 0
  pop()
}
export function home(s: Space) {
  go(s === 'me' ? '工作概览' : '项目概览', s)
}
export function back() {
  const r = d.history.pop()
  if (!r || !can(r.s)) return home(d.space)
  Object.assign(d, { space: r.s, page: r.page, id: r.id, filter: r.filter, side: r.side, src: r.src })
  pop()
  requestAnimationFrame(() => {
    const main = document.querySelector('main')
    if (main) {
      main.scrollTop = r.scroll
      Array.from(main.querySelectorAll('button'))
        .find((x) => r.focus && x.innerText === r.focus)
        ?.focus({ preventScroll: true })
    }
  })
}
// A restored route uses the same visibility rules as search and preview.
export function restoreVisibleState() {
  const visible = (s: Space, id: string) => can(s) && (!id || source(id)?.s === s)
  if (!visible(d.space, d.id) || (d.pin && !can(d.pin as Space))) return permissions()
  d.history = d.history.filter((r) => visible(r.s, r.id))
  d.recent = d.recent.filter((id) => !!source(id))
  for (const c of d.chats) {
    if (
      c.refs.some((id) => !visible(c.s, id)) ||
      c.turns.some((t) => t.refs.some((x) => !visible(c.s, x.id)))
    ) {
      return permissions()
    }
  }
  draw()
}
export function open(id: string, snapshot?: Source) {
  const x = source(id)
  if (!x) return draw('资料不可用，请重新选择')
  d.recent = [id, ...d.recent.filter((v) => v !== id)].slice(0, 6)
  if (id === 'task' && !snapshot) {
    pop('交付摘要', id, 'a')
    return
  }
  go('原文阅读', x.s, id, '全部', snapshot || x)
}
export function fresh(s = d.space) {
  const c = blank(s)
  c.detail = chat(s).detail
  d.chats.unshift(c)
  return c
}
export function ask(s = d.space, refs: string[] = [], q = '', create = false) {
  if (!can(s) || refs.some((id) => source(id)?.s !== s)) return draw('无法跨空间添加，请重新选择')
  if (d.pin && s !== d.pin) return draw('请先取消固定会话，再切换提问空间')
  if (d.space !== s) home(s)
  const c = create ? fresh(s) : chat(s)
  if (c.strict && refs.some((id) => !c.refs.includes(id)) && !create)
    return draw('当前仅限已选资料，请先切至优先模式')
  c.refs = [...new Set([...c.refs, ...refs])]
  if (q && !c.draft) c.draft = q
  d.side = d.page !== 'AI 助手'
  pop()
  requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus())
}
export function changeUser(user = 0, reset = false) {
  const old = d
  d = init()
  d.user = user
  d.theme = old.theme
  if (!reset) {
    const { owner, status, match, failed, approved, head, rev, log, extras, added, members } = old
    Object.assign(d, {
      owner,
      status,
      match,
      failed,
      approved,
      head,
      rev,
      log,
      extras,
      members,
      added: added.filter((x) => x.s === 'a' || x.s === 'b'),
    })
  }
  if (user !== 0) {
    d.chats = spaces.map(blank)
    d.recent = []
    d.stars = []
  }
  if (user >= 2) d.auth = '未绑定'
  ui.demo = false
  ui.maint = false
  ui.archive = ''
  ui.toast = ''
  pop(user === 3 ? '欢迎使用研据' : '')
}
export function permissions() {
  d.history = []
  d.pin = ''
  d.read = 0
  d.lost = true
  d.recent = d.recent.filter((x) => source(x))
  d.src = undefined
  // Keep unrelated sessions. A private overview can contain derived GitLab or cross-project facts.
  const affected = (s: Space) => s === 'me' || s === 'a' || !can(s) || (!git() && s === 'b')
  d.chats = d.chats.filter((c) => !affected(c.s))
  for (const s of spaces) if (!chat(s)) d.chats.push(blank(s))
  d.jobs = d.jobs.filter((j) => !affected(j.s))
  d.feedback = d.feedback.filter((f) => !affected(f.s))
  d.calls = d.jobs.filter((j) => j.chat).length
  d.failures = d.jobs.filter((j) => j.status === '已超时').length
  d.retries = d.jobs.reduce((n, j) => n + j.tries, 0)
  d.follows = d.follows.filter((id) => source(id) || allProjects().includes(id as Space))
  d.snooze = d.snooze.filter((id) => source(id))
  d.readMsgs = d.readMsgs.filter((id) => source(id))
  d.brief = ''
  d.briefDue = Date.now() + 1500
  d.page = can(d.space) && d.space !== 'me' ? '项目概览' : '工作概览'
  if (!can(d.space)) d.space = 'me'
  d.id = ''
  ui.maint = false
  ui.archive = ''
  ui.toast = ''
  ui.demo = false
  ui.project = '全部项目'
  pop()
  draw('已重新验权，旧预览与会话上下文已清除')
}
export function refresh() {
  d.minute++
  d.brief = ''
  d.briefDue = Date.now() + 1400
  if (git() && d.network === '正常') d.sync = now()
  draw('已按当前权限更新事实')
}
export function update(action: string) {
  if (!live()) return draw('已归档，保留终态报告')
  if (action === '新提交') {
    d.head++
    d.match = false
    d.failed = false
  }
  if (action === '补齐匹配证据') {
    d.match = true
    d.failed = false
    d.approved = true
  }
  if (action === '测试失败') {
    d.failed = true
    d.match = false
  }
  if (action === '撤回批准') d.approved = false
  if (action === '转交负责人') d.owner = d.owner === 0 ? 1 : 0
  if (action === '新提交' && d.owner === d.user) {
    const prior = tasks().find((t) => t.id === 'task')
    if (prior)
      d.todos.push({
        ...prior,
        src: '手动归档',
        id: uid(),
        title: prior.title + ' · ' + report(),
        reason: '原报告已被新版替代，需重新核对。',
        done: true,
      })
  }
  d.rev++
  d.read = 0
  d.newEvent = true
  d.log.unshift(action + ' · ' + report() + ' · 负责人 ' + names[d.owner])
  d.readMsgs = d.readMsgs.filter((x) => x !== 'task')
  refresh()
  draw('报告已更新，旧阅读资格失效')
}
export function job(title: string, s: Space, more: Partial<Job> = {}) {
  const j: Job = {
    s,
    title,
    id: uid(),
    status: '排队中',
    tries: 0,
    rev: d.rev,
    start: Date.now(),
    ...more,
  }
  d.jobs.unshift(j)
  draw()
  return j
}
export function retry(j: Job) {
  if (j.tries >= 2 || ongoing(j)) return
  if (j.chat && d.jobs.some((k) => k.chat === j.chat && ongoing(k))) return draw('请等当前分析结束')
  if (j.s === 'a' && j.rev !== d.rev) return draw('证据已变更，请返回业务页重新核对')
  j.tries++
  d.retries++
  j.start = Date.now()
  j.step = ''
  j.status = j.title === '深度分析' && !j.checked ? '待确认' : '排队中'
  draw()
}
export function stop(j: Job, status = '已取消') {
  j.status = status
  draw(status)
}
setInterval(() => {
  if (!d.login) return
  if (d.briefDue && d.briefDue < Date.now()) {
    d.briefDue = 0
    d.brief = d.offline ? '' : now()
    draw()
  }
  for (const j of d.jobs.filter(ongoing)) {
    if (j.status === '待确认') continue
    const elapsed = Date.now() - j.start
    j.status = elapsed < 550 ? '排队中' : '处理中'
    const duration = j.chat ? (j.title === '深度分析' ? 12500 : 2600) : 4200
    j.step =
      elapsed < 550
        ? '等待执行'
        : elapsed < duration * 0.4
          ? '检查权限与版本'
          : elapsed < duration * 0.7
            ? j.doc
              ? '解析文档'
              : '核对可见资料'
            : j.chat
              ? '整理结论'
              : '汇总结果'
    if (elapsed >= duration) {
      if (j.s === 'a' && j.rev !== d.rev) j.status = '证据已变更'
      else if (j.chat && d.offline) {
        j.status = '已超时'
        d.failures++
      } else if (!j.chat && !j.doc && d.network !== '正常')
        j.status = d.network === '部分失败' ? '部分成功' : '失败'
      else {
        j.status = '已完成'
        if (j.turn) {
          j.turn.elapsed = elapsed
          d.chats.find((c) => c.id === j.chat)?.turns.push(j.turn)
        } else if (j.doc) {
          if (!source(j.doc.id)) d.added.unshift(j.doc)
        } else {
          d.minute++
          d.sync = now()
          d.newEvent = true
        }
      }
    }
    draw()
  }
}, 240)
