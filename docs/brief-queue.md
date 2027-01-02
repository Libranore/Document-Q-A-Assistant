# 个人简报异步生成

个人首页的「刷新解读」提交申请。普通概览、预取、「刷新动态」与查看回执只访问结构化事实。这里只覆盖 Ticket 28 的本人手动刷新。项目简报、定时更新、追问和任务中心由后续任务处理。

## 接口和授权

1. 登录后读取 `GET /api/workbench/activity?window=today`。窗口支持 `today` 与 `week`，使用上海自然日。取回的 `factsRevision` 与 `accessRevision` 绑定本人可见的本地职责、变化和成员身份。
2. 将 `window`、`factsRevision`、`accessRevision` 作为 JSON 发送至 `POST /api/workbench/briefs/refresh`。新申请和原在途申请都返回 202 与 `jobId`。同版本已完成返回 200。事实或范围与页面不符时返回 409，先刷新动态。工作台同时发送 `X-Session-Generation`。
3. 用 `GET /api/workbench/briefs/{jobId}` 取状态。其他账号查询返回 404。只有 `complete` 带 `result` 和 `analyzedAt`。目标代次、日期、成员身份、授权版本、事实或模型策略已变化时显示 `stale`，不返回旧文。解读只解释当前未结职责数和本窗口变化总数，不判断部署、审批或交付。

## 配置

多人模式启动时，Flyway V6 增加 `brief_target`、`brief_job`、`brief_outbox` 和 `brief_received`。沿用交付数据库连接池和 Spring 事务。Java 客户端及隔离验收的 Broker 均为 Apache RocketMQ 5.5.0，使用 NameServer 和 Remoting 协议。

| 配置 | 用途 |
| --- | --- |
| `BRIEF_NAMESRV` | NameServer 的主机与端口。空值关闭投递、消费和执行线程，申请仍可落库，配置后重启补投 |
| `BRIEF_DISPATCH_PAUSED` | 默认 false。配置 NameServer 时，设为 true 并重启所有发送实例，暂停新派发并保留在途消费。见 [回切演练](v12-acceptance.md) |
| `BRIEF_TOPIC` | 默认 `WorkbenchBrief`。预建普通消息主题，允许标签 `BriefRequested` |
| `BRIEF_GROUP` | 默认 `WorkbenchBriefActivation`。同一业务库实例共享消费组，不同环境分离主题和组 |
| `DELIVERY_REDIS_URL` | 复用本地问答额度控制。额度未知不会调用模型 |
| `MANUAL_MODEL_URL`、`MANUAL_MODEL_NAME`、`MANUAL_MODEL_KEY` | 使用已获许可的模型路由，密钥只从运行环境读取 |
| `MANUAL_MODEL_GRANTS` | 另加对应 URL、模型、`personal`、`brief` 与已确认价格的五段规则。手册和项目问答许可不涵盖简报 |

现阶段只验证回环隔离服务。正式环境的网络隔离、认证、传输加密、生产端确认与副本持久化策略须另行核对。严禁将隔离测试服务暴露给公网。

## 排查与回退

- `pending` 为待派发，`delayed` 表示未配置、已出现发送尝试或较长时间未完成交接。按事件 ID 和 Trace 查询发送次数、重试时间与租约。投递器每批至多 4 条，逐条领取 10 秒租约，失败退避到最多 30 秒。发送成功与标记间崩溃可能重发。最多领取 8 次。租约已过期且次数耗尽，或发送已标记但 10 分钟未激活时，仍在等待激活的作业进入 `dead`。按 `brief_outbox.job_id` 关联事件 ID、Trace、尝试次数与消费组死信。用户刷新可申请新代次。
- 消费组和事件 ID 联合唯一。消费端校验本库事件并在短事务内去重与激活，提交后才确认。暂时故障最多重投 5 次，超限查对应消费组死信。不要通过删去重记录、直接改成可执行或清空队列解决故障。
- `ready` 为已激活。独立单线程执行器领取已激活作业和已到期的额度等待作业。模型请求在事务和消费回调之外。额度不足显示 `waiting`，最多领取 5 次。单次租约 60 秒，每 15 秒按执行标识续租，模型超时上限 40 秒。`claimed` 表示尚未允许外发，可在租约过期后重新领取。进入 `running` 后如果结果不明或租约失效，标记 `uncertain`，提示可能已计费，不自动重发。取消接口 `POST /api/workbench/briefs/{jobId}/cancel` 仅本人可用，失效运行不能回写。用户重新申请会创建新代次。
- `jobId` 同时是 Trace 标识。用受保护的 `/api/diagnostics/turns/{jobId}` 查看模型调用、用量、可能计费和失败类别。回退前停新申请与投递，盘点待发、已发未激活、已激活、运行中及死信。保留 V6 表和消息。旧包只读原有事实，恢复兼容版本后先核对各阶段再放开申请。

## 额度隔离

Redis 在同一脚本检查供应方窗口内调用和预留费用、账号速率、项目预留费用、全局在途数与分类在途数。无法确认额度时不外发。调用按预留上界扣减，窗口过期重置，释放在途名额不退费。个人简报按当前加入的项目分别保守预留，账号和项目仅以摘要进入键名。

- `DELIVERY_MODEL_USER_LIMIT` 和 `DELIVERY_MODEL_PROJECT_SPEND` 默认分别沿用 `DELIVERY_MODEL_LIMIT` 和 `MANUAL_MODEL_SPEND`。窗口沿用 `DELIVERY_MODEL_WINDOW_MS`。
- `MANUAL_MODEL_CONCURRENCY` 限制全局在途，后台和文档分别由 `MANUAL_MODEL_BACKGROUND_CONCURRENCY`、`MANUAL_MODEL_DOCUMENT_CONCURRENCY` 限制，默认分别为 2。手册提问使用交互名额，现有文档解析不调用模型。服务实例需共用额度库与限额配置。
- 升级前暂停领取并排空旧执行器。回退前处理新增的领取中、死信和计费不明状态，核实外部调用后再决定是否申请新代次。不能把未知结果直接批量置为可运行。

## 隔离验收

在已有项目验证环境中准备已校验的 Apache RocketMQ 5.5.0 二进制发行包。设置 `BRIEF_ROCKETMQ_HOME` 指向含 `lib` 的解压目录。运行 `mvn package`，再运行 `npx playwright test tests/28-brief.spec.mjs`。测试使用 18528–18535 范围的回环端口、临时 H2 文件、隔离 Redis 和动态回环端口上的合成模型替身。未设置发行包路径时显式跳过真实队列用例。

测试在更新目标行时注入失败，检查业务、待发和消费表共同回滚。真实队列用例先离线受理，再启动单节点 NameServer 和 Broker，检查补投、消息字段、重投确认、本人缓存命中、模型调用次数及范围变化后的撤下。测试单节点启动时禁用复制监听，启动后使用本地提交偏移，不能据此认定生产副本、主从切换或跨机容量达标。

故障验收在隔离 Broker 上先丢弃消费组偏移，强制结束应用，重投确认偏移后再强制退出。数据库约束暂时阻止领取，解除后核实只有一条有效结果和一次模型调用。另用待发标记约束验证发送成功后的补投，用过期执行记录验证外发不明时不自动重试。并发上限为 1 时仅交互可用，后台与文档共用剩余容量，各自还有单独上限。文档模型通道由策略层测试覆盖，现有本地文档解析不发模型请求。
