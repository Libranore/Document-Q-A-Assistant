import { useEffect, useRef } from 'react'
import {
  d,
  ui,
  Source,
  Turn,
  Chat,
  chat,
  uid,
  source,
  sources,
  label,
  ask,
  fresh,
  draw,
  pop,
  toggle,
  running,
  job,
  stop,
  retry,
  open,
  go,
  back,
  now,
  tasks,
  names,
} from './state'
import { Icon, Btn, Select, Stars, Line, Field, Empty } from './ui'
const modes = ['优先使用所选资料', '仅使用所选资料']
export function context() {
  return source(d.id) || source(ui.modal === '交付摘要' ? 'task' : '')
}
function answer(c: Chat, q: string): Turn {
  const chosen = c.refs.map(source).filter((x): x is Source => !!x && x.s === c.s)
  const strict = c.strict
  const pool = strict ? chosen : sources().filter((x) => x.s === c.s)
  const get = (id: string) => pool.find((x) => x.id === id)
  const req = get('req'),
    mr = get('mr'),
    test = get('test'),
    front = get('front'),
    task = get('task')
  let refs: Source[] = [],
    text = ''
  const docs = chosen.length ? chosen : pool.filter((x) => x.kind === '文档')
  const missing = /遗漏示例/.test(q)
  const detail = /简洁|简短/.test(q) ? '简洁' : /详细|展开/.test(q) ? '详细' : c.detail
  if (strict && !chosen.length) text = '请先选择资料。'
  else if ((c.s === 'a' && q.includes('订单中心')) || (c.s === 'b' && q.includes('支付中心')))
    text = '当前会话仅限' + label(c.s) + '。请切换空间后再查询其他项目。'
  else if (/V[12]\b/i.test(q) && !pool.some((x) => q.includes(x.ver)))
    text = '当前范围没有指定版本，无法替换成其他版本作答。请重新选择资料。'
  else if (/批准交付|帮我部署|直接合并|自动确认/.test(q))
    text = '该操作需要负责人在业务页面核验并手动确认。'
  else if (/简报/.test(q) && c.s === 'me' && !strict) {
    text =
      '个人简报 · ' +
      d.period +
      '\n' +
      (tasks()
        .filter((t) => !t.done)
        .map((t) => t.title + ' · ' + t.reason)
        .join('\n') || '暂无未结事项。') +
      '\n跨项目仅汇总本人待办。查证交付请进入对应项目。'
  } else if (c.s === 'b' && /风险|交付/.test(q) && get('btask')) {
    refs = [get('btask')!]
    text = refs[0].text + ' 需先核对产品决定。部署情况未知。'
  } else if (c.s === 'a' && !/手册|间隔|几次|多少次/.test(q) && (req || mr || task || front || test)) {
    refs = [req, mr, ...(missing ? [] : [front, test, task])].filter((x): x is Source => !!x)
    const verdict = mr && test && front && test.ver === mr.ver && !d.failed
    text =
      (mr ? '已找到合并记录。' : '当前依据不足以核实合并。') +
      (missing
        ? ''
        : mr && (!test || test.ver !== mr.ver)
          ? '最新提交缺少匹配的测试记录。'
          : test && d.failed
            ? '联调测试失败。'
            : verdict
              ? '联调记录与当前提交匹配。'
              : '测试情况待核实。') +
      '生产部署情况未知。'
    if (!missing)
      text +=
        '\n' +
        [
          req ? '需求 V3 · ' + (d.approved ? '已批准' : '待批准') : '需求批准未知',
          mr ? '支付服务 · ' + mr.ver : '',
          front ? '收银台 · ' + front.ver : '',
          task ? '交付 · ' + d.status : '负责人确认未知',
        ]
          .filter(Boolean)
          .join('  /  ')
    if (detail !== '简洁')
      text +=
        '\n下一步　' +
        (strict
          ? '缺少部署依据。如需补查，请主动切换至优先模式。'
          : '核对发布单与生产部署记录，合并不能证明已上线。')
    if (detail === '详细' && mr && test)
      text +=
        '\n版本核对　测试对象 ' + test.ver + '，当前提交 ' + mr.ver + '。旧版通过记录不能用于新提交。'
  } else {
    refs = docs.slice(0, detail === '简洁' ? 1 : 3)
    if (/间隔|几次|多少次|手册/.test(q) && !strict && !chosen.length) {
      const guide = get('guide') || get('order') || get('my')
      if (guide) refs = [guide, ...refs.filter((x) => x.id !== guide.id)].slice(0, 2)
    }
    text = refs.map((x) => x.text).join('\n') || '当前可见范围没有可核实的依据，请添加资料。'
    if (/上线|部署|交付/.test(q)) text += '\n没有可验证的生产部署依据，是否上线未知。'
  }
  if (d.network !== '正常' && refs.some((x) => x.repo))
    text += '\n来源覆盖不完整，仅核对至 ' + d.sync + '。'
  return {
    q,
    id: uid(),
    answer: text,
    refs,
    rev: d.rev,
    scope: label(c.s) + ' · ' + modes[+strict] + ' · ' + c.depth + ' / ' + detail,
    time: now(),
    cost: Date.now(),
    model: d.model,
  }
}
function send(c: Chat, q = c.draft) {
  if (d.offline) return draw('模型暂不可用，可继续搜索原文')
  if (!q.trim() || running(c)) return
  if (c.strict && !c.refs.length) return draw('请先添加资料')
  if (
    c.s === 'a' &&
    c.turns.some((t) => t.rev !== d.rev) &&
    c.refs.length &&
    !confirm('资料或交付状态已变化。按最新可见版本继续？')
  )
    return
  if (c.title === '新会话') c.title = q.slice(0, 24)
  const turn = answer(c, q)
  c.draft = ''
  d.calls++
  const deep = c.depth === '深度'
  const j = job(deep ? '深度分析' : '快速问答', c.s, {
    chat: c.id,
    turn,
    status: deep ? '待确认' : '排队中',
  })
  if (deep) pop('确认深度分析', j.id, c.s)
}
export function selectChat(c: Chat) {
  d.chats = [c, ...d.chats.filter((k) => k !== c)]
  d.pin = ''
  go('AI 助手', c.s)
}
function TurnView({ t, c }: { t: Turn; c: Chat }) {
  return (
    <div className="turn">
      <div className="bubble">{t.q}</div>
      <div className="row blue">
        <Stars /> <b>研据 AI</b> <small>{t.time}</small>
      </div>
      <small>{t.scope}</small>
      {c.s === 'a' && t.rev !== d.rev && (
        <div className="warning">证据已变化 · 以下为历史回答，请重新核对</div>
      )}
      <p className="prose">{t.answer}</p>
      {!!t.refs.length && (
        <details open>
          <summary>实际引用 · {t.refs.length}</summary>
          {t.refs.map((x, i) => (
            <button key={x.id} className="cite" onClick={() => open(x.id, x)}>
              [{i + 1}] {x.title} · {x.ver}
              <Icon i="ArrowUpRight" n={13} />
            </button>
          ))}
        </details>
      )}
      <div className="row actions wrap">
        <Btn i="RotateCw" t="重新生成" on={() => send(c, t.q)} />
        <Btn
          k={t.liked ? 'blue' : ''}
          i="ThumbsUp"
          t="点赞"
          on={() => {
            t.liked = !t.liked
            draw('已记录评价')
          }}
        />
        <Btn i="ThumbsDown" t="反馈纠错" on={() => pop('反馈纠错', t.id, c.s)} />
        <Btn i="Activity" t="查看 Trace" on={() => pop('回答 Trace', t.id, c.s)} />
        {c.s !== 'me' && !!t.refs.length && (
          <Btn
            i="BookPlus"
            t="沉淀为团队知识"
            on={() => {
              pop('团队知识草稿', t.id, c.s)
              ui.text = t.q
              ui.note = t.answer
              draw()
            }}
          />
        )}
      </div>
    </div>
  )
}
export function Assistant({ page = false }: { page?: boolean }) {
  const c = chat(),
    j = running(c),
    x = context(),
    same = c.s === d.space,
    el = useRef<HTMLDivElement>(null)
  const last = d.jobs.find((k) => k.chat === c.id)
  useEffect(() => {
    if (el.current) {
      const last = el.current.querySelector<HTMLElement>('.turn:last-child')
      if (last && !j) last.scrollIntoView({ block: 'start' })
      else el.current.scrollTop = el.current.scrollHeight
    }
  }, [c.id, c.turns.length, j?.step, page])
  const suggestions =
    c.s === 'a'
      ? ['已经上线了吗？', '为什么还不能确认交付？', '对比需求、测试与当前代码']
      : c.s === 'b'
        ? ['订单回调如何处理？', '有哪些交付风险？']
        : ['总结我的个人手册', '解释今日简报与下一步']
  return (
    <aside className={'assistant ' + (page ? 'independent' : '')} style={page ? {} : { width: d.width }}>
      {!page && (
        <div
          className="drag"
          onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              d.width = Math.max(350, Math.min(innerWidth * 0.55, innerWidth - e.clientX))
              draw()
            }
          }}
        />
      )}
      <div className="row aiHead">
        <Stars n={21} />
        <h2 className="grow">AI 助手</h2>
        <Btn
          i="Plus"
          t="新建会话"
          on={() => {
            d.pin = ''
            fresh()
            draw()
          }}
        />
        <Btn i="History" t="历史会话" on={() => pop('历史会话', '', c.s)} />
        <Btn
          i={d.pin ? 'PinOff' : 'Pin'}
          t={d.pin ? '取消固定' : '固定会话'}
          k={d.pin ? 'blue' : ''}
          on={() => {
            d.pin = d.pin ? '' : c.s
            draw(d.pin ? '已固定在' + label(c.s) : '会话随空间切换')
          }}
        />
        <Btn
          i={page ? 'Minimize2' : 'Maximize2'}
          t={page ? '返回侧栏' : '独立会话页'}
          on={() => {
            if (page) {
              back()
              d.side = true
              draw()
            } else go('AI 助手')
          }}
        />
        <Btn
          i="X"
          t="收起助手"
          on={() => {
            if (page) back()
            d.side = false
            draw()
          }}
        />
      </div>
      <div className="scope row wrap">
        <Icon i="LockKeyhole" n={13} />
        {d.pin ? '已固定 · ' : ''}
        {label(c.s)} · 私人 <span className="grow" />
        <Btn t="会话摘要" i="NotebookText" on={() => pop('会话摘要')} />
      </div>
      {!same ? (
        <div className="warning">
          正在浏览{label(d.space)}，不会带入当前页面。
          <Btn
            k="link"
            on={() => {
              d.pin = ''
              fresh()
              draw()
            }}
          >
            在此新开会话
          </Btn>
        </div>
      ) : (
        x &&
        !c.refs.includes(x.id) && (
          <div className="hint">
            当前页面 · {x.title} {x.ver}
            <div className="row wrap">
              <Btn k="link" on={() => ask(c.s, [x.id])}>
                加入当前页面
              </Btn>
              <Btn k="link" on={() => ask(c.s, [x.id], '对比当前资料与已有依据')}>
                对比
              </Btn>
              <Btn k="link" on={() => ask(c.s, [x.id], '', true)}>
                新开会话
              </Btn>
            </div>
          </div>
        )
      )}
      <div className="conversation" ref={el}>
        <div className="reading">
          {!c.turns.length && !j && (
            <div className="starter">
              <Stars n={34} />
              <h2>想核对什么？</h2>
              <p>从{label(c.s)}的可见资料中查找依据</p>
              {suggestions.map((q) => (
                <Btn k="outline" key={q} on={() => send(c, q)}>
                  {q}
                </Btn>
              ))}
            </div>
          )}
          {c.turns.map((t) => (
            <TurnView key={t.id} t={t} c={c} />
          ))}
          {j && (
            <div className="turn">
              <div className="bubble">{j.turn?.q}</div>
              <p className="row blue">
                <Stars /> {j.status} · {j.step}
              </p>
              {j.step === '整理结论' && j.turn && !d.offline && (j.s !== 'a' || j.rev === d.rev) && (
                <p className="prose">
                  {j.turn.answer.slice(
                    0,
                    Math.ceil(
                      j.turn.answer.length *
                        Math.max(
                          0,
                          ((Date.now() - j.start) / (j.title === '深度分析' ? 12500 : 2600) - 0.7) / 0.3,
                        ),
                    ),
                  )}
                </p>
              )}
              {j.status === '待确认' && (
                <Btn k="link" on={() => pop('确认深度分析', j.id, j.s)}>
                  核对范围
                </Btn>
              )}
              <Btn i="Square" on={() => stop(j)}>
                停止
              </Btn>
            </div>
          )}
          {last && !j && last.status !== '已完成' && (
            <div className="warning">
              {last.status} ·{' '}
              {last.rev !== d.rev && last.s === 'a' ? '请按当前版本重新提问' : '可重新核对后继续'}{' '}
              <Btn
                on={() => {
                  c.draft = last.turn!.q
                  draw()
                }}
              >
                恢复问题
              </Btn>
              <Btn disabled={last.tries >= 2} on={() => retry(last)}>
                重试
              </Btn>
            </div>
          )}
        </div>
      </div>
      <div className="composeWrap">
        <div className="reading">
          {d.offline && (
            <div className="warning">
              模型超时 · 已保留草稿 <Btn on={() => pop('全局搜索')}>普通检索</Btn>
            </div>
          )}
          {c.strict && !c.refs.length && <small>仅选模式范围为空，切换到优先模式可重新选择。</small>}
          <div className="row wrap">
            {c.refs.map(source).map(
              (r) =>
                r && (
                  <button key={r.id} className="chip" onClick={() => toggle(c.refs, r.id)}>
                    {r.title} {r.ver}
                    <Icon i="X" n={13} />
                  </button>
                ),
            )}
          </div>
          <div className="composer">
            <div className="row wrap">
              <Btn
                i="Paperclip"
                t="添加参考资料"
                on={() => {
                  pop('添加参考资料', '', c.s)
                  ui.sel = [...c.refs]
                  draw()
                }}
              >
                添加参考资料
              </Btn>
              <Select
                title="参考范围"
                v={modes[+c.strict]}
                items={modes}
                on={(v) => {
                  if (!c.refs.length && v === modes[1]) return draw('请先选取参考资料')
                  c.strict = v === modes[1]
                }}
              />
            </div>
            <textarea
              value={c.draft}
              aria-label="输入问题"
              placeholder={j ? '分析中，可先写下一个问题…' : '输入问题，按 Enter 发送…'}
              onChange={(e) => {
                c.draft = e.target.value
                draw()
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  send(c)
                }
              }}
            />
            <div className="row">
              <Select
                title="调查深度"
                v={c.depth}
                items={['自动', '快速', '深度']}
                on={(v) => (c.depth = v)}
              />
              <Select
                title="回答详略"
                v={c.detail}
                items={['简洁', '标准', '详细']}
                on={(v) => (c.detail = v)}
              />
              <div className="grow" />
              <Btn
                i="ArrowUp"
                t="发送"
                k="primary"
                disabled={!c.draft.trim() || !!j || d.offline}
                on={() => send(c)}
              />
            </div>
          </div>
          <small className="disclaimer">本地模拟 · 请核对引用版本与正式报告</small>
        </div>
      </div>
    </aside>
  )
}
export function ChatDialogs() {
  const c = chat(),
    m = ui.modal,
    t = c.turns.find((x) => x.id === ui.item),
    j = d.jobs.find((x) => x.id === ui.item)
  if (m === '历史会话')
    return (
      <>
        <Field hint="搜索私人会话" field="q" />
        {d.chats
          .filter((a) => a.s === c.s && a.title.includes(ui.q))
          .sort((a, b) => Number(b.fav) - Number(a.fav))
          .map((a) => (
            <div className="line" key={a.id}>
              <Btn k="grow left" on={() => selectChat(a)}>
                {a.title}
              </Btn>
              <Btn
                t="收藏"
                i="Star"
                k={a.fav ? 'gold' : ''}
                on={() => {
                  a.fav = !a.fav
                  draw()
                }}
              />
              <Btn
                t="重命名"
                i="Pencil"
                on={() => {
                  pop('重命名会话', a.id)
                  ui.text = a.title
                  draw()
                }}
              />
              <Btn t="删除会话" i="Trash2" on={() => pop('删除会话', a.id)} />
            </div>
          ))}
      </>
    )
  if (m === '重命名会话' || m === '删除会话')
    return (
      <>
        {m === '重命名会话' ? (
          <Field hint="会话名称" />
        ) : (
          <p>确定删除会话及关联摘要、分析任务和草稿？该操作无法撤回。</p>
        )}
        <Btn
          k="primary"
          on={() => {
            const a = d.chats.find((x) => x.id === ui.item)!
            if (m === '删除会话') {
              d.chats = d.chats.filter((v) => v !== a)
              d.jobs = d.jobs.filter((k) => k.chat !== a.id)
              d.feedback = d.feedback.filter(
                (f) => !a.turns.includes(f.turn) && !a.turns.some((v) => v.id === f.turn.id),
              )
              if (!chat(a.s)) fresh(a.s)
            } else if (ui.text.trim()) a.title = ui.text
            else return
            pop('历史会话')
          }}
        >
          确认{m.slice(0, -2)}
        </Btn>
      </>
    )
  if (m === '会话摘要')
    return (
      <>
        <h3>{c.title}</h3>
        <p>
          {label(c.s)} · {modes[+c.strict]} · {c.turns.length} 轮
        </p>
        {c.s === 'a' && c.turns.some((t) => t.rev !== d.rev) && (
          <div className="warning">历史回答的依据已变化，请重新核对。</div>
        )}
        <p>{c.turns.at(-1)?.answer || '暂无结论'}</p>
        <small>历史讨论仅供参考。继续时会重新核对当前权限与版本。</small>
      </>
    )
  if (m === '确认深度分析' && j)
    return (
      <>
        <p>
          {label(j.s)} · {j.turn?.scope}
        </p>
        <p>将核对 {j.turn?.refs.length} 项依据，在后台执行。模拟费用未知，禁止外发。</p>
        <div className="row wrap">
          <Btn
            k="outline"
            on={() => {
              stop(j)
              c.draft = j.turn!.q
              c.depth = '快速'
              pop()
            }}
          >
            缩小范围 / 改快速
          </Btn>
          <Btn
            k="primary"
            on={() => {
              if (j.rev !== d.rev && j.s === 'a') return stop(j, '证据已变更')
              j.checked = true
              j.status = '排队中'
              j.start = Date.now()
              pop()
            }}
          >
            确认开始
          </Btn>
        </div>
      </>
    )
  if (m === '回答 Trace' && t)
    return (
      <>
        <h3>Trace · {t.id}</h3>
        <p>{t.scope}</p>
        <p>
          {t.model} · 策略 V1 · 本地检索 V1 · 禁止外发 ·{' '}
          {t.elapsed ? t.elapsed + ' ms（模拟耗时）' : '历史耗时未知'}
        </p>
        <p>范围验权 → 版本核对 → 证据整理 → 合成回答</p>
        {t.refs.map((x) => (
          <Line x={x} key={x.id} click={() => open(x.id, x)} />
        ))}
        <p>{d.feedback.some((f) => f.turn.id === t.id) ? '已关联反馈' : '尚无纠错反馈'}</p>
      </>
    )
  if (m === '反馈纠错' && t)
    return (
      <>
        <p>关联回答 {t.id} · 仅供问题定位，不会自动共享或训练。</p>
        <Select
          title="错误类别"
          items={['理解偏差', '遗漏', '过时', '错误引用', '推断错误', '过简', '过繁', '其他']}
          v={ui.type}
          on={(v) => (ui.type = v)}
        />
        <Field hint="说明预期与实际差异" area />
        <select
          aria-label="补充证据"
          onChange={(e) => {
            ui.note = e.target.value
            draw()
          }}
        >
          <option value="">关联可读证据</option>
          {sources()
            .filter((x) => x.s === c.s)
            .map((x) => (
              <option key={x.id} value={x.id}>
                {x.title} {x.ver}
              </option>
            ))}
        </select>
        <Btn
          k="primary"
          on={() => {
            d.feedback.unshift({
              turn: t,
              s: c.s,
              kind: ui.type,
              note: ui.text,
              ref: source(ui.note),
              stage: 0,
              cause: '召回',
              caseText: '',
              before: '',
              after: '',
              check: '',
            })
            pop('反馈已提交', t.id)
          }}
        >
          提交反馈
        </Btn>
      </>
    )
  if (m === '反馈已提交')
    return (
      <>
        <p>已关联原回答与 Trace · {ui.item}。等待人工核实。</p>
        <Btn k="primary" on={() => pop()}>
          完成
        </Btn>
      </>
    )
  if (m === '团队知识草稿' && t)
    return (
      <>
        <p>发布至 {label(c.s)} · 项目成员中有证据阅读权限的人可见。</p>
        <Field hint="问题" />
        <Field area field="note" hint="确认结论与适用范围" />
        <p>依据　{t.refs.map((x) => x.title + ' ' + x.ver).join('、')}</p>
        <small>
          确认人 {names[d.user]} · {now()} · 仅发布此版本
        </small>
        <Btn
          k="primary"
          disabled={!ui.text.trim() || !ui.note.trim()}
          on={() => {
            if (c.s === 'a' && d.rev !== t.rev) return draw('版本已变化，请重新提问后再发布')
            d.added.unshift({
              id: uid(),
              s: c.s,
              title: ui.text,
              ver: 'V1',
              kind: '文档',
              text:
                ui.note +
                '\n' +
                names[d.user] +
                ' · ' +
                now() +
                ' · ' +
                t.refs.map((x) => x.title + ' ' + x.ver).join('、'),
              deps: t.refs.map((x) => x.id),
            })
            pop()
            draw('已发布为共享文档')
          }}
        >
          确认发布指定版本
        </Btn>
      </>
    )
  return <Empty text="没有可显示的资料" />
}
