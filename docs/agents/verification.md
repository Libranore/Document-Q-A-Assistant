# 验证与交付检查

在仓库根目录运行。沿用 [README 的本地测试环境](../../README.md)，使用 Node.js 20+、Java 17、Maven、Redis、项目 Python 环境及 Chromium。先安装项目依赖。找不到系统 Redis 或浏览器时设置 `REDIS_SERVER`、`CHROME_PATH`，本机虚拟环境在 `.venv` 时可以自动识别 Python。仅使用独立测试数据库。

```powershell
npm run risk-review
npm run verify
npm run gate
```

默认比较 HEAD 和完整工作区，包含暂存、未暂存和未忽略的新文件，略过未跟踪的 IDEA 元数据。分支审查给前两个命令附加同一个 `-- --base <基点提交>`，可用 `git merge-base HEAD <目标分支>` 找共同祖先。没有改动时执行全套自动化检查。交付检查复用最后一次验证的范围。部分暂存同一文件会阻止放行。工作区验证无法证明单独提交部分文件后也符合条件，请在与实际交付一致的工作区运行。

## 决定范围

[多任务并行开发](parallel-development.md)的分支冒烟只证明隔离运行和手册回读。合入后在主目录执行 `npm run parallel:verify` 强制完整回归。不要在多个工作树并发启动使用固定端口的项目全套测试。

先读变更和关联需求，再看路径建议。路径给出最低等级。一个低风险文件也可能影响重要判断，例如隐藏拒绝提示的样式。发现更高风险时给前两个命令追加 `-- --risk high` 或 `-- --risk medium`，不能调低路径等级。`-- --full` 可扩大测试范围。

| 等级 | 典型影响 | 自动检查 | 额外证据 |
| --- | --- | --- | --- |
| low | 普通文档与样式 | Git 差异、案例锚点、验证工具自测与脚本语法 | 界面改动需 visual |
| medium | 普通功能、测试与审查规则 | 关联用例或完整回归，纯说明可只做静态检查 | independent 独立审查 |
| high | 身份、授权、交付、存储、Agent、构建、评估集和门禁 | Maven 构建、完整 Playwright 默认套件和本地问答评估 | standards 规范审查、spec 需求审查、human 人工确认 |

涉及实际界面或页面原型时核对 visual。发布恢复、真实环境脚本和无自动用例的案例分别核对 recovery、live、manual。若需要真实 GitLab、模型、升级、PostgreSQL、恢复或其他专项验证，按任务验收标准另行执行并写明结果，未完成则相应审查不能通过。默认套件使用本地替身。未设 `DELIVERY_PREVIOUS_JAR` 的重启测试不能作为跨版本升级证据。

## 查看结果

同批开发和返工用 `npm run verify -- --batch <批次编号>` 关联多轮验证。每轮单独归档，见[开发批次复盘](../workflow-retro/README.md)。复盘与放行分别检查。

完整验证会用同一构建运行[问答行为评估](../../evals/README.md)，按场景核对八项指标和历史回归。可通过 `npm run eval:ai` 单独检查。本流程不会调用真实模型。单独执行的报告不能替代本轮验证。

`npm run verify` 不提交或推送。每次运行在 `target/quality-gate/` 保存最近的 report.json 及按运行 ID 隔离的构建副本和结果。不要并发运行，默认端口和 Maven 输出目录共享。自动验证依次执行，失败后剩余步骤标记 not-run。Playwright 的失败、跳过、不稳定、空运行或缺少关联案例均阻止通过。未满足环境条件时单独说明原因。用 `npm run test:quality` 可单独测试门禁规则。

需要额外证据时，打开输出提示中的 `<运行 ID>/review.json`。根据实际审查结论填入对应的 passed 布尔值、reviewer 和 evidence，保留 run 与 fingerprint。证据应能定位到本轮评审结论、验收结果或修正依据。没有结论保留 null，有阻断问题写 false。两路审查由不同审查者分别核对规范和需求，人工确认只能记录实际收到的决定。严禁将自动通过代填为人工确认。

`npm run gate` 重新计算范围、风险、工作区内容和暂存状态，逐项核对本轮证据。有缺项、改动或验证失败时返回非零。修复后重新验证。手工证据属于本地记录，脚本无法鉴别签署人身份。此命令供交付前执行，不修改 Git 钩子或远端分支策略。
