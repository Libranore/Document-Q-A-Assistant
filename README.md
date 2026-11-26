# 项目手册工作区

安装 JDK 17 和 Maven 3.6.3 或以上版本，在项目根目录运行 `mvn spring-boot:run`，打开 <http://127.0.0.1:8088/>。需要更换端口时，可在启动前设置环境变量 `SERVER_PORT`。

在「文档管理」选择 UTF-8 编码的 `.md` 或 `.markdown` 文件（最大 5 MB），然后点击「上传手册」。点击手册名打开详情。状态变为「可提问」后，点击「提问」即可按关键词查找当前手册的原文段落。工作区保存在启动目录的 `data/` 中。

浏览器验收使用 Node.js 20+ 和 Playwright。依次运行 `mvn package`、`npm ci`、`npx playwright install chromium` 和 `npm test`。也可设置 `CHROME_PATH` 指向已安装的 Chrome。测试在本机 18081 端口启动独立工作区。
