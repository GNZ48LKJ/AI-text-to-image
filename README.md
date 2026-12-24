# AI 扩图工作台（空白版）

面向 Windows 10 / 11 x64 的桌面图像工作台，支持 **文生图**、**图生图** 和自定义 OpenAI 兼容网关接入。

> 空白版不包含任何 API 配置、密钥或历史图片，首次启动后请自行添加接入。

## 下载

请到本仓库的 [Releases](https://github.com/GNZ48LKJ/AI-text-to-image/releases) 页面下载最新的 Windows 安装包（`.exe`）。

- 安装包自带运行环境，无需安装 Node.js。
- 安装为当前用户级安装，会创建桌面和开始菜单快捷方式。
- 配置与历史记录保存在 `%APPDATA%\ai-outpaint-console-clean\data`，重装或卸载默认保留。

## 功能

- **文生图**：填写提示词、选择模型和比例/分辨率，生成后查看、下载和回看历史。
- **图生图**：上传或粘贴原图，在画布中拖动/缩放，添加最多 6 张参考图，支持蒙版扩图、结果合成和下载。
- **接入配置**：添加任意 OpenAI 兼容网关，填写 Base URL、API Key、接口路径和模型；支持「测试连接」「获取模型」「识别能力」。
- **数据管理**：配置保存到本地 `providers.json`，任务历史保存到本地 `history/`。

## 本地运行（开发）

需要 Node.js 20+：

```powershell
cd app
npm start
```

或安装 Electron 后：

```powershell
cd app
npm run desktop
```

## 构建空白版安装包

构建需要：

- Windows 10/11 x64
- PowerShell 7+
- Electron 45.x Windows x64 运行时目录（目录里需有 `electron.exe` 或打包后的 `AI扩图工作台.exe`、`icudtl.dat`、`resources.pak`、`locales/` 等）
- 联网下载 NSIS 3.12（脚本会自动下载并校验 SHA-256）

```powershell
.\packaging\build.ps1 -RuntimeDir "C:\path\to\electron\dist"
```

输出文件：`dist\AI-Outpaint-Blank-v<版本>-x64.exe`。

## 发布新版本

1. 更新 `app/` 中的代码。
2. 同步更新 `VERSION`、`app/package.json` 的 `version` 和 `CHANGELOG.md`（增加 `## vX.Y.Z — 日期` 小节）。
3. 设置 GitHub 令牌（只放在环境变量中，不要写入仓库）：

```powershell
$env:GITHUB_TOKEN = "<你的 GitHub Token>"
.\scripts\release.ps1 -RuntimeDir "C:\path\to\electron\dist"
```

脚本会自动：构建空白版安装包 → 提交代码 → 创建/推送 `vX.Y.Z` 标签 → 创建 GitHub Release 并上传安装包附件。

> 只提交空白版源码。**绝对不要提交** `providers.json`、任何 API Key、个人历史图片或自用版安装包。

## 数据与隐私

- 空白版不包含任何内置密钥；你填写的密钥只保存在本机 `%APPDATA%\ai-outpaint-console-clean\data\providers.json`。
- 请求只会发送到你自己的「接入配置」中填写的网关地址。
- 生成的图片与提示词会保存在本机历史目录，便于回看。
