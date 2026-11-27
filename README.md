# 项目手册工作区

安装 JDK 17 和 Maven 3.6.3 或以上版本，在项目根目录运行 `mvn spring-boot:run`，打开 <http://127.0.0.1:8088/>。需要更换端口时，可在启动前设置环境变量 `SERVER_PORT`。

在「文档管理」选择 UTF-8 编码的 `.md` 或 `.markdown` 文件（最大 5 MB），然后点击「上传手册」。点击手册名打开详情。状态变为「可提问」后，点击「提问」即可按关键词查找当前手册的原文段落。工作区保存在启动目录的 `data/` 中。

要使用「发送问题」，请在启动应用的终端设置以下环境变量。使用支持 Chat Completions 格式的在线服务，后端会向它发送本次问题和选中手册的相关片段。

| 环境变量 | 值 |
| --- | --- |
| `MANUAL_MODEL_URL` | 服务商的完整 HTTPS 请求地址，含 `/chat/completions` 路径 |
| `MANUAL_MODEL_NAME` | 服务商提供的模型标识 |
| `MANUAL_MODEL_KEY` | 该服务的 API 密钥 |

配置后启动或重启应用，从已就绪手册点击「提问」。回答中的手册名可打开原文，突出显示引用的段落和相邻上下文。

浏览器验收使用 Node.js 20+ 和 Playwright。依次运行 `mvn package`、`npm ci`、`npx playwright install chromium` 和 `npm test`。也可设置 `CHROME_PATH` 指向已安装的 Chrome。测试在本机 18081 端口启动独立工作区，并使用 18082 端口的模型替身。
