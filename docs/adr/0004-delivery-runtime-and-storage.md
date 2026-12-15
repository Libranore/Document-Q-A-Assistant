# 研发交付助手采用 Java 管理业务与权限，Python 执行 Agent 工作流

项目从本机单人问答扩展到多人协作与持续交付核对。Spring Boot 负责业务数据、权限、GitLab 只读工具及知识检索，Python 使用 LangGraph 编排运行并调用对话模型，统一通过 Java 工具接口读取业务证据。目标数据库采用 PostgreSQL 和 pgvector；Python 数据库角色仅处理任务队列、运行状态和检查点。团队以额外维护一个运行进程的成本换取可独立演进的 Agent 工作流和统一的证据授权入口。

目标部署另设 Redis，供 Python Worker 共享对话模型调用额度，供 Java 知识库加速重复查询。Java 在返回证据前按当前权限读取对应版本的原文和审批记录。任务队列、检查点和向量索引由 PostgreSQL 持久化。

第二版沿用 [ADR 0001](./0001-local-manual-storage.md) 的 H2 工作区，升级至目标架构时一次性迁移历史数据，并保留版本与引用定位。
