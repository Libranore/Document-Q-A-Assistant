# 问答模型许可与诊断

升级前逐条批准模型、空间、资料类别及价格上限。空配置拒绝外发，仍可查阅本地手册、已授权检索结果及原文。滚动切换前停止旧工作进程，避免旧协议与新额度窗口混用。

## 服务端配置

`MANUAL_MODEL_GRANTS` 用英文分号分隔各条许可。每条由五列组成，依次为完整请求地址、模型名、空间、逗号分隔的类别、每计价单位最高微美元单价。将下例中的地址、模型名、项目 ID 和费率换成审批值。

```text
https://example.invalid/v1/chat/completions|approved-model|personal|manual|4
https://example.invalid/v1/chat/completions|approved-model|00000000-0000-0000-0000-000000000001|question,log|4
```

- 地址和名称须与 `MANUAL_MODEL_URL`、`MANUAL_MODEL_NAME` 完全相同。仅允许 HTTPS，回环替身可用 HTTP。禁止重定向。禁止在地址中嵌入凭据。`MANUAL_MODEL_KEY` 只用于提供方认证。
- 个人手册及历史要求 `personal` 的 `manual` 许可。项目查证只向规划模型传入问题，使用实际项目 ID 和 `question`。演示项目为 `payment-replay`。交付核对要求项目的 `code` 许可。每条许可要独立覆盖所有命中的类别。只在回环测试环境允许 `projects` 通配项目和零费率，禁止将回环代理用作外发通道。
- 检查实际输入及历史，遇凭据或未提交草稿特征时停止。标记代码与可识别代码片段还需 `code`。日志还需 `log`，发送前去除地址、邮箱、账号等可识别值。不能安全重写的对象键拒发。文本识别无法替代资料分级。无法确认内容安全时不应授权该类资料。证据仍由 Java 按权限取得。
- 在 Java 端配置 `DELIVERY_REDIS_URL`。按系统与用户正文的 UTF-8 字节数，加 256 个封装单位和输出上限预占整个窗口费用。费率须覆盖输入和输出最大单价，无法确认时不配置。默认每 60 秒最多 60 次，含重试。`DELIVERY_MODEL_WINDOW_MS` 和 `DELIVERY_MODEL_LIMIT` 调整窗口和次数。`MANUAL_MODEL_SPEND` 默认每窗口 1000000 微美元，`MANUAL_MODEL_CONCURRENCY` 默认 8，按接口和凭据共享。耗尽时项目问答等待，个人问答提示查阅原文。Redis 不可用时无法取得许可。
- 默认正文上限 `MANUAL_MODEL_CONTEXT` 为 160000 字节，输出 `MANUAL_MODEL_OUTPUT` 为 4096 Token，单次调用 `MANUAL_MODEL_TIMEOUT` 为 20000 毫秒，最高 40000。个人每次最多检索 64 本手册，模型只调用一次，项目规划最多两次，项目查证步骤沿用 `DELIVERY_INQUIRY_STEP_BUDGET`。交付核对至多四次，含重试。模型必须支持 `max_tokens`。
- Compose 通过部署环境注入模型变量。限制部署密钥的读取权限，勿把凭据、模型输入、正文或诊断密钥写入日志。更改后重启应用。

## 按轮次定位

本人从会话读取进度和可读证据。运维凭单独随机生成的 `MANUAL_MODEL_OPS_KEY` 访问 `GET /api/diagnostics/turns/{轮次 UUID}`，仅经受信网络和加密传输，在 `X-Diagnostic-Key` 请求头中提供。至少 32 个字符，留空禁用。普通登录或项目管理资格均不能替代诊断授权。个人用历史轮次 ID，项目用问答返回的 ID。响应只含脱敏诊断，按尝试分列，引用标识进行摘要处理。预占不作为真实账单。未上报的用量或费用为 null。超时可能计费，不自动改用其他供应商。
