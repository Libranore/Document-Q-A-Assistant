# 项目手册工作区

## 研据工作台入口（V1.0）

多人配置访问 `/` 默认进入 `/workbench/`。登录后显示个人简报和已加入项目，可直接打开 `/workbench/p/{项目 UUID}`。单人配置保留手册首页。旧资料库使用 `/?library` 或 `/index.html`，带查询参数的手册和会话书签继续进入原阅读器。`/projects.html` 和 `/delivery.html` 保留。设置 `WORKBENCH_ENABLED=false` 后重启应用，或在 Compose 中重新创建应用容器，根路径和工作台 HTML 入口将回到 `/projects.html`。已打开的页面需刷新。入口开关不撤销已生效的业务决定，旧页仍须本人明确阅读最新报告才能确认完成。

### V1.0 验收

- 先验证 JAR 的默认首页、项目深链和入口引用的脚本及样式。使用隔离数据执行 `npm run parallel:verify -- --base e95722e --batch ai-workbench-b07`。运行前将 `DELIVERY_PREVIOUS_JAR` 和 `EXPLICIT_READ_PREVIOUS_JAR` 指向从旧提交 `c8ecd5d` 打包的绝对路径，验证存量书签、原文与终态，重启和回填中断重试。缺省的同版本测试不能作为升级证据。
- 多人简报事件回执由 JDBC 记录，查看时点由 MyBatis-Plus 写入，共用 Spring 事务。失败后重新加载简报再确认。恢复演练使用独立数据目录和数据库。旧版不强制显式阅读，禁止以旧版接管升级后的写流量。优先关闭工作台入口。必须回退数据时先停写，保留新库及增量，按下文从备份恢复到空库并核对历史。恢复到不支持显式阅读的构建时继续封锁完成操作。
- 在支持 Docker Compose v2 的 Linux 隔离机上设置本地 `DELIVERY_IMAGE` 后运行 `npm run test:release`。跨版本另设 `DELIVERY_PREVIOUS_IMAGE` 为不同的本地旧构建，在独立恢复副本检查旧引用、冻结报告和未阅读拒绝完成。启动或业务断言失败时，禁止旧镜像接管写入。未提供旧镜像时仅验证当前版本恢复和注入故障回退，不能证明跨版本兼容。镜像演练记录镜像 ID 和恢复耗时，覆盖单人手册、多人简报、OAuth 取消回跳、旧引用、不可读资料、回退入口及显式阅读。

打包需要 JDK 17、Maven、Node.js 20.19+（20.x）或 22.12+ 及 npm。`mvn package` 在 target 下按前端锁文件独立安装依赖，执行类型检查、组件测试和 Vite 构建，校验入口引用后打入 JAR。离线构建前须预热 npm 和 Maven 缓存。运行 JAR 无需 Node。前端开发执行 `npm --prefix frontend ci` 和 `npm --prefix frontend run dev`，使用输出端口的 127.0.0.1 地址。开发代理按路径和方法限制工作台请求，后端默认 127.0.0.1:8088，可用 `WORKBENCH_BACKEND_PORT` 指定端口。反向代理部署需保证应用看到的协议、主机与外部 Origin 一致。TLS 在代理终止时，由可信代理覆盖转发头并限制后端直连，按部署配置服务端识别转发头，禁止直接信任客户端提供的转发头。

### 升级和回退

升级前停写并备份多人库，保留原密钥。禁止同时运行仍会自动写已读的旧服务。单人 schema.sql 和历史 H2 导入源不运行 Flyway。多人 personal.sql 初始化个人表，DeliveryDatabase 负责原交付表、引用回填、向量扩展和回放样本，LegacyImport 继续由首个账号事务认领旧数据。校验原结构与初始化标记后，Flyway 在 delivery_flyway_history 建立基线 0，V1 独占新增阅读列并清除在办自动阅读，保留终态历史。

启动失败应保持停写，核对结构、迁移记录与出错步骤。部分 DDL 已提交且结构一致时可重新启动。存在失败记录或结构不符时先解决原因，从升级前备份恢复到隔离库复验后再切换。不得清空历史或直接回滚到自动阅读服务。完成状态与审计事件共用事务，未来待发记录须在同一事务写入。本批无需 RocketMQ。

## 私有项目与 GitLab 审批历史

从首页进入「私有项目」。在下节所列 PostgreSQL、Python 和模型配置基础上，设置服务端密钥 `DELIVERY_TOKEN_KEY`（32 个随机字节的 Base64 编码）。可用 PowerShell 7 的 `[Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))` 生成，保存到部署环境的密钥存储。各次启动使用同一密钥。GitLab 默认使用 gitlab.com，自托管实例通过 `DELIVERY_GITLAB_URL` 指定 HTTPS 根地址。

1. 创建者注册、创建项目，并邀请已注册的同事。成员在自己的「我的项目」页接受邀请。项目内问答链接只能由当前仍在项目中的提问者打开。
2. 成员可在「个人中心 → 账号设置 → GitLab 绑定」或项目页的「GitLab 仓库」点击「连接 GitLab」，授权后返回发起页面。项目创建者点击「选择仓库」，从本人已加入且有权读取的 GitLab 仓库中勾选一个或多个，点击「关联所选仓库」。所有成员都能打开自己有权读取的关联仓库。缺少权限时仅提示部分资料不可用。各仓库独立同步。检索和草稿可按仓库选择，个人问答可指定仓库，遇到同号票据、MR 或同路径文档时按可读范围定位。各项目按成员本人当前的 GitLab 权限读取资料，接受邀请后即可复用个人授权。移除成员只停止该成员在本项目的访问和同步。首次连接和定期对账都会归档本人当前可读的票据正文。首次连接读取可见 MR 的差异版本、其中涉及的 Markdown 文档、系统审批 Note 和可见的当前审批规则。
3. 创建者将页面给出的接收地址和各仓库对应的 Secret token 分别配置到 GitLab 的 Merge request events Webhook。关联接口返回按仓库数字 ID 索引的 `hookSecrets`，保留首仓旧字段 `hookSecret`。已关联的仓库可再次提交相同 ID 领取密钥。该地址必须能从 GitLab 访问。项目页及 `GET /repositories` 按本人权限分别显示各仓库的连接状态和上次成功时间。收到变更后会按 MR 更新，默认每两分钟完整对账；失败保留上次成功时间。
4. 输入问题并按需选择日期，例如「2026-04-08支付失败时重试几次」。日期框使用上海时区，也支持在问题中写完整年月日。点击答案中的文档链接可以核对指定提交及审批人员，展开后可阅读可访问的其他版本。

管理员在指定 GitLab 实例注册 OAuth 应用，仅勾选 `read_api`。将应用 ID、密钥和精确回调地址分别配置到 `DELIVERY_OAUTH_CLIENT_ID`、`DELIVERY_OAUTH_CLIENT_SECRET`、`DELIVERY_OAUTH_REDIRECT_URI`。例如 `https://assistant.example.org/api/gitlab/callback`，本机可使用 `http://127.0.0.1:8088/api/gitlab/callback`。回调须与登录助手的站点一致。非机密应用留空密钥。授权使用 PKCE，十分钟内仅最新一次操作有效。账号一对一绑定，助手在 OAuth 凭据到期后自动续期。退出助手不会停止后台同步。授权被撤销或无法续期时显示「授权已失效，请重新授权」，暂停本人的个人授权访问，保留绑定，须由原 GitLab 身份重新授权。单个仓库拒绝访问不影响其他项目。

在任一管理入口点击「解绑 GitLab」并确认，或调用 `DELETE /api/gitlab`，即可更换账号。解绑停止使用本人的个人授权，保留仓库关联、问答、审批记录、任务与报告。重新连接时，按新身份当前可核实的权限显示。

两个入口的「高级选项」都可以提交个人只读令牌。建议只勾选 `read_api`。助手通过 GitLab 的 `/user` 和 [令牌自查接口](https://docs.gitlab.com/api/personal_access_tokens/#self-inform) 核实用户 ID、有效状态及只读范围。无法核实时保留原授权。切换成功后所有使用个人授权的项目只用当前凭据，失效时须重新授权。个人中心通过 `GET /api/gitlab` 查看绑定，使用 `POST /api/gitlab/authorize` 或 `POST /api/gitlab/token` 授权，无需先加入项目。

升级时保持原 GitLab 实例和加密密钥。首次有效访问时从原路径核实仓库 ID，利用归档票据 ID 或 MR 留言 ID 和时间核对来源。核对不通过时保留历史并停止读取。旧库没有可核实的记录时，管理员可根据升级前的可信记录，将 `DELIVERY_LEGACY_REPOSITORY_IDS` 设为助手项目 ID 到原 GitLab 项目数字 ID 的 JSON 映射，例如 `{"项目UUID":123}`。该配置仅用于首次固定身份，切勿根据当前路径猜测原 ID。已固定的关联不允许换成其他仓库。旧令牌只在原项目及原仓库使用。逐个进入需要迁移的项目，点击「迁移到 OAuth」或在高级选项中选择「迁移到个人令牌」。确认身份后清除该项目的旧凭据，无权访问的资料随即隐藏。取消或验证失败仍可使用旧连接。个人中心授权不会迁移项目。可设置 `DELIVERY_PREVIOUS_JAR` 指向升级前的 JAR，并将 `DELIVERY_PREVIOUS_AGENT` 指向相同提交的 `agent/decision.py` 绝对路径（含 `c8ecd5d` 的旧协议需要配套脚本）。仅旧版写入数据时使用旧脚本。运行 `npx playwright test tests/repository-upgrade.spec.mjs` 重放升级。

API 使用会话 cookie。向 `POST /api/accounts` 注册或向 `POST /api/account-session` 登录，请求体均为 `{"account":"账号","password":"密码"}`。创建项目使用 `POST /api/projects`。以下路径均以 `/api/projects/{id}` 为前缀。

| 操作 | 路径及参数 |
| --- | --- |
| 邀请、接受、移除 | `POST /members` 提交 account，`POST /accept` 提交空对象，`DELETE /members/{account}` 移除 |
| GitLab 只读授权 | `POST /gitlab/authorize` 提交空对象，浏览器跳转至返回的 url。回调后通过 `GET /connection` 核对 gitlab 身份和 repositoryId |
| 个人令牌 | `POST /gitlab/token` 提交 token。通过 `GET /connection` 核对 method（OAUTH 或 TOKEN）、gitlab 和 connected |
| 迁移与解绑 | 旧项目在上述两种授权请求中附加 `?migrate=true`，明确按新身份的权限迁移。用 `DELETE /gitlab` 解绑本人所有项目的个人授权 |
| 仓库关联 | `GET /repository-candidates` 返回可选仓库，创建者用 `POST /repositories` 提交 `{"repositoryIds":[21,31]}`。按实例和数字 ID 去重。`GET /repositories` 返回本人可读的 repositories 和部分不可用标记 partial |
| 解除与重新关联 | 创建者用 `DELETE /repositories/{repositoryId}` 解除本项目的关联。仍有进行中任务依赖时返回 409 和可查看的任务 ID。完成或取消所有相关任务后重试。重连用 `POST /repositories` 选择原仓库并重新配置 Webhook 密钥，首次同步补齐历史，个人授权不变 |
| 旧客户端 | `POST /repository` 提交 repository。未授权时仅暂存首个仓库路径，需创建者核权后才生效。旧客户端的 `POST /connection` 核实身份与只读权限，只连接当前项目。新提交的令牌与个人授权共用身份冲突检查，同一 GitLab 身份已由其他成员使用时返回 409。升级前未记录身份的旧凭据仍限原项目使用。 |
| 查证、重开、展开 | `POST /questions` 提交 question 和可选 asOf，追问时将上一轮的 id 作为 conversationId 传入，`GET /conversations/{id}` 重开。读取 citations 中的 href 并附加 `?expand=true` 可展开历史 |

同一对话的每轮都有独立链接。以「修改建议：」开头的 MR 留言会标明待审，个人批准和整体批准分开核实。简短追问沿用上一轮的检索问题和历史时点，明确更正环境时重新查证。网页可通过「查看上一轮」回到先前的回答。询问理由时，系统查找同一文档版本的 MR 留言。作者或经办人明确标注「采纳理由：」「采纳原因：」「决定理由：」且有正式批准依据时才引用为采纳理由。「讨论意见：」「讨论：」「建议：」「个人意见：」仅作为讨论引用。

验证范围和可复用的预期结果见[审批时间线验收记录](.scratch/delivery-assistant/approval-validation.md)。

## 多人资料与二版升级

多人模式使用装有 pgvector 的 PostgreSQL。管理员可预先运行 `CREATE EXTENSION vector`，或允许应用账号在首次启动时创建扩展。未设置 `DELIVERY_JDBC_URL` 时仍可按下文启动单人 H2 工作区。

升级前先停止二版应用，备份 H2 文件。默认从原 `SPRING_DATASOURCE_URL`（缺省为 `jdbc:h2:file:./data/manuals`）读取。若移动过数据文件，首次注册前设置 `DELIVERY_LEGACY_URL`，并按需设置 `DELIVERY_LEGACY_USER` 和 `DELIVERY_LEGACY_PASSWORD`。显式指定 `DELIVERY_LEGACY_URL` 后若找不到源库，注册返回 503，修正配置并重启后可重试。Compose 默认兼容全新安装，导入旧库时设置 `DELIVERY_LEGACY_REQUIRED=true`，防止空卷被当成全新工作区。首个成功注册的账号在同一事务内接收二版手册、所有版本、段落、会话和轮次。每类记录都核对数量，导入失败可修复后重新注册。迁移结果保存在 `workspace_import`。旧会话书签和原文偏移沿用，原 H2 文件可供回退。

- 在「我的项目」接受邀请后即可建文件夹、上传 Markdown 或移动文档。选择「个人手册版本」可把该版分享到项目。项目中可以打开已分享版本，后续个人修订可再次主动分享。
- 在「查找依据」或「个人问答」输入业务用语，可以限定分支、合并请求、票据或小业务。创建者可以校正模块名称或排除目录。搜索结果可预览命中段落；回答中的链接固定到版本与偏移。开发暂缓和恢复采用当前成员可读的 MR 作者或经办人通知，生效条件另引对应版本原文。
- GitLab 断连后仍可查个人手册及共享资料。再次打开原问答、搜索结果或引用时，按本人当前权限重新读取证据。
- 检索默认覆盖可用的本地资料和全部本人可读仓库。可重复传入 `source`，如 `GET /search?q=重试&source=local&source=31&source=21`。可同时指定 `business`、`branch`、`issue`、`mr` 和 `asOf`（上海日期或 UTC 时间戳），环境沿用检索词中的条件。选择命中结果可按版本查看原文和审批。项目 API 支持 `GET /search?q=...`、`GET /businesses`、`GET /decisions?business=...`。向 `POST /questions` 提交可选的 `scope` 对象，字段为 `branch`、`mr`、`issue`、`business`、`repositoryId`、`path`。默认按仓库分别核实本人可读的资料，同时检索本地资料。用 `repositoryId: 0` 仅查本地资料，正数指定仓库。部分来源不可用时保留可独立验证的回答并提示范围受限。也可以在问题中写 `#12`、`!12`、`Spec.md` 或 `team/pay`。若不同来源会给出不同回答，返回 `candidates` 和空引用，选择后带上 `scope.repositoryId` 重提。追问用 `conversationId` 沿用范围。用 `POST /shares` 提交个人 `manual` ID 与 `version`，用 `DELETE /connection` 断开本人的连接。创建者可用 `POST /index/rebuild` 重建当前可读资料的检索向量。当前检索结合关键词、业务别名与 256 维散列向量的余弦相似度。返回的检索配置、版本、命中数及原文位置可用于回放比较。
- 自动化验收使用两个独立应用端口覆盖单人与多人模式。可将 `DELIVERY_TEST_JDBC_URL` 指向专用 PostgreSQL，另用 `MIGRATION_TEST_JDBC_URL` 指向一个空的迁移测试库，数据库账号均沿用 `DELIVERY_TEST_DB_USER` 和 `DELIVERY_TEST_DB_PASSWORD`。运行 `npm test` 即可复验。

## 中断恢复、共享模型额度与检索缓存

网页使用 `POST /questions?background=true` 提交后台查证，订阅 `GET /conversations/{id}/events` 的 `progress` 事件。每步核验结果和引用随步骤事件保存。推送只包含进度，网页按当前权限重新读取答案。默认 `POST /questions` 仍同步返回本轮结果。

项目页「个人问答」列出本人待继续的问题。打开后可查看已核验原文、待查事项和中断原因。点击「继续」会按本人当前权限恢复同一会话。API 可用 `GET /conversations` 找回未完成的问题，再用 `POST /conversations/{id}/resume` 恢复。回答中的 `run` 包含状态、已完成步骤、待查事项、模型调用次数和累计额度等待毫秒数。

启动模型问答前，在 Java 服务端设置共享的 `DELIVERY_REDIS_URL` 和[模型许可](docs/model-policy.md)。Python 不接收 Redis 连接信息。同一模型接口和凭据共享 `DELIVERY_MODEL_LIMIT` 次额度，窗口为 `DELIVERY_MODEL_WINDOW_MS` 毫秒，默认每 60 秒 60 次。每次模型重试单独申请额度。窗口已满的项目问答会自动等待并继续。Redis 未配置或无法确认额度时，模型步骤暂停，项目检索仍可使用 PostgreSQL。

`DELIVERY_INQUIRY_STEP_BUDGET` 设置每次执行允许完成的步骤数，默认 3。`DELIVERY_INQUIRY_LEASE_MS` 默认 90000 毫秒，服务失联且租约过期后可重领。检查点和引用持久化在项目数据库中。

相同检索可复用 90 秒内的候选位置。检索响应的 `metrics` 报告本次是否命中、执行混合检索的次数及该阶段耗时（微秒）。用 `GET /search?q=...&cache=false` 对照同一工作负载，或用 `DELIVERY_SEARCH_CACHE=false` 关闭整个实例的检索缓存。

回归测试需要可执行的 `redis-server`，可以用 `REDIS_SERVER` 指定绝对路径。Playwright 会启动独立的临时 Redis。运行 `npx playwright test tests/inquiry-runtime.spec.mjs` 验证中断、续查、额度和缓存。设置 `DELIVERY_RUNTIME_TEST_JDBC_URL` 可让故障演练服务使用独立的 PostgreSQL 测试库，账号与其他 PostgreSQL 用例相同。

## 支付项目决定查证（02、03）

从首页进入「项目决定查证」。这里使用人工编写的 GitLab 历史回放样本。评审成员可读取正式环境和沙箱，沙箱成员只能读取沙箱。每次提问都由 Python 的 LangGraph 工作流调用对话模型识别所问的决定、环境和是否需要补查理由。Java 根据登录会话限定工具可读范围，按文档版本核验原文、审批规则和批准人数，保存回答、引用和运行记录。

在已按[模型许可](docs/model-policy.md)设置 Redis、回放项目授权、JDK、Maven 和 `MANUAL_MODEL_URL`、`MANUAL_MODEL_NAME`、`MANUAL_MODEL_KEY` 配置的终端，为回放单独准备一个可创建表的空 PostgreSQL 数据库。在项目根目录用 PowerShell 7 运行以下命令。首次启用会创建回放数据表并装入样本，后续启动沿用该库。启用多人模式时，个人手册与会话也保存到该数据库。

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r agent/requirements.txt
$env:DELIVERY_PYTHON = (Resolve-Path .venv/Scripts/python.exe).Path
$env:DELIVERY_JDBC_URL = 'jdbc:postgresql://127.0.0.1:5432/delivery_replay'
$env:DELIVERY_DB_USER = 'delivery'
$env:DELIVERY_DB_PASSWORD = Read-Host 'PostgreSQL 密码' -MaskInput
$env:DELIVERY_REVIEWER_PASSWORD = Read-Host '设置评审成员密码' -MaskInput
$env:DELIVERY_SANDBOX_PASSWORD = Read-Host '设置沙箱成员密码' -MaskInput
mvn spring-boot:run
```

Python 需 3.11 或以上版本。在其他系统上设置 `DELIVERY_PYTHON` 为相应虚拟环境的 Python 路径。若从其他目录启动 JAR，设置 `DELIVERY_AGENT` 为 `agent/decision.py` 的绝对路径。模型接收问题与上一轮的主题和环境，原文及批准人数由 Java 核验。

1. 用评审成员登录，问「正式环境支付失败后最多重试几次？」。点击「Spec 原文」和「批准记录」可核对同一版本。展开「运行记录」可查看取证标识、工具预算及终止原因。
2. 将「证据快照」切到「移除正式环境批准记录」或「正式环境仅一人批准」，再问同一问题。前者只可确认提议，后者还可核实两人审批规则目前缺一人。
3. 选回完整快照，追问「为什么定为 3 次？」。切换到仅保留讨论的快照再追问，可以看到讨论出处和采纳原因的缺口。
4. 点击「打开误引沙箱的示例对话」，追问「我问的是正式环境」。评审成员能打开更正后的原文。用沙箱成员在独立浏览器会话重做此步骤，会看到证据不足。刷新会保留当前成员的对话和仍可读的引用。

项目 API 的前缀为 `/api/projects/payment-replay`。请求体使用 JSON。先向 `POST /session` 提交 `member`（`reviewer` 或 `sandbox`）和 `password`，后续请求沿用登录 cookie。向 `POST /questions` 提交 `{"question":"定了几次？"}`，在返回的 `turns` 中查看回答、`citations[].href` 与 `run`。追问附上返回的 `id` 作为 `conversationId`，可选的 `snapshot` 取 `approved`、`proposal`、`partial`、`discussion`。向 `POST /misquoted` 提交 `{}` 可打开一份属于该成员的误引回放。用 `GET /conversations/{id}` 重读会话。

回归测试需要上述 Python 环境和 `DELIVERY_PYTHON`。默认使用独立的内存测试库及本地模型替身。要用 PostgreSQL 验收，可设置 `DELIVERY_TEST_JDBC_URL`、`DELIVERY_TEST_DB_USER`、`DELIVERY_TEST_DB_PASSWORD` 指向专用测试库，然后执行 `mvn package` 和 `npx playwright test tests/delivery.spec.mjs`。

## 项目手册


安装 JDK 17 和 Maven 3.6.3 或以上版本，在项目根目录运行 `mvn spring-boot:run`，打开 <http://127.0.0.1:8088/>。需要更换端口时，可在启动前设置环境变量 `SERVER_PORT`。

在「文档管理」选择 UTF-8 编码的 `.md` 或 `.markdown` 文件（最大 5 MB），然后点击「上传手册」。点击手册名打开详情。状态变为「可提问」后，点击「提问」可输入完整问题，也可以从「按关键词查原文」入口检索原文段落。工作区保存在启动目录的 `data/` 中。

从「上传手册」上传的同名文件各自创建独立手册。更新已有手册时，在目标手册的列表行或详情页点击「上传新版」，文件可以改名。「版本历史」按上传顺序列出文件名和处理状态。新版可提问后才用于新问题，处理失败时可在该版点击「重试」。

每次发送问题或追问时，工作区为范围内每份手册固定本轮使用的版本。在「版本历史」中可以删除未被引用的历史版本。正在作答的轮次会暂时保护范围内的版本，结束后只保护实际引用的版本。已被引用的历史版本可以归档，归档后从「已归档版本」展开查看，原回答中的引用仍可打开完整原文。

第一版工作区升级后，已有手册成为各自的 v1。原会话地址仍可使用，点击引用会打开作答版本的完整原文，并高亮该条引用。

要使用「发送问题」，请在启动应用的终端设置以下环境变量。使用支持 Chat Completions 格式的在线服务，后端会向它发送本次问题和选中手册的相关片段。

| 环境变量 | 值 |
| --- | --- |
| `MANUAL_MODEL_URL` | 服务商的完整 HTTPS 请求地址，含 `/chat/completions` 路径 |
| `MANUAL_MODEL_NAME` | 服务商提供的模型标识 |
| `MANUAL_MODEL_KEY` | 该服务的 API 密钥 |
| `MANUAL_MODEL_GRANTS` | [逐个提供方、模型、空间、类别设置费率及许可](docs/model-policy.md)，留空不外发 |
| `MANUAL_MODEL_REVIEWED_TEXT` | 可选，[已审核普通文字版本的摘要清单](docs/model-policy.md#手册资料分级)。留空时单独的 `manual` 许可不足以外发手册 |
| `MANUAL_MODEL_REVIEWED_QUESTIONS` | 可选，单独审核的首轮问题完整原文摘要。仅授 `manual` 时，问题和全部手册版本均须命中各自清单，默认留空 |
| `DELIVERY_REDIS_URL` | 所有调用方共享的模型额度库，单人模式调用模型也需配置 |
| `MANUAL_MODEL_OPS_KEY` | 可选，独立的诊断读取密钥，未配置时关闭 |

配置后启动或重启应用，从已就绪手册点击「提问」。回答中的手册名可打开原文，突出显示引用的段落和相邻上下文。

在文档管理页勾选已就绪手册后，点击「询问所选手册」；也可点击「问全部文档」。聊天页显示本轮查询范围，答案中的引用可打开对应手册。询问全部时以发送问题时已就绪的手册为准，回答期间新就绪的手册从下一次提问开始参与。

回答会逐项显示已核对的结论，等待期间即可点击引用。只有查找正常结束后才列出缺少原文依据的事项；中途失败会提示查找未完成并保留已核对结论。模型服务须支持 Chat Completions 的 `stream: true` 流式响应。

当模型识别出同一适用条件下存在冲突且原文未给出优先规则时，左栏并列展示各处原文及引用，右栏说明无法确定实际生效值。每处引用均由后端核对；冲突的语义判断依赖在线模型。

会话保存在本机 H2 数据库中。首次发送问题后，页面地址包含会话 ID；保留该地址即可在刷新或重新打开后恢复问答顺序和引用，并继续追问。模型会收到最近六轮已完成问答用于理解主题，本轮答案仍须由当前查询范围内的原文支持。回答中刷新会恢复已确认项，未完成的查找会继续同步状态；服务重启后原未完成回答会标明中断。

浏览器验收使用上述 Node.js 版本 和 Playwright。依次运行 `mvn package`、`npm ci`、`npx playwright install chromium` 和 `npm test`。也可设置 `CHROME_PATH` 指向已安装的 Chrome。测试在本机 18081 端口启动独立工作区，并使用 18082 端口的模型替身。

真实模型联调单独运行，不使用本机模型替身：先完成 `mvn package`，确保上表的 Redis 与 `MANUAL_MODEL_*` 环境变量已配置，然后运行 `npx playwright test --config=playwright.live.config.mjs`。使用本机 Chrome 时仍可设置 `CHROME_PATH`；如果使用其他构建包，可用 `MANUAL_TEST_JAR` 指定 JAR 路径。

联调在 18091 端口和独立内存数据库中使用人工编写的测试手册，覆盖单手册缺依据项、连续追问与刷新引用、多文档范围、同条件冲突及不同环境区分，并观察真实流式结果是否在结束前展示引用。测试不会修改工作区原有的手册和会话。结果保存在 `test-results/live-results.json`，包含本次问答事件和流式展示时间；密钥不写入测试文件或结果。

### 在项目内核对实际交付

项目成员在「交付任务」选择需求仓库、填写 GitLab 票据编号，点击「新建任务草稿」。负责人可重新打开草稿，按仓库添加或移除代码 MR、填写目标环境和可选测试配置，保存后点击「确认并开始核对」。开始后核对范围锁定。单个同仓 MR 可指定完整提交号，留空时从当前头提交开始，沿用已有报告及复核流程。跨仓库或多个 MR 的报告在每项要求下列出相关 MR、提交、审批、实现和测试依据。可在票据清单要求末尾、依赖说明前写「（MR：team/frontend!12、team/pay!86）」指定相关 MR。缺少明确对应时按整份清单核对。核对开始后不能缩减已纳入的范围。以「修改建议：」开头且包含已获批要求原文的留言单独展示。跨仓库要求另列联调结果和依据。清单内的 MR 更新后，报告标出变更前后的提交，保留历史判断和无关场景的结果。GitLab 事件触发复核，定期核对补齐漏掉的变化。全部要求通过后任务仍为「进行中」，由现任负责人点击「我已阅读最新完整报告」，再点击「完成交付任务」并二次确认。无论原负责人是否离开，项目创建者均可转交进行中的任务。转交记录保留操作者、原负责人和接手人。接手人按本人权限重新核对，受限成员只能看到整体状态和本人能独立核实的条目。需求票据不可读时，若可读的 MR 描述单独列出该要求，报告仍可展示该仓库能独立核实的改动和 CI 记录，需求审批显示为「待核实」。现任负责人或项目创建者可以填写原因取消进行中的任务。完成或取消后冻结报告并归入「历史任务」。已取消任务不计入成功交付，仍按查看者当前权限显示核对范围与报告。

网页与 API 共用成员会话。以下路径以 `/api/projects/{project}/tasks` 为前缀。

| 操作 | 请求 |
| --- | --- |
| 推荐 MR | `GET /candidates?issueRepositoryId=32&issue=12`。按 GitLab 关联、跨仓库引用（如 `team/docs#12`、`team/pay!86`）和链接推荐。短编号只在本仓库匹配。候选须手动纳入 |
| 复制为新草稿 | `POST /{id}/copy`。需能读取需求。仅复制本人仍可读的 MR、环境和配置，复制者成为新负责人，重新确认后独立核对 |
| 新建草稿 | `POST /drafts` 提交 `{"issue":17}`，可同时填写 mr、environment、configuration 和 sha |
| 跨仓库草稿 | `POST /drafts` 示例 `{"issueRepositoryId":32,"issue":12,"environment":"production","mergeRequests":[{"repositoryId":31,"mr":35},{"repositoryId":21,"mr":86}]}`。修改时携带当前 version 和完整清单，草稿可修改需求仓库和票据。清单与旧 mr 字段互斥 |
| 重新打开 | `GET /{id}` 返回 status、当前可见的 target、sha 和 draftVersion。状态为 DRAFT、IN_PROGRESS、COMPLETED 或 CANCELLED |
| 保存核对范围 | `PUT /{id}/draft` 提交 `{"version":1,"mr":8,"environment":"production","configuration":"","sha":null}`，version 取自最近一次读取的 draftVersion。清空 MR 时传 0 |
| 确认并开始核对 | `POST /{id}/start` 提交 `{"version":2}`。清单遗漏票据明确指定的 MR 时返回 409，草稿可继续编辑。清单为空、缺少目标环境、版本过期或任务已开始时也返回 409 |
| 取消 | `POST /{id}/cancel` 提交 `{"reason":"需求废弃"}`。空白原因返回 400，无权取消返回 403，状态冲突返回 409。操作人、时间和原因保存在 history 中 |
| 明确阅读 | 当前负责人核对完整报告后用 `POST /{id}/read` 记录阅读。创建、开始、详情 GET、刷新和预取都不新增已读 |
| 完成与转交 | 用 `POST /{id}/transfer` 提交接手成员的 `account`。现任负责人用 `POST /{id}/complete` 确认最新报告 |

兼容旧客户端的 `POST /api/projects/{project}/tasks` 仍可按完整核对范围直接创建一项独立的进行中任务。该入口不能修改已有任务。

阅读与完成须分别主动提交，均携带详情顶层的 `responsibilityVersion`，并从最新完整报告返回的 `snapshots` 中取最后一项。单仓同库单 MR 提交 `revision` 和 `sha`。跨仓库或多 MR 提交 `revision` 和完整的 `versions` 数组，每项包含 `repositoryId`、`mr` 和完整 `sha`，顺序不限。

所有任务均由现任负责人查看最新通过的报告后手动确认。转交会清除已阅记录，接手人须亲自阅读并提交，转回原负责人也须重新阅读。后台复核不会标记已阅。非负责人请求返回 403。缺少已阅记录、报告变化、版本不符或仍有未核实事项时返回 409。当前审批接口显示未批准时，历史批准通知不能单独证明当前 MR 已通过。旧客户端请重新加载页面，核对新结果并显式阅读后再确认。完成后 `history` 中的完成事件记录完成人和时间，最后一份快照固定本次确认的报告与提交组合。后续提交会提示「当前版本待核对」，可复制为新草稿另行核对。

票据可用 Markdown 清单逐行列要求，例如 `- [ ] 支付失败最多重试 5 次。`。单项票据也可直接使用描述。依赖写作 `（依赖：要求原文）`，多个依赖用顿号连接。核对会在代码 MR 或关联票据的 MR 中查找逐行对应的获批规格。实现调查引用目标 MR 修订中的新增代码。证据不足时显示「无法确定」。

CI 构建可在 GitLab Job artifacts 根目录发布 `delivery-tests.json`。每行结果绑定场景原文和环境，区分测试配置时填写与任务相同的可选字段 `configuration`。可额外声明 SHA，系统会与 job、pipeline 和目标提交核对。重跑使用各自的 job ID。报告示例为

```json
[{"scenario":"支付失败最多重试 5 次。","environment":"production","result":"pass"}]
```

人工测试可在交付票据或同仓库关联票据留言。首行写「交付测试」，下一行写包含 `scenario`、`environment`、`result` 和完整 `sha` 的 JSON 对象。`result` 可取 `pass` 或 `fail`。受限票据的记录按阅读者的 GitLab 权限展示。若报告之间存在分歧，可在通过的构建结果中附加 `correction` 对象，使用 `report` 指定被纠正引用的 SHA-256 摘要，`reason` 说明原因。若失败事件归属有误，失败报告须记录事件标识 `observation` 和原归属 `subject`。在该构建的 `delivery-trace.json` 数组中提供相同事件标识、实际归属 `actualSubject`、相同提交、场景、环境、配置及纠正记录。旧结果留在历史快照。

联调测试可使用同样的 CI 文件或「交付测试」留言，以 `versions` 列出该场景实际参与的仓库 ID、MR 编号与完整提交号。顺序不限，必须与该要求涉及的版本集合、场景原文、目标环境和配置完全一致。以下示例为一条人工联调记录的 JSON 部分。

```json
{
  "scenario": "联调失败后最多重试 5 次。",
  "environment": "production",
  "configuration": "blue",
  "versions": [
    {"repositoryId": 31, "mr": 12, "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
    {"repositoryId": 21, "mr": 12, "sha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}
  ],
  "result": "pass"
}
```

单仓测试分别通过时，缺少匹配联调记录的跨仓库要求仍待测试。报告的 `integrationTest` 和 `integration` 分别给出联调结果及证据。相同条件下的通过与失败同时保留，需解释差异并复测。

项目问答中的「上线了吗」会展示可读任务的决定、部署和测试依据。负责人在票据中的「今晚先上线，明天补测。」可作为决定引用。实际部署以 GitLab 对应 SHA 和环境的成功记录为准。多仓库任务按仓库、MR 和提交分别列出部署状态。按分支或小业务筛选时，同号 MR 分仓匹配。重开历史问答时按当前权限重新核实各项依据，受限的联合结论会隐藏。


## 生产部署与交付核对排障

在仓库根目录运行 `mvn package`，再运行 `docker build -t delivery-assistant:<发布版本> .`。Compose 使用同一应用镜像运行 Java 和它通过标准输入输出启动的 Python 工作进程。设置 `DELIVERY_IMAGE` 为构建出的版本或镜像摘要，并从部署密钥存储注入 `DELIVERY_DB_PASSWORD`、`DELIVERY_TOKEN_KEY` 和[模型许可及服务配置](docs/model-policy.md)，另按需注入独立的运维诊断密钥。自托管 GitLab 另设 `DELIVERY_GITLAB_URL`。使用 `docker compose up -d --wait` 启动，默认入口在本机 8088 端口，`DELIVERY_PORT` 可改端口。首次导入二版数据时，在首个账号注册前将已停机的 `manuals.mv.db` 放入 `legacy` 卷，确保应用 UID 10001 可读。

成员在项目的交付报告或失败提示中复制运行标识。任务 API 在响应头 `X-Delivery-Run` 返回相同标识。维护者运行 `docker compose logs app | grep -F "delivery_run=$run_id "` 核对该次请求。定时重新核对的入口步骤为 `scheduled-refresh`。日志按步骤记录 GitLab 工具、审批资料检索、Python 调查及模型调用。`ms` 是该步骤的耗时，外层步骤包含内层耗时。`attempt` 从 1 开始计每次模型请求的尝试，`tokens` 取服务商返回的本次总用量，-1 表示未获得用量。按同一运行中全部模型尝试统计已知用量，保留缺失标记。

| 维护者看到的记录 | 成员看到的结果与操作 |
| --- | --- |
| `queue/backlog` 后出现 `queue/ok` | 请求已取得执行名额，网页继续核对。 |
| `queue/busy` | HTTP 429 和 `Retry-After`，网页提示积压，可重新核对。 |
| `gitlab-*/timeout` 或上游 HTTP 504 | HTTP 504，网页提示取材超时。本轮事务回滚，取材恢复后可重试。 |
| `model/retry` 后出现第 2 次 `model/ok` | 同一核对继续，报告显示最终结果。工作进程中断时返回 HTTP 503。 |

每个 Java 实例默认允许 4 个并发交付核对，等候名额最多 2000 毫秒。用 `DELIVERY_TASK_CONCURRENCY`、`DELIVERY_TASK_QUEUE_WAIT_MS` 和 `DELIVERY_GITLAB_TIMEOUT_MS` 调整实例配置。常规运行记录只输出随机标识、固定步骤、结果和数值。

## 备份、恢复与发布回退

以下命令在有 Docker Compose v2 的 Linux 主机上从仓库根目录执行。备份保存 PostgreSQL 中的手册、会话、成员、加密连接、核对快照、任务和检查点。将归档存放到受控的备份存储，另存原发布镜像摘要、Compose 配置、部署密钥和二版 H2 原文件。恢复 GitLab 取材需要原 `DELIVERY_TOKEN_KEY` 以及仍有效的个人凭据。

1. 在发布窗口暂停入口写入，指定正在服务的 Compose 项目名。停应用后留存回退点。

   ```sh
   export COMPOSE_PROJECT_NAME=delivery
   previous_image=$(docker inspect --format '{{.Image}}' "$(docker compose ps -q app)")
   docker image tag "$previous_image" delivery-assistant:rollback-point
   docker compose stop app
   sh ops/recovery.sh backup /backups/delivery-before-upgrade.dump
   ```

2. 恢复演练或候选升级使用一个新的 Compose 项目名及独立数据库卷。保留原实例，在验收期间给新实例分配独立端口。脚本在空目标库中以单事务执行恢复；成功后再启动应用。

   ```sh
   export COMPOSE_PROJECT_NAME=delivery-candidate DELIVERY_PORT=8089
   export DELIVERY_IMAGE="${CANDIDATE_IMAGE:?请提供已构建的候选镜像标签或摘要}"
   sh ops/recovery.sh restore /backups/delivery-before-upgrade.dump
   docker compose up -d --wait
   test "$(docker inspect --format '{{.Image}}' "$(docker compose ps -q app)")" = "$(docker image inspect --format '{{.Id}}' "$DELIVERY_IMAGE")"
   ```

3. 候选版本启动或业务验收失败时停止候选应用，重新选择已保存的发布镜像，将同一备份恢复到新的回退项目。原服务已停止后，可将回退实例接到原入口。

   ```sh
   docker compose stop app
   export COMPOSE_PROJECT_NAME=delivery-rollback DELIVERY_PORT=8088
   export DELIVERY_IMAGE=delivery-assistant:rollback-point
   sh ops/recovery.sh restore /backups/delivery-before-upgrade.dump
   docker compose up -d --wait
   ```

4. 重新登录，用原书签打开旧会话，点击引用检查版本和高亮，复查已完成报告的代码链接。用另一账号检查成员范围，在未完成任务核对目标版本与测试环境。记录恢复至就绪和业务验证完成的耗时，再放行写入。若切换后已经接受新写入，先保全并核对这段增量，再决定回退点。

在专用测试机执行 `npm run test:release` 可复验批准判定、权限、版本错配、任务误关及 Compose 实际恢复。先按上述步骤构建并设置 `DELIVERY_IMAGE`，准备现有 Playwright、Java、Python 和 Redis 测试环境。单独演练运行 `npx playwright test -c playwright.release.config.mjs`，默认占用本机 18928 端口，使用随机命名的 Compose 项目、独立数据卷和本地 GitLab、模型替身。用例从二版样本生成 H2 文件，执行导入、备份、新卷恢复、失败升级与回退，核对每张业务表的行数。结果和耗时写入 Playwright 输出目录的 `recovery.json`。
