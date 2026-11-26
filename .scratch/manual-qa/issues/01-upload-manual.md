# 01: 上传手册并看到它就绪

Status: ready-for-agent
Blocked by: None (can start immediately)

**What to build:** 在本机运行的 Spring Boot 单人工作区上传 Markdown 项目手册，用户能在文档管理页跟踪每份手册何时可以提问。

从浏览器中的单人工作区验收：

- [x] 上传两份有效的 Markdown 手册后，管理页分别列出它们，可从列表打开各自的详情。
- [x] 上传后依次显示「已接收」「处理中」「可提问」。只有手册正文已可检索时才开放其提问入口。
- [x] 在处理中刷新页面，仍能找到同一份手册及最新状态；处理完成后显示「可提问」。
