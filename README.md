# 项目手册工作区

## 私有项目与 GitLab 审批历史

从首页进入「私有项目」。在下节所列 PostgreSQL、Python 和模型配置基础上，设置服务端密钥 `DELIVERY_TOKEN_KEY`（32 个随机字节的 Base64 编码）。可用 PowerShell 7 的 `[Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))` 生成，保存到部署环境的密钥存储。各次启动使用同一密钥。GitLab 默认使用 gitlab.com，自托管实例通过 `DELIVERY_GITLAB_URL` 指定 HTTPS 根地址。

1. 创建者注册、创建项目，并邀请已注册的同事。成员在自己的「我的项目」页接受邀请。项目内问答链接只能由当前仍在项目中的提问者打开。
2. 创建者输入已有仓库的完整路径，例如 `group/subgroup/project`。每位成员各自连接拥有 `read_api` 读取权限的个人令牌。首次连接读取可见 MR 的差异版本、其中涉及的 Markdown 文档、系统审批 Note 和可见的当前审批规则。
3. 创建者将页面给出的接收地址和 Secret token 配置到 GitLab 项目的 Merge request events Webhook。该地址必须能从 GitLab 访问。项目页显示个人连接状态及上次成功时间。收到变更后会按 MR 更新，默认每两分钟完整对账；失败保留上次成功时间。
4. 输入问题并按需选择日期，例如「2026-04-08支付失败时重试几次」。日期框使用上海时区，也支持在问题中写完整年月日。点击答案中的文档链接可以核对指定提交及审批人员，展开后可阅读可访问的其他版本。

API 使用会话 cookie。向 `POST /api/accounts` 注册或向 `POST /api/account-session` 登录，请求体均为 `{"account":"账号","password":"密码"}`。创建项目使用 `POST /api/projects`。以下路径均以 `/api/projects/{id}` 为前缀。

| 操作 | 路径及参数 |
| --- | --- |
| 邀请、接受、移除 | `POST /members` 提交 account，`POST /accept` 提交空对象，`DELETE /members/{account}` 移除 |
| 仓库与成员连接 | `POST /repository` 提交 repository，`POST /connection` 提交本人的 token，`GET /connection` 查状态 |
| 查证、重开、展开 | `POST /questions` 提交 question 和可选 asOf，`GET /conversations/{id}` 重开。读取 citations 中的 href 并附加 `?expand=true` 可展开历史 |

验证范围和可复用的预期结果见[审批时间线验收记录](.scratch/delivery-assistant/approval-validation.md)。

## 多人资料与二版升级

多人模式使用装有 pgvector 的 PostgreSQL。管理员可预先运行 `CREATE EXTENSION vector`，或允许应用账号在首次启动时创建扩展。未设置 `DELIVERY_JDBC_URL` 时仍可按下文启动单人 H2 工作区。

升级前先停止二版应用，备份 H2 文件。默认从原 `SPRING_DATASOURCE_URL`（缺省为 `jdbc:h2:file:./data/manuals`）读取。若移动过数据文件，首次注册前设置 `DELIVERY_LEGACY_URL`，并按需设置 `DELIVERY_LEGACY_USER` 和 `DELIVERY_LEGACY_PASSWORD`。首个成功注册的账号在同一事务内接收二版手册、所有版本、段落、会话和轮次。每类记录都核对数量，导入失败可修复后重新注册。迁移结果保存在 `workspace_import`。旧会话书签和原文偏移沿用，原 H2 文件可供回退。

- 在「我的项目」接受邀请后即可建文件夹、上传 Markdown 或移动文档。选择「个人手册版本」可把该版分享到项目。项目中可以打开已分享版本，后续个人修订可再次主动分享。
- 在「查找依据」或「个人问答」输入业务用语，可以限定分支、合并请求、票据或小业务。创建者可以校正模块名称或排除目录。搜索结果可预览命中段落；回答中的链接固定到版本与偏移。开发暂缓和恢复采用当前成员可读的 MR 作者或经办人通知，生效条件另引对应版本原文。
- GitLab 断连后仍可查个人手册及共享资料。再次打开原问答、搜索结果或引用时，按本人当前权限重新读取证据。
- 项目 API 支持 `GET /search?q=...`、`GET /businesses`、`GET /decisions?business=...`。向 `POST /questions` 提交可选的 `scope` 对象，字段为 `branch`、`mr`、`issue`、`business`。用 `POST /shares` 提交个人 `manual` ID 与 `version`，用 `DELETE /connection` 断开本人的连接。创建者可用 `POST /index/rebuild` 重建当前可读资料的检索向量。当前检索结合关键词、业务别名与 256 维散列向量的余弦相似度。返回的检索配置、版本、命中数及原文位置可用于回放比较。
- 自动化验收使用两个独立应用端口覆盖单人与多人模式。可将 `DELIVERY_TEST_JDBC_URL` 指向专用 PostgreSQL，另用 `MIGRATION_TEST_JDBC_URL` 指向一个空的迁移测试库，数据库账号均沿用 `DELIVERY_TEST_DB_USER` 和 `DELIVERY_TEST_DB_PASSWORD`。运行 `npm test` 即可复验。

## 中断恢复、共享模型额度与检索缓存

项目页「个人问答」列出本人待继续的问题。打开后可查看已核验原文、待查事项和中断原因。点击「继续」会按本人当前权限恢复同一会话。API 可用 `GET /conversations` 找回未完成的问题，再用 `POST /conversations/{id}/resume` 恢复。回答中的 `run` 包含状态、已完成步骤、待查事项、模型调用次数和累计额度等待毫秒数。

启动多人服务前，准备 Redis，并令所有 Worker 与 Java 指向同一个 `DELIVERY_REDIS_URL`（默认 `redis://127.0.0.1:6379/0`）。同一模型接口和凭据共享 `DELIVERY_MODEL_LIMIT` 次额度，窗口为 `DELIVERY_MODEL_WINDOW_MS` 毫秒，默认每 60 秒 60 次。每次模型重试单独申请额度。窗口已满的项目问答会自动等待并继续。Redis 连续三次不可用时，模型步骤暂停，项目检索仍可使用 PostgreSQL。

`DELIVERY_INQUIRY_STEP_BUDGET` 设置每次执行允许完成的步骤数，默认 3。`DELIVERY_INQUIRY_LEASE_MS` 默认 90000 毫秒，服务失联且租约过期后可重领。检查点和引用持久化在项目数据库中。

相同检索可复用 90 秒内的候选位置。检索响应的 `metrics` 报告本次是否命中、执行混合检索的次数及该阶段耗时（微秒）。用 `GET /search?q=...&cache=false` 对照同一工作负载，或用 `DELIVERY_SEARCH_CACHE=false` 关闭整个实例的检索缓存。

回归测试需要可执行的 `redis-server`，可以用 `REDIS_SERVER` 指定绝对路径。Playwright 会启动独立的临时 Redis。运行 `npx playwright test tests/inquiry-runtime.spec.mjs` 验证中断、续查、额度和缓存。设置 `DELIVERY_RUNTIME_TEST_JDBC_URL` 可让故障演练服务使用独立的 PostgreSQL 测试库，账号与其他 PostgreSQL 用例相同。

## 支付项目决定查证（02、03）

从首页进入「项目决定查证」。这里使用人工编写的 GitLab 历史回放样本。评审成员可读取正式环境和沙箱，沙箱成员只能读取沙箱。每次提问都由 Python 的 LangGraph 工作流调用对话模型识别所问的决定、环境和是否需要补查理由。Java 根据登录会话限定工具可读范围，按文档版本核验原文、审批规则和批准人数，保存回答、引用和运行记录。

在已有 JDK、Maven 和 `MANUAL_MODEL_URL`、`MANUAL_MODEL_NAME`、`MANUAL_MODEL_KEY` 配置的终端，为回放单独准备一个可创建表的空 PostgreSQL 数据库。在项目根目录用 PowerShell 7 运行以下命令。首次启用会创建回放数据表并装入样本，后续启动沿用该库。启用多人模式时，个人手册与会话也保存到该数据库。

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

配置后启动或重启应用，从已就绪手册点击「提问」。回答中的手册名可打开原文，突出显示引用的段落和相邻上下文。

在文档管理页勾选已就绪手册后，点击「询问所选手册」；也可点击「问全部文档」。聊天页显示本轮查询范围，答案中的引用可打开对应手册。询问全部时以发送问题时已就绪的手册为准，回答期间新就绪的手册从下一次提问开始参与。

回答会逐项显示已核对的结论，等待期间即可点击引用。只有查找正常结束后才列出缺少原文依据的事项；中途失败会提示查找未完成并保留已核对结论。模型服务须支持 Chat Completions 的 `stream: true` 流式响应。

当模型识别出同一适用条件下存在冲突且原文未给出优先规则时，左栏并列展示各处原文及引用，右栏说明无法确定实际生效值。每处引用均由后端核对；冲突的语义判断依赖在线模型。

会话保存在本机 H2 数据库中。首次发送问题后，页面地址包含会话 ID；保留该地址即可在刷新或重新打开后恢复问答顺序和引用，并继续追问。模型会收到最近六轮已完成问答用于理解主题，本轮答案仍须由当前查询范围内的原文支持。回答中刷新会恢复已确认项，未完成的查找会继续同步状态；服务重启后原未完成回答会标明中断。

浏览器验收使用 Node.js 20+ 和 Playwright。依次运行 `mvn package`、`npm ci`、`npx playwright install chromium` 和 `npm test`。也可设置 `CHROME_PATH` 指向已安装的 Chrome。测试在本机 18081 端口启动独立工作区，并使用 18082 端口的模型替身。

真实模型联调单独运行，不使用本机模型替身：先完成 `mvn package`，确保上述三个 `MANUAL_MODEL_*` 环境变量已配置，然后运行 `npx playwright test --config=playwright.live.config.mjs`。使用本机 Chrome 时仍可设置 `CHROME_PATH`；如果使用其他构建包，可用 `MANUAL_TEST_JAR` 指定 JAR 路径。

联调在 18091 端口和独立内存数据库中使用人工编写的测试手册，覆盖单手册缺依据项、连续追问与刷新引用、多文档范围、同条件冲突及不同环境区分，并观察真实流式结果是否在结束前展示引用。测试不会修改工作区原有的手册和会话。结果保存在 `test-results/live-results.json`，包含本次问答事件和流式展示时间；密钥不写入测试文件或结果。

### 在项目内核对实际交付

项目成员在「交付任务」选择 GitLab 票据、代码 MR 和 GitLab 环境名。可填写 MR 的完整提交号，留空时从当前头提交开始。进行中的任务随 MR 新提交复核，完成操作会冻结版本。项目创建者可在负责人离开后转交任务。API 与网页使用同一成员会话，入口为 `/api/projects/{project}/tasks`，详情、完成和转交分别使用 `GET /{id}`、`POST /{id}/complete` 和 `POST /{id}/transfer`。

票据可用 Markdown 清单逐行列要求，例如 `- [ ] 支付失败最多重试 5 次。`。单项票据也可直接使用描述。依赖写作 `（依赖：要求原文）`，多个依赖用顿号连接。核对会在代码 MR 或关联票据的 MR 中查找逐行对应的获批规格。实现调查引用目标 MR 修订中的新增代码。证据不足时显示「无法确定」。

CI 构建可在 GitLab Job artifacts 根目录发布 `delivery-tests.json`。每行结果绑定场景原文和环境，区分测试配置时填写与任务相同的可选字段 `configuration`。可额外声明 SHA，系统会与 job、pipeline 和目标提交核对。重跑使用各自的 job ID。报告示例为

```json
[{"scenario":"支付失败最多重试 5 次。","environment":"production","result":"pass"}]
```

人工测试可在交付票据或同仓库关联票据留言。首行写「交付测试」，下一行写包含 `scenario`、`environment`、`result` 和完整 `sha` 的 JSON 对象。`result` 可取 `pass` 或 `fail`。受限票据的记录按阅读者的 GitLab 权限展示。若报告之间存在分歧，可在通过的构建结果中附加 `correction` 对象，使用 `report` 指定被纠正引用的 SHA-256 摘要，`reason` 说明原因。若失败事件归属有误，失败报告须记录事件标识 `observation` 和原归属 `subject`。在该构建的 `delivery-trace.json` 数组中提供相同事件标识、实际归属 `actualSubject`、相同提交、场景、环境、配置及纠正记录。旧结果留在历史快照。

项目问答中的「上线了吗」会展示可读任务的决定、部署和测试依据。负责人在票据中的「今晚先上线，明天补测。」可作为决定引用。实际部署以 GitLab 对应 SHA 和环境的成功记录为准。
