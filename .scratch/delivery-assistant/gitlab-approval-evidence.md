# GitLab 文档版本与批准记录核查

2026-12-02 对公开项目 `gitlab-org/cli` 做只读历史回放。以下结果来自实际 API 返回。实时事件部分仅核对 GitLab 文档。

## 同一文档改版前后都有批准记录

MR !3346 的 GraphQL 系统记录依次出现个人批准、推送新提交和再次出现的个人批准。分别按提交读取 `AGENTS.md`，旧提交 `24b4cd70` 的文件对象为 `18b486d9`，新提交 `08314c28` 的文件对象为 `304c5ce4`，证实文件内容有变化。批准系统记录描述的是对 MR 的操作，需用同时期的提交记录定位文档版本。仅凭个人批准记录无法证明当时所有审批规则均已满足。[首次批准](https://gitlab.com/gitlab-org/cli/-/merge_requests/3346#note_3409281389) · [文档改动](https://gitlab.com/gitlab-org/cli/-/commit/08314c288df5ef157a2202864e4690458b7c6f73) · [后续批准](https://gitlab.com/gitlab-org/cli/-/merge_requests/3346#note_3411159990)

## MR 新增提交时文档可能相同

MR !4563 的 `docs/source/repo/list.md` 在 `65e7de97` 和 `60ad1f9f` 两个提交中的文件对象均为 `4b58406a`。审批摘要返回 `approved=true`、要求 2 人、尚缺 0 人。系统记录显示两次个人批准、新增提交、又一次个人批准。摘要描述查询时的状态；历史判断还需对应时点的规则和事件。[MR 活动记录](https://gitlab.com/gitlab-org/cli/-/merge_requests/4563) · [审批 API](https://docs.gitlab.com/api/merge_request_approvals/)

## 复查方法与边界

1. 通过 GraphQL 读取 `project(fullPath: ...).mergeRequest(iid: ...).discussions.nodes.notes.nodes` 的 `system`、`createdAt`、`body` 和 `id`；回放时按时间排序，并检查分页。此例匿名 REST notes 和 versions 请求返回 401，GraphQL 能读取上述公开系统记录。
2. 从提交系统记录确定候选 SHA，用 Repository Files API 按路径和 SHA 读取 `blob_id`。分别保留 MR、提交与文件内容的标识。
3. 实时接入需再用受控测试仓库验证实际投递和恢复。官方文档区分个人批准与整体获批，并说明部分审批重置不会触发 webhook。缺少历史证据时标记缺口，不能用当前快照补写历史。[GitLab Webhook 事件](https://docs.gitlab.com/user/project/integrations/webhook_events/#merge-request-events)
