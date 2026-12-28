# 两位开发者使用 Codex 协作

共享开发分支为 `codex/ai-workbench-v1`。两人各自使用 GitHub 账号、独立检出和任务分支。Git 同步已提交并推送的文件。Codex 对话、本机技能、环境变量、数据库、target 和 .workflow-retro 不随之同步。交接信息放在任务单、PR 和本目录，禁止粘贴密钥或生产数据。

## B02 本批分工

2026-12-22，项目负责人将 B02（ai-workbench-b02）三张票全部交给已加入仓库的协作开发者。项目负责人负责审查、合入与人工验收。本批只实现下表内容，其他批次继续按批次表授权。

| 任务 | 建议分支 | 核对重点 |
| --- | --- | --- |
| [03 首页到只读任务摘要](issues/03-summary.md) | `codex/ai-workbench-03-summary` | 先验权再计数，摘要、预取、返回不改变已读、快照和交付事件 |
| [04 入门、邀请与项目成员](issues/04-membership.md) | `codex/ai-workbench-04-membership` | 未接受邀请不进入聚合，仅创建者管理成员，移除后跨标签失效 |
| [05 个人 GitLab 身份管理](issues/05-identity.md) | `codex/ai-workbench-05-identity` | 只读授权、续期与解绑，安全回跳，换号后清除受限预览 |

- 开工先读 [B01 验收记录](#b01)，核对 [parallel.json](parallel.json) 的文件范围和实际接口。新增文件名为初始分工，可在开工前据实调整。未登记路径先确认唯一写入方。排期中的 ready 只是依赖判断，本批以 tasks 为准。
- 先约定 03 的成员与授权失效处理、04 的空间导航和 05 的 OAuth 回跳。04 负责外壳入口，05 提供独立身份组件。公共会话、传输层、样式、路由、构建配置与共享测试夹具如需变动，协调后在单一分支串行处理。每张票应能独立编译，跨票接线留给集成步骤。
- 从最新远端开发分支创建独立任务分支。若采用本地 parallel 工具，其 detached 工作树仅用于隔离，按项目流程转交补丁，再从各自任务分支发 PR。固定端口的完整回归只在一处运行。草稿 PR 的目标为 `codex/ai-workbench-v1`，禁止直接推送共同分支、自动合并或提前开发 B03。

## 第一次加入

有写权限后可直接在仓库建任务分支。首次检出使用以下命令，然后在 Codex 打开克隆出的文件夹。先读 [handoff](handoff.md) 和 [项目规则](../../AGENTS.md)，按 [验证环境](../../docs/agents/verification.md) 准备本机依赖。项目 npm 脚本已入库，个人技能须各自安装。

```sh
git clone --branch codex/ai-workbench-v1 https://github.com/Libranore/Document-Q-A-Assistant.git
cd Document-Q-A-Assistant
npm ci
npm run parallel -- plan ai-workbench
```

已有检出时先检查 git status，保留未提交工作。执行 `git fetch origin`，再从最新远端开发分支创建自己的任务分支。

## 领取和合入

1. 协调人先核实正式验收决定，再维护 [parallel.json](parallel.json) 的 accepted、任务和精确文件分工。每张票确定一名负责人。锁文件、数据库迁移、会话接口、共享组件等有交集时指定一人负责或错开合入。不同机器的本地锁互不相通。
2. 确认分工后，两人在各自仓库运行下列命令。把 NN 和 short-name 替换为任务编号与描述。一个分支只处理一张已分配的票。

```sh
git fetch origin
git switch -c codex/ai-workbench-NN-short-name origin/codex/ai-workbench-v1
```

3. 按项目规则实现、自测并检查差异。仅暂存本票文件，提交后运行 `git push -u origin HEAD`。在 GitHub 建草稿 PR，目标分支选择 `codex/ai-workbench-v1`，写明 Ticket、验收结果、共享接口变动和待确认项。交给另一人审查。
4. 有新改动合入时，在干净的个人任务分支运行 `git fetch origin` 和 `git merge origin/codex/ai-workbench-v1`，解决冲突后复验并推送。下一张票从最新开发分支重新创建分支。不要用强推覆盖对方的提交。
5. 合入后由协调人在干净的集成检出执行 `git pull --ff-only`，按 [交接流程](handoff.md) 统一回归、复盘、独立审查和核对人工放行。需要看整个批次的差异时指定批次开始前的共同基点。不要用单票测试或 PR 合并代替人工验收。

## B01

- 01 工作台入口和 02 旧页显式阅读与存量迁移已实现，8 项技术标准均已验证。2026-12-22，项目负责人明确确认两票首次人工验收通过，对应提交 `45a79d04e201bf8fd83df3cd0bc3b0cf50fae1be`。见 [01 验收清单](issues/01-entry.md) 与 [02 验收清单](issues/02-explicit-read.md)。
- 原始基线 c8ecd5d。首轮因新增测试语法错误中止，修正后两轮完整验证通过。最终开发工作区运行 9fbee46e-0a60-436a-91ae-2a4245b15f05，浏览器 153/153，历史及本批案例 38 条，本地问答 19/19。独立规范、需求、视觉和恢复审查通过。当时门禁等待 human，现已按实际决定登记。
- 真实旧 JAR、H2、PostgreSQL + pgvector、审计失败回滚和并发完成已验证。首次镜像演练暴露 GitLab 替身重启丢失仓库编号的问题，固定合成仓库编号后两轮恢复与回退通过，核对 38 张表。未调用真实模型或使用生产数据。
- 上述结果对应开发时的工作区。原始验证报告和签署记录留在执行机器。新检出按自身基点重新验证。后续重点检查只读摘要不会授予阅读、权限变化、取证期间换版和替身重启后稳定身份。
