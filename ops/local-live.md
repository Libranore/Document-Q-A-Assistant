# 本机 GitLab 联调环境

这台电脑的 Docker Desktop 中已部署 `delivery-live`。服务只监听本机回环地址。测试仓库使用合成数据，问答会调用 `MANUAL_MODEL_*` 指定的真实模型，可能产生费用。不要在未确认数据使用范围前导入内部资料。

## 打开已部署的示例

1. 在项目根目录运行下面的命令。仅在自己的终端查看密码，不要把输出发给他人。

   ```powershell
   powershell.exe -NoProfile -File .\ops\local-live.ps1 accounts
   ```

2. 用 `demo` 登录[交付助手](http://127.0.0.1:8088/projects.html)，打开「支付交付联调」。可提问「正式环境支付失败后最多重试几次？」并追问「为什么？」。点击「查看交付任务」可核对审批、实现及测试证据。
3. 用 `lab-author` 或 `lab-reviewer` 登录 [GitLab](http://127.0.0.1:18890/users/sign_in)，查看[需求 #1](http://127.0.0.1:18890/lab-author/delivery-lab/-/issues/1) 和[合并请求 !1](http://127.0.0.1:18890/lab-author/delivery-lab/-/merge_requests/1)。两人分别负责提交和审批。示例尚无正式环境测试证据。

## 日常管理

先启动 Docker Desktop。在项目根目录按需选择一条命令。

| 操作 | PowerShell 命令 |
| --- | --- |
| 查看容器状态 | `powershell.exe -NoProfile -File .\ops\local-live.ps1 status` |
| 停止服务并保留数据 | `powershell.exe -NoProfile -File .\ops\local-live.ps1 stop` |
| 重新启动 | `powershell.exe -NoProfile -File .\ops\local-live.ps1 up` |

GitLab 启动需要几分钟，等登录页可打开后再同步。助手和 GitLab 共用网络，两个端口都显示在 GitLab 容器名下。应用镜像为本机的 `delivery-assistant:live-local-v1`。数据保存在 Docker 命名卷中，未导入旧的 H2 数据库。

凭据和加密密钥保存在当前 Windows 用户的 `%LOCALAPPDATA%\DeliveryAssistant\live\credentials.xml`，由 Windows 加密保护。保留此文件和数据卷。脚本的 `init` 仅初始化密钥和容器，不能重建示例项目。日常使用无需运行它。

助手使用 `lab-reviewer` 的 `read_api` 令牌，2027-06-13 到期。到期前可在该账号下创建新的只读令牌，在助手项目页更新个人 GitLab 连接，确认同步成功后撤销旧令牌。
