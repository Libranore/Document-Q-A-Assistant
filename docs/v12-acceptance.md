# V1.2 端到端验收与回切演练

本手册对应 B23 的 Ticket 57。每轮保存任务分支、基线、候选提交、JAR SHA-256、构建日志、环境和首次失败。复测沿用批次号，输出另存。自动验证、独立规范与需求审查、负责人决定和最终 gate 分列。任何越权、错误完成交付、P0 失败或缺少必需证据都阻止放行。

## 操作顺序

1. 锁定候选版本，逐票核对 01–56 的验收版本、当前 PR 头、候选分支实际包含的提交、故事和验收路径。后续修订须单独核对。不能从旧版决定推导修订已通过，也不能仅凭分支分叉断定行为退化。对未验增强项记录负责人、延期决定、影响和替代路径。不要把 P1 添加到 P0 的开发依赖。
2. 独占验证环境。按 [验证说明](agents/verification.md) 配置本地工具和替身，固定同一个构建。执行 `npm run parallel:verify -- --base 347d215 --batch ai-workbench-b23`。检查运行报告的 HEAD、工作树、组件、Playwright、历史案例、AI Evals 与跳过项。未设置 `BRIEF_ROCKETMQ_HOME` 时，跳过的队列路径必须补验。
3. 从验证报告的 run 目录取 app.jar，设置下方的 JAR 变量。各命令按顺序执行，保留每次输出。需要 PG_BIN、pgvector、KEYWORD_ES_HOME 和本地 RocketMQ 5.5。所有地址限隔离环境和回环替身。不要指向生产缓存、队列、索引或模型。
4. 核对 [V1.1 检索基线](v11-acceptance.md) 与本次同题结果，列出退化、超时、缺测及回退。人工走查后补录实际决定，再按项目要求执行 `npm run gate`。未取得决定时保留待验。

```powershell
$run = (Get-Content -Raw target/quality-gate/report.json | ConvertFrom-Json).run
$jar = (Resolve-Path "target/quality-gate/$run/app.jar").Path
Get-FileHash $jar -Algorithm SHA256
python tests/57-postgres.py $jar
node tests/51-rebuild.mjs $jar
python -m unittest discover -s tests -p test_acceptance_metrics.py
$env:V11_REPORT = Join-Path $PWD 'target/v12-search.json'
node tests/32-elastic.mjs $jar
```

## 停派、降级与恢复

- 保留原库、密钥、NameServer、主题、消费组和偏移。先冻结回放与人工重试，记录各实例配置、索引别名、在途任务和 [事件诊断](event-replay.md)。在所有发送实例设置 `BRIEF_DISPATCH_PAUSED=true` 并重启。最后一个旧实例退出前仍可能发送消息。以采样时新增事件未消耗发送次数为准。
- 该开关暂停简报、关键词、通知、职责与批次的自动出站派发。消费者保持在线，已投递的工作仍可推进。它不拦截业务写入、人工回放、执行器或无队列的直连路径。不要通过清空 NameServer、清队列、改偏移、删除事件或重置租约模拟停派。检查 pending、最老积压、awaitingConsumer、waiting、running、过期租约、发送耗尽和死信，截断时按事件或 Trace 细查。
- 关闭 WORKBENCH_ENABLED，核对深链回到旧入口、旧接口仍要求显式阅读和有效责任版本。分别中断缓存、关键词与向量服务。保持现时验权，只有仍可验证的资料允许降级展示。索引按 [重建说明](index-rollout.md) 验证增量、撤权和旧引用。
- 回切入口并恢复派发，按原 eventId、traceId 以及任务的 jobId 对照业务提交、投递消费和本人可见结果。重复事件不能重置已读、重开职责或重复执行。撤权后再重启，确认旧入口和旧资格未恢复。无法解释的积压、死信或重复副作用都要停下排查。需要补偿时仅按受控回放流程处理。
- `tests/57-acceptance-workbench.spec.mjs` 使用 27570、27572、27574 和 27576，保留 Broker 与文件库跨应用重启。PostgreSQL 专项另用 27578 新建一次性数据库。分别保存 Playwright 输出和 target/acceptance-57-pg 下的 recovery.json、截图。对照 43、45、48–50 的重复、换版、取消、死信与审计用例。模拟发送耗尽与真实 Broker 死信分别记账。

## 三批覆盖清单

| 故事 | 路径 | 复跑证据和人工核对 |
| --- | --- | --- |
| V1.0 P0 1–13 | S1、S5、S6 | 01、03–05、13–17 与登录授权。邀请前后计数、跨日阻塞、预取无查看副作用、移除成员后直接访问 |
| V1.0 P0 14–25 | S1、S3、S5、S6 | 02、06–12、17、delivery-tasks、multi-repository、升级与旧页。原文版本、草稿并发、完整报告阅读、撤批与转交后的完成资格 |
| V1.1 P0 26–40 | S1、S2、S4–S6 | 18–34、40、检索对照与本地评估。项目与个人范围、Q53 共享、Q54 冲突、原引用、恢复、迟到结果和索引退路 |
| V1.1 P1 41–45 | S2、S4–S7 | 35 详略、36 会话收藏和改名、37 反馈、38 诊断、39 用量单列。核对脱敏复现与未授权访问，删除会话后保留用量并隐藏标识 |
| V1.2 P0 46–55 | S2–S6 | 41–51、57。Ctrl+K 选材到严格回答与引用、消息到摘要和旧报告拒绝、窄屏离页重启后按原任务找回、撤权与安全回切 |
| V1.2 P1 56–60 | S1–S6 | 52 编辑保护、53 关注与稍后提醒、54 主动恢复、55 个人偏好、56 快捷目标复核。逐项核对决定 |

latency.json 提供 390 × 844 下单次键入到可选结果的时间，以及串行、两项目、一文档、一交付任务的接口样本。首请求单列，其后 20 次按最近秩取 P50、P95。首请求可能已有浏览器预热。recovery.json 中的可见延迟包含主动停派和重启等待。另收集 40 的首内容与完成时间、检索对照和失败数。小样本不能证明生产容量。

正式放行还需目标规模下的人工体验、深浅主题、连续键盘操作与失败点返回，发布镜像、真实旧构建升级、备份恢复和历史数据回读等证据。只保留必要的合成标识和脱敏结果，禁止提交密钥、运行数据库和原始日志。
