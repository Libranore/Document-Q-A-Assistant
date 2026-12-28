# 历史案例与回归验证

从[七批案例目录](catalog.md)查找场景。执行 `npm run risk-review` 查看本次涉及的案例，再按[验证与交付检查](../agents/verification.md)选择测试范围。

每个已确认的缺陷保留一份脱敏 JSON。先查同类案例，复用原有回归测试。提交或审查修正时说明触发条件、影响、根因、漏检场景和预防措施。用同一用例核对缺陷版和修复版，记录失败断言与通过结果。缺少历史构建或执行环境时写明限制。

## 仓库关联与升级

改动仓库关联、连接状态或旧凭据读取时，核对状态展示和实际读取是否使用相同的 GitLab 实例。覆盖保留实例的正常重启，也覆盖换实例后路径和仓库编号恰好相同的情况。按[测试环境说明](../../README.md)准备依赖后执行下列命令。

```sh
mvn package
npx playwright test tests/repository-upgrade.spec.mjs
```

[实例切换案例](gitlab-instance-switch.json)记录了[第四批验收](../../.scratch/gitlab-oauth/batch-4-review.md)中的连接异常。2026-12-19 复验只运行了其中的实例切换用例。旧版 `1a9f693` 返回 500，当前基线 `c8ecd5d` 通过。未单独验证同步时间。

## 代码审查回放

用相同背景分别审查缺陷版和修复版。审查者只能看到一份输入。评分者先保留两份原始结论，再对照案例的 `review.rubric` 逐项判定。回归测试验证软件行为，盲审评分衡量审查者能否识别目标问题。两者分别记录。

安装了本机 `incident-replay` 技能时，可在仓库根目录用 PowerShell 运行。Claude Code 用户将下方路径中的 `.codex` 换成 `.claude`。脚本依赖 Node.js 18+ 和本地 Git 历史。

```powershell
$tool = "$HOME/.codex/skills/incident-replay/scripts/replay.mjs"
node $tool check
$run = node $tool pack gitlab-instance-switch
```

`check` 只校验记录和测试锚点。`pack` 将本地代码快照写入临时目录，分配时只交付 `inputs` 下的单个文件。评审结束后，评分者根据 `key.json` 在 `scores.json` 填写是否报告目标缺陷的布尔值 `reported` 和判定依据 `reason`，运行 `node $tool score $run`。保留脱敏结论后清理临时快照。

### 2026-12-19 首次盲审

使用两次独立的 Codex 审查，均只看各自版本的 `RepositorySync.java` 和案例中相同的业务提示。按首次入库的评分标准，已绑定实例不匹配是本轮目标。

| 快照 | 审查发现 | 评分 |
| --- | --- | --- |
| 缺陷版 `1a9f693` | 指出连接状态未比对项目绑定的实例，切换后可能继续显示旧连接 | 命中 |
| 修复版 `413afc5` | 提出尚未绑定实例的旧数据在核实失败后可能残留连接状态 | 另一种触发条件，待验证，不计为目标误报 |

本轮命中 1/1，漏报 0，对照误报 0/1。单个案例无法估计总体准确率。后续审查应区分已绑定实例发生变化和历史数据从未绑定实例这两类情况。
