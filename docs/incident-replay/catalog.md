# GitLab 七批历史案例

这里收录有修订提交和现存回归用例的缺陷。批次链接保留原始审查结论、当时适用的需求范围和联调限制。未实现的后续任务、代码风格意见与环境问题不计作业务缺陷。一个测试可以覆盖多条风险，测试数、案例数和独立盲审数分别统计。

| 批次 | 触发场景和后果 | 案例 |
| --- | --- | --- |
| [1](../../.scratch/gitlab-oauth/batch-1-review.md) | 新身份无权访问原仓库时，OAuth 迁移可能覆盖可用的旧连接。 | [oauth-legacy-preserve](oauth-legacy-preserve.json) |
| [1](../../.scratch/gitlab-oauth/batch-1-review.md) | 同路径镜像可能继承旧仓库的审批与历史。 | [repository-identity](repository-identity.json) |
| [1](../../.scratch/gitlab-oauth/batch-1-review.md) | 原 MR 不可读后，仍能读需求的负责人可能看不到草稿编辑器。 | [draft-hidden-mr](draft-hidden-mr.json) |
| [1](../../.scratch/gitlab-oauth/batch-1-review.md) | 新项目填错仓库路径时可能无法更正。 | [correct-unverified-path](correct-unverified-path.json) |
| [2](../../.scratch/gitlab-oauth/batch-2-review.md) | GitLab 不可用时，本地取消操作可能回滚。 | [cancel-during-outage](cancel-during-outage.json) |
| [2](../../.scratch/gitlab-oauth/batch-2-review.md) | 不换行空格可能满足取消原因必填条件。 | [cancel-blank](cancel-blank.json) |
| [2](../../.scratch/gitlab-oauth/batch-2-review.md) | 手动授权的自查 ID 含小数时可能被截断后误认成同一人。 | [gitlab-numeric-id](gitlab-numeric-id.json) |
| [2](../../.scratch/gitlab-oauth/batch-2-review.md) | 断开旧项目连接后，刷新或同步可能重新启用个人授权。 | [disconnect-pause](disconnect-pause.json) |
| [2](../../.scratch/gitlab-oauth/batch-2-review.md) | 重新加入项目时直接提问可能在首次同步前暂停。 | [first-query-after-rejoin](first-query-after-rejoin.json) |
| [3](../../.scratch/gitlab-oauth/batch-3-review.md) | 还能读取项目元数据但无代码权限时，仓库路径可能仍展示。 | [repository-tree-access](repository-tree-access.json) |
| [3](../../.scratch/gitlab-oauth/batch-3-review.md) | 同步分页中途过期可能丢弃可用的刷新凭据。 | [oauth-mid-sync-expiry](oauth-mid-sync-expiry.json) |
| [3](../../.scratch/gitlab-oauth/batch-3-review.md) | 首次读取发现撤权时，本地文档也被拦截。 | [local-search-after-revoke](local-search-after-revoke.json) |
| [3](../../.scratch/gitlab-oauth/batch-3-review.md) | 没有仓库关联的项目可能无法发现个人授权已撤销。 | [revocation-empty-project](revocation-empty-project.json) |
| [3](../../.scratch/gitlab-oauth/batch-3-review.md) | 原仓库仍用旧令牌时，新增仓库可能不显示。 | [legacy-plus-personal](legacy-plus-personal.json) |
| [4](../../.scratch/gitlab-oauth/batch-4-review.md) | 更换 GitLab 实例时旧连接接口返回 500。 | [gitlab-instance-switch](gitlab-instance-switch.json) |
| [4](../../.scratch/gitlab-oauth/batch-4-review.md) | 4 月 1 日的检索预览曾带入 4 月 2 日的批准记录。 | [historical-cutoff](historical-cutoff.json) |
| [4](../../.scratch/gitlab-oauth/batch-4-review.md) | 非首仓失权后立即同步，已打开的原文和摘要可能残留。 | [sync-preview-revocation](sync-preview-revocation.json) |
| [4](../../.scratch/gitlab-oauth/batch-4-review.md) | 一个成员无法访问的事件可能导致其他人重复处理。 | [duplicate-sync-event](duplicate-sync-event.json) |
| [5](../../.scratch/gitlab-oauth/batch-5-review.md) | 选定仓库后简短追问可能丢失从正文提取的 MR 范围。 | [follow-up-scope](follow-up-scope.json) |
| [5](../../.scratch/gitlab-oauth/batch-5-review.md) | 查看者读到空审批规则时可能沿用原负责人的审批人和规则。 | [viewer-approval](viewer-approval.json) |
| [5](../../.scratch/gitlab-oauth/batch-5-review.md) | 新提交可能沿用旧规则通过的结论而被标记已审。 | [new-commit-review](new-commit-review.json) |
| [5](../../.scratch/gitlab-oauth/batch-5-review.md) | 已指定仓库时，普通的 CI/CD 短语可能被识别为仓库。 | [slash-in-question](slash-in-question.json) |
| [5](../../.scratch/gitlab-oauth/batch-5-review.md) | 一个依赖仓库不可见时，独立可读的条目也被隐藏。 | [partial-mr-visibility](partial-mr-visibility.json) |
| [6](../../.scratch/gitlab-oauth/batch-6-review.md) | CI 文件仍可读但里面的原始结果已移除时，历史报告可能仍显示通过。 | [ci-record-recheck](ci-record-recheck.json) |
| [6](../../.scratch/gitlab-oauth/batch-6-review.md) | 解除首仓后其余仓库可以检索，问答却反复暂停。 | [detach-primary](detach-primary.json) |
| [6](../../.scratch/gitlab-oauth/batch-6-review.md) | 断开期间改名的原仓库无法重开旧引用。 | [reconnect-renamed](reconnect-renamed.json) |
| [6](../../.scratch/gitlab-oauth/batch-6-review.md) | 标题写无需联调的独立要求可能被误分成跨仓库要求。 | [independent-requirement](independent-requirement.json) |
| [6](../../.scratch/gitlab-oauth/batch-6-review.md) | 显式更正仓库后，旧问题标题可能保留失权仓库路径。 | [conversation-title-revoke](conversation-title-revoke.json) |
| [6](../../.scratch/gitlab-oauth/batch-6-review.md) | 无法读取需求仓库时，成员可能看不到前端 MR 自身可证明的独立条目。 | [ticket-inaccessible](ticket-inaccessible.json) |
| [7](../../.scratch/gitlab-oauth/batch-7-review.md) | 回到曾经失败的组合时，可能只凭仍可见的通过结果完成。 | [rollback-failed-evidence](rollback-failed-evidence.json) |
| [7](../../.scratch/gitlab-oauth/batch-7-review.md) | 确认期间先读取的前端审批被撤回后旧报告仍可能完成。 | [final-confirm-approval](final-confirm-approval.json) |
| [7](../../.scratch/gitlab-oauth/batch-7-review.md) | 确认读取后端证据期间前端出现新提交，旧确认可能生效。 | [final-confirm-version](final-confirm-version.json) |
| [7](../../.scratch/gitlab-oauth/batch-7-review.md) | 移除新版强制审批规则可能使完成报告里的原判断变成待核实。 | [frozen-approval](frozen-approval.json) |

回放前检查本机有完整 Git 历史，按[盲审流程](README.md)隔离输入。原始案例中的检查问题用于日常开发，匿名审查不能提前查看本表或判定标准。
