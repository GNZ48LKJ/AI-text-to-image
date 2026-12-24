# 仓库维护说明

- 本仓库是公开的 **AI 扩图工作台（空白版）**。只提交空白版程序源码、打包脚本和文档。
- 禁止提交：`providers.json`、任何 API Key/令牌、Cookie、个人网关地址、历史图片、自用版安装包或含个人配置的构建产物。
- 运行时源码在 `app/`；Windows 安装脚本在 `packaging/`；发布脚本在 `scripts/`。
- 每次发布更新必须：
  1. 同步更新 `VERSION`、`app/package.json` 的 `version`、`CHANGELOG.md` 中文版本记录；
  2. 运行 `.\scripts\release.ps1 -RuntimeDir <Electron 运行时目录>`；
  3. 确认 GitHub Release 已创建并上传新的空白版安装包附件；
  4. 验证空白版首次启动没有任何预置接入，且安装/重装不会丢用户已有数据。
- `scripts/release.ps1` 只从环境变量 `GITHUB_TOKEN`（或参数 `-Token`）读取令牌，不要把令牌写入文件、Git remote URL 或日志。
- 安装包二进制不提交到 Git，统一放到 GitHub Release 附件；`dist/`、`build/`、`.build-tools/` 已被 `.gitignore` 忽略。
