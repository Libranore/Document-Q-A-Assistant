# 多任务并行开发

协调者在项目根目录执行命令，开发者只编辑分配给自己的工作目录。需要 Git、Node.js 20+、Java 17、已缓存项目依赖的 Maven。Windows 需要 JAVA_HOME 指向 JDK。Git 工作树共享仓库与操作系统权限，只运行已审阅且可信的本地构建和脚本。

## 先看依赖

```powershell
npm run parallel -- plan ai-workbench
```

只读分析[任务单](issue-tracker.md)。支持普通和加粗的 Status、Blocked by。无前置可省略 Blocked by。任务编号使用 01、02 等字符串。缺失状态、重复编号、未知前置和循环都会阻止排期。

- waves 是依赖图的理论批次。历史 GitLab 功能的 23 张任务单可复算为 7 批。
- ready 只包含状态为 ready-for-agent 且直接依赖都有验收证据的任务。比如 02 验收后即可启动 03 和 04，无须等 01 或 13。
- blocked 给出未满足的依赖和任务状态。任务单的标签本身不记录是否已完成。回看旧项目时要核对历史验收文档，不能只看 ready 就重新派工。

## 明确写入范围

在 `.scratch/<功能名>/parallel.json` 保存当前分工。以下是格式示例，路径、资源及验收结论按实际任务填写。不要直接复用示例中的验收结论。

```json
{
  "accepted": {"02": "对应验收记录的位置、版本及已通过的项目"},
  "tasks": [
    {"id": "03", "files": ["src/Account.java"], "resources": ["个人授权状态"]},
    {"id": "04", "files": ["tests/token.spec.mjs"], "resources": ["令牌切换测试数据"]}
  ]
}
```

accepted 要覆盖已验收项的前置链。工具检查非空和依赖完整性，协调者核对证据的真实性及当前基点是否已包含前置成果。使用精确相对文件路径，新增、删除也要声明。重名、父子路径、共享资源重叠均拒绝并行。两个文件修改同一个对外协议时，给它们声明同一资源，或由一个人先定接口。应用内的数据锁仍需单独设计。

本次工具开发的[任务分工](../../.scratch/parallel-development/parallel.json)留作历史样例。已经转交的文件不应再次派工。当前目录存在未提交目标时，open 会保护这些文件并报错。

## 执行一批

将下面的“功能名”替换为实际目录名。每一步成功后再继续。一个仓库同一时间只维护一个写入批次。

```powershell
npm run parallel -- plan 功能名
npm run parallel -- open 功能名
```

open 在同一 HEAD 创建独立的 detached Git 工作树。把输出 dir 下对应编号的绝对目录、基点、需求、接口约定、文件清单和验收用例交给开发者。工作树只包含已提交内容。主目录的未提交依赖、任务说明、技能和配置不会被自动复制。如依赖未提交代码，先协调可用基点，或在主目录串行完成。

开发者在各自目录实现并运行任务专属检查，保留未暂存改动，向协调者报告实际文件与测试结果。停止编辑后，协调者核对差异，再执行下列命令。

```powershell
npm run parallel -- smoke 功能名
npm run parallel -- integrate 功能名
npm run parallel:verify
```

- smoke 分别在每个工作树离线 Maven 构建，使用独立 target、临时目录、H2 内存库和系统分配的回环端口。每个实例写入一份合成手册，等全部写入后分别查询，确认只能读到自己的手册和原文。检查不访问真实模型、GitLab 或生产数据库。它仅覆盖本地手册模式，任务自己的业务测试仍要执行。
- integrate 核对任务说明、基点、实际文件、暂存状态及上次冒烟的补丁指纹。先检查整组补丁，再写入主工作区，不提交或推送。改动后要重跑 smoke。基点或分工变化时保留现场，先备份任务差异再重新排期。
- parallel:verify 按高风险对集成结果运行完整[项目验证](verification.md)，包括历史回归和[本地问答评估](../../evals/README.md)。此阶段复用固定端口，不要同时从多个目录启动完整验证。测试人员复核结果，规范和需求分别独立审查，人工决定由人作出。

## 收尾

```powershell
npm run parallel -- close 功能名
npm run gate
```

在任务成果已转交、尚未继续改写相关文件时关闭工作树。未动工可直接 close。关闭逐个核对已转交的补丁，保留各任务 target 到输出目录的 `<编号>-target`，并保留 report.json。临时目录可能被系统清理，重要证据另存。未转交、改动不一致或存在其他忽略文件时保留现场，禁止强制删除。close 不代表验收。

中断时用 `git worktree list` 和 `git rev-parse --git-common-dir` 核对工作树及公共 Git 目录内的 parallel-development.json。锁文件记录协调进程 PID，确认进程已退出且无其他协调者后才能处理遗留锁。不要把未提交的任务目录直接删除。
