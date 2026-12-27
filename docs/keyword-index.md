# 项目关键词索引

V1.1 的项目问答和项目搜索使用相同的授权候选。只将项目上传的资料与明确共享的手册版本纳入索引。个人手册、私有会话、GitLab Issue 和 MR 继续按现有权限读取，不复制到共享索引。路径、参数、类名、错误码保留大小写和完整边界，中文按相邻汉字取二元组。只有 Java 重新打开并核实的原文才能展示。

## 部署与回退

1. 对团队数据库做备份并升级应用。Flyway V8 添加版本撤回标识和关键词 Outbox，补入所有已发布版本。未升级的进程不识别撤回状态，上线前排空旧进程。禁止用旧应用直接读取已经发生撤回操作的新库。
2. 参考[简报队列](brief-queue.md)配置 `BRIEF_NAMESRV`、`BRIEF_TOPIC` 和 `BRIEF_GROUP`。同组所有实例使用一致订阅和索引配置。新增标签 `KeywordChanged`，消费组为简报组名追加 `Keyword`。消息仅含类型、契约版本、事件标识、文档标识、版本、代次、时间和追踪标识。投递与领取失败均保留可追查的事件。
3. 用单独的内部 Elasticsearch 实例或应用专属集群。设置 `KEYWORD_URL` 为 HTTPS 服务根地址，`KEYWORD_API_KEY` 通过服务端密钥配置注入，授予 `workbench-keyword-v1` 建索引、读、写权限。仅本机回环测试允许明文 HTTP。不要与其他业务、测试或生产库共用索引。索引只存词项及版本摘要，低熵词项可被猜测，仍须按受限数据管理。
4. 未配置 URL 时保持原检索，不派发关键词消息。配置后遇到索引缺失、未追平、版本摘要不一致、超时、业务段落范围无法安全限定或同次超过 512 个项目版本，展示覆盖不足，保留在已授权原文内查找的能力。单版本超过 32768 个不同词项时不写入部分词表。原文、正式交付和成员变更均不等待索引。停用索引前先停止访问原集群并按保留策略清理受限派生数据。
5. 每次发送占用 10 秒租约，待确认事件按退避最多派发 8 次。队列恢复后检查 `keyword_outbox` 中当前行的 `attempts`、`sent_at` 、`received_at` 和 `indexed_at`。消费组与事件去重和激活同事务，提交后才确认，后台只处理已激活行。索引写入另有 15 秒租约与最多 8 次尝试。达到重试上限或丢失索引时，由项目创建者使用原有 `POST /api/projects/{id}/index/rebuild` 重新登记该项目所有版本和撤回记录。接口返回表示事件已提交，需另行核对索引追平。生产别名切换、增量追平演练属于后续 Ticket 51。

## 撤回与删除

两个命令都要求登录及 `X-Confirm-Version` 明确确认，服务端再次校验项目和版本。请在确认影响后操作。前端入口没有在本票开放。

- 项目创建者调用 `DELETE /api/projects/{id}/documents/{doc}`，请求头为当前最高版号。仅适用于直接上传的项目资料，一并撤下其各版本。版本已更新返回 409。
- 共享人调用 `DELETE /api/projects/{id}/shares/{doc}/versions/{number}`，请求头为所指版号。只撤回一个已共享版本。重新共享要显式发布，私人原文、未共享版本及其他人的独立资料不受影响。

撤下版本保留在事实库，立即退出目录、项目动态、检索和问答授权范围。Outbox 与原始操作同事务提交。消费时以当前来源为准，重复或被替代的事件不写入。按项目、文档与版本生成的索引键通过外部版本控制拒绝过期更新，撤回后保留不含词项的空记录，避免迟到消息重新建立检索项。

## 本地验证

默认 Playwright 套件覆盖离线查找、确认版本、身份和旧引用。专项测试额外启动隔离的 Elasticsearch 8.17.0、RocketMQ 5.5.0 单节点和本地 Redis。设置 `KEYWORD_ES_HOME`、`BRIEF_ROCKETMQ_HOME` 为已校验的发行版解压目录。只在单独运行本票时设置 `KEYWORD_ES_HOME`，不要和简报测试并发。需要端口 19330–19335、18530 和 18534。仅使用合成资料。专项会在本次新建测试集群内删除索引项并验证恢复。

```powershell
mvn -o -q package
Set-Content target/keyword.config.mjs "export default {testDir:'../tests',testMatch:'30-keyword.spec.mjs',outputDir:'./keyword-test',timeout:95000,workers:1,reporter:'line'}"
node node_modules/@playwright/test/cli.js test -c target/keyword.config.mjs
```
