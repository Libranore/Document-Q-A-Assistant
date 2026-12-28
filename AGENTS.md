## Agent skills

### Issue tracker

需求和任务保存在 `.scratch/<功能名>/`，读写规则见 [任务管理](docs/agents/issue-tracker.md)。

多任务开发先按[并行开发说明](docs/agents/parallel-development.md)核对依赖、验收证据、文件和共享资源。只读排期用 `npm run parallel -- plan 功能名`。并行实施使用独立工作树，合入后执行 `npm run parallel:verify`，再按项目规则审查和放行。

### Triage labels

任务使用五个默认状态标签，含义见 [任务分类](docs/agents/triage-labels.md)。

### Domain docs

全项目共用一份术语表，架构决策记录在 `docs/adr/`，使用规则见 [领域文档](docs/agents/domain.md)。

### 缺陷复盘

修复缺陷或复核相关行为时，查阅[历史案例与回归验证](docs/incident-replay/README.md)。独立盲审只读取分配的样本。

### 验证与交付

涉及模型、提示词、检索、问答范围、上下文或工具行为时，按[问答行为评估](evals/README.md)核对样本和退化。完整验证默认只跑本地替身。真实模型仅按本次明确授权的数据和轮次单独运行。

开发前用 `npm run risk-review` 核对范围，按实际业务影响补充风险。完成改动后执行 `npm run verify`，交付前按[验证与交付检查](docs/agents/verification.md)核对审查证据并运行 `npm run gate`。自动验证和最终放行分别报告。只读咨询和匿名盲审不执行开发流程。

### 开发批次复盘

开发批次开始时用 `npm run retro -- --summary` 查看待复验措施。验证时追加 `-- --batch <批次编号>`，同批返工保持编号。完成或返工时按[开发批次复盘](docs/workflow-retro/README.md)补齐可核实证据并重算。首次人工验收只记录实际决定。
