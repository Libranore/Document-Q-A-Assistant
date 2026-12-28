# AI 研发工作台 V1 · 开发交接

**B01 已通过人工验收。当前交给协作开发者的是 [B02](batches.md#b02) 的 03、04、05 三张票。** [验收依据](collaboration.md#b01)和[分工](parallel.json)已登记。排期工具列出的其他可启动任务不属于本批。

[双人协作和 B01 验证摘要](collaboration.md) · [正式规格](spec.md) · [57 张 Ticket 索引](ticket-plan.md) · [23 个开发批次](batches.md)

## 新会话启动指令

首次打开项目时可将以下指令发给 Codex。

> 我是负责 B02 的协作开发者。请先核对 Git 状态和远端 `codex/ai-workbench-v1` 的最新基点，阅读 AGENTS.md、.scratch/ai-workbench/ 下的 handoff.md、collaboration.md、batches.md、03–05 任务单和相关规格、设计、ADR、原型与历史案例。按下方流程检查分工和共享资源，在独立任务分支实施 B02（ai-workbench-b02），仅做 03、04、05。只用合成数据和本地替身。按项目规则验证、独立审查并复盘，向 `codex/ai-workbench-v1` 提交草稿 PR，交由项目负责人审查合入。不得自行合并或代签人工验收。

| 版本 | 批次入口 | 联合验收 |
| --- | --- | --- |
| V1.0 工作台基础重构 | [B01](batches.md#b01) | [B07 · Ticket 17](batches.md#b07) |
| V1.1 AI 工作体验增强 | [B08](batches.md#b08) | [B16 · Ticket 40](batches.md#b16) |
| V1.2 工作效率与可靠性 | [B17](batches.md#b17) | [B23 · Ticket 57](batches.md#b23) |

## 开工前先核对工作区

- B01 的原始代码基线为 `c8ecd5d`。双人协作从 `origin/codex/ai-workbench-v1` 的最新约定提交分支，先查 `git status --short --branch` 和 `git rev-parse --short HEAD`，保留其他改动。
- [项目规则](../../AGENTS.md)、[任务管理](../../docs/agents/issue-tracker.md)和[并行开发说明](../../docs/agents/parallel-development.md)适用于全部批次。先读[任务索引](ticket-plan.md)，再查[批次表](batches.md)与对应的独立 Ticket。以正式规格和已确认 ADR 约束业务行为，任务单记录直接阻塞，批次表约定本次范围。

## 每批执行方法

1. **核对就绪状态**　在仓库根目录运行 `npm run retro -- --summary`、`npm run parallel -- plan ai-workbench` 和 `npm run risk-review`。查看[待复验措施](../../docs/workflow-retro/README.md)及[历史案例](../../docs/incident-replay/catalog.md)。排期工具给出的 16 个理论层与 23 个开发批次用途不同。核实已验收任务及其前置链，再按实际证据维护分工，不能仅凭 `ready-for-agent` 开工。
2. **明确范围与资源**　按任务单核对接口、可编辑文件、迁移、端口和测试数据。使用 risk-review、parallel-development 和适用的 TDD 流程。并行实施时按项目规则在 `parallel.json` 登记真实证据和当批精确分工，使用隔离工作树。固定端口的完整验证放在合入后执行。
3. **验证与复盘**　下表以 B02 为例。项目命令只接受小写批次标识，后续从批次表原样复制，返工沿用原标识。普通验证与并行合入验证按实际情况选用。涉及模型、提示词、检索、范围或工具行为时按 [AI Evals](../../evals/README.md)核对本地结果。真实模型须当次明确授权数据与轮次。确认缺陷时按[历史回放](../../docs/incident-replay/README.md)保留修复前后证据。
4. **审查与交接**　按[验证与交付检查](../../docs/agents/verification.md)完成独立审查并核实人工决定，按[批次复盘](../../docs/workflow-retro/README.md)保留首次验收及返工记录。逐票说明已验证、未运行和待补证据，重新核对下一批前置。未经授权不提前实施其他批次。

| B02 执行时点 | 仓库根目录命令 |
| --- | --- |
| 普通开发完成后 | `npm run verify -- --batch ai-workbench-b02` |
| 并行合入后 | `npm run parallel:verify -- --batch ai-workbench-b02` |
| 补齐本批可核实证据后 | `npm run retro -- --batch ai-workbench-b02` |
| 交付前核对门禁 | `npm run gate` |

## 已确认的技术方向

第一轮 Q126–Q131 确认开发分离与生产初期同源、shadcn/ui + Tailwind CSS、Context + reducer 和 TanStack Query、模块化单体、RocketMQ 与本地消息表、正式报告显式已读。保留未来微服务选项。

第二轮 Q132–Q138 全部确认，详见 [ADR 0009](../../docs/adr/0009-workbench-persistence-and-concurrency.md)。Q132 最终选 F，V1 采用 PostgreSQL + pgvector，实测后按需评估独立向量库。请区分现有的特征哈希向量、待评估的语义模型和未来的存储扩容，勿将后两项当作已实现功能。

第三轮 Q139–Q147 确认 Java + Python LangGraph、普通 RAG 与 Agentic RAG、只读优先的工具目录及受控并行、统一 Embedding 接口、父子分块、三路召回、RRF 候选方案和按需重排序。Q147 选 C，使用 Elasticsearch。详见 [ADR 0010](../../docs/adr/0010-agent-and-hybrid-retrieval.md)。V1.1 从推荐与项目问答接入，V1.2 扩展到全局搜索与索引切回。具体模型、分词与排序参数待评估。

## 文件索引

| 文件 | 优先查阅的内容 |
| --- | --- |
| [技术架构设计](technical-design.md) | 模块、前端选型、状态、传输、构建、迁移与回退 |
| [接口与数据设计](interface-design.md) | 查询与命令、权限、交付并发、问答、存储、回归矩阵 |
| [异步与恢复设计](async-design.md) | [ADR 0008](../../docs/adr/0008-workbench-async-events.md)、RocketMQ、并发、故障演练与微服务演进条件 |
| [产品共识](product-consensus.md) | 用户、定位、工作空间及最终决策 |
| [路线图](product-roadmap.md) | V1、V1.5、V2–V5 的关系 |
| [V1 三批范围](v1-scope.md) | P0、P1、复用和新增范围 |
| [交互要求](interaction-requirements.md) | 页面、布局、导航、主题和原型清单 |
| [业务规则](business-rules.md) | 简报、待办、交付、团队知识、通知 |
| [AI 要求](ai-requirements.md) | 会话、上下文、参考资料、回答、检索、反馈 |
| [安全要求](security-requirements.md) | 权限、数据外发、后台恢复、成本、性能和评估 |
| [七条验收路径](acceptance-scenarios.md) | 共享样例、步骤、预期和历史回归线索 |
| [后续能力](deferred-features.md) | V1.5 协同文档、未来范围和暂缓项 |

## 设计依据与范围

- Q113 确认三个交付版本。Q117–Q118 确认[完整 V1 高保真原型](prototype/README.md)与 [React + TypeScript](../../docs/adr/0007-react-workbench.md)。原型快照分支为 `codex/ai-workbench-v1-prototype`。以 Q123–Q125 为准，默认 A 双栏首页，吸收 B 的项目分组和 C 的待办列表加详情。用户已认可整体方向，真实操作舒适度须逐批复验。
- 现有入口见 [projects.html](../../src/main/resources/static/projects.html)、[projects.js](../../src/main/resources/static/projects.js)。核对[术语表](../../GLOSSARY.md)和[架构决策](../../docs/adr/)，不得把模拟角色、数据、费用或性能目标当成已验证事实。
- 分别验收草稿与正式证据、提醒与处理、共享状态与个人权限、原型与真实实现。关键规则变更须同步共识、规格、相关任务及验收路径。V1.5 协同文档、V2 主动分析及后续阶段均不进入本次 V1 开发范围。
