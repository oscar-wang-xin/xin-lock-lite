<p align="center">
  <img src="src-tauri/icons/icon.png" alt="xin-lock-lite 图标" width="128">
</p>

<h1 align="center">xin-lock-lite</h1>

<p align="center">
  记录密码与 API Key 的本地加密记事本<br>
  xin-lock-lite · 鑫锁.lite · 数据只保存在你的电脑上
</p>

<p align="center">
  <img alt="Version" src="https://img.shields.io/badge/version-0.1.3-blue">
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey">
  <img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-green">
  <img alt="Tauri" src="https://img.shields.io/badge/Tauri-2-24c8db">
</p>

<p align="center">
  <a href="README.en.md">English</a> | 简体中文
</p>

---

## 简介

xin-lock-lite（中文名：**鑫锁.lite**）是一款跨平台（Windows / macOS / Linux）的本地加密密码记事本，用来记录日益增多的网站密码、各类 API Key 与账号信息。

它像一个随手可用的纸质笔记本：按标签页整理，逐行记录，支持行首标签、删除线、查找替换和快捷输入。区别在于，保存之前内容会先用你的主密码加密，并且始终只留在本机。

不需要注册账号，不需要联网，也不会向任何服务器发送数据。主密码只由你自己记住，**软件不会保存主密码，也不会把它写入任何文件**；每次解锁时由你输入主密码，临时计算解密所需的密钥。

> 它是一款本地密码记事本，不提供浏览器自动填充或云端同步。请妥善保管主密码或恢复密钥：忘记主密码可以用恢复密钥重置，两者都丢失后将无法解密账册。

## 功能

| 功能 | 说明 |
| --- | --- |
| 密码与密钥记录 | 一个加密账册集中保存网站密码、API Key、访问令牌和账号备注 |
| 纸质风格编辑器 | 行首标签、删除线、行号、查找替换与快捷输入栏，记录起来像写字一样自然 |
| 快捷命令排序 | 拖动快捷输入栏中的命令即可调整顺序并自动保存，`/` 命令与行首 `+` 菜单始终保持同一顺序 |
| 多标签页 | 用不同页签分隔工作与个人账号，支持重命名、关闭确认和页签搜索 |
| 本地加密存储 | 使用主密码解锁；忘记主密码时可用恢复密钥重置 |
| 自动锁定 | 空闲后自动锁定；锁屏期间限制连续输错密码 |
| 滚动备份 | 每次保存自动保留最近 2 份备份，可从备份恢复 |
| 主题与外观 | 浅色 / 深色两套默认主题，可调整字体、字号、行距、墨色和规则线 |
| 数据目录 | 首次启动可选择数据目录，之后可迁移或恢复默认位置 |

## 界面截图

<p align="center">
  <img src="assets/screenshot-light.png" alt="xin-lock-lite 浅色主题界面" width="800">
</p>

<p align="center">
  <img src="assets/screenshot-dark.png" alt="xin-lock-lite 深色主题界面" width="800">
</p>

## 下载

当前版本 `v0.1.3` 发布在 [GitHub Releases](https://github.com/oscar-wang-xin/xin-lock-lite/releases/tag/v0.1.3)：

| 平台 | 文件 | 说明 |
| --- | --- | --- |
| Windows x64 | [`xin-lock-lite_0.1.3_x64-setup.exe`](https://github.com/oscar-wang-xin/xin-lock-lite/releases/download/v0.1.3/xin-lock-lite_0.1.3_x64-setup.exe) | NSIS 安装包，按当前用户安装，无需管理员权限 |
| Windows x64 | [`xin-lock-lite-v0.1.3-win-x64-portable.zip`](https://github.com/oscar-wang-xin/xin-lock-lite/releases/download/v0.1.3/xin-lock-lite-v0.1.3-win-x64-portable.zip) | 便携版，解压后直接运行 `xin-lock-lite.exe` |
| macOS Universal | [`xin-lock-lite_0.1.3_universal.dmg`](https://github.com/oscar-wang-xin/xin-lock-lite/releases/download/v0.1.3/xin-lock-lite_0.1.3_universal.dmg) | 同时支持 Apple Silicon 与 Intel；打开后将 鑫锁.lite 拖入「应用程序」 |
| Linux x64 | [`xin-lock-lite_0.1.3_amd64.deb`](https://github.com/oscar-wang-xin/xin-lock-lite/releases/download/v0.1.3/xin-lock-lite_0.1.3_amd64.deb) | Debian / Ubuntu 安装包，可用 `sudo apt install ./xin-lock-lite_0.1.3_amd64.deb` 安装 |
| Linux x64 | [`xin-lock-lite_0.1.3_amd64.AppImage`](https://github.com/oscar-wang-xin/xin-lock-lite/releases/download/v0.1.3/xin-lock-lite_0.1.3_amd64.AppImage) | 通用 AppImage，`chmod +x` 后直接运行 |
| 校验 | [`SHA256SUMS.txt`](https://github.com/oscar-wang-xin/xin-lock-lite/releases/download/v0.1.3/SHA256SUMS.txt) | 全部发布文件的 SHA-256 校验和 |

校验下载文件：

```powershell
Get-FileHash .\xin-lock-lite_0.1.3_x64-setup.exe -Algorithm SHA256
```

```bash
sha256sum -c SHA256SUMS.txt
```

程序尚未进行代码签名：Windows 首次运行时 SmartScreen 可能提示「已保护你的电脑」，请选择「更多信息 → 仍要运行」；macOS 首次打开需在「系统设置 → 隐私与安全性」中点击「仍要打开」，或右键选择「打开」。

## 数据与隐私

所有数据都保存在本机的数据目录中，默认位置为 `<文档>/xin-lock-lite/data`（Windows 通常为 `C:\Users\<用户名>\Documents\xin-lock-lite\data`，macOS 与 Linux 为 `~/Documents/xin-lock-lite/data`）。首次启动时可以选择其他目录，也可以通过 `XIN_LOCK_LITE_DATA_DIR` 环境变量指定。

```text
vault.xinlock      当前账册（加密文件）
backups/           最近 2 份滚动备份
config.json        明文设置（主题、字体、字号等；不含账册内容和密码）
lock-guard.json    锁屏失败次数与冷却状态
```

- **升级与覆盖安装**不会删除账册，也不会重置你的设置；旧版本 `xin-lock` 的数据目录会在首次启动时自动迁移到 `xin-lock-lite`。
- **卸载程序**会询问是否同时删除数据文件，默认保留。选择保留时，重新安装后可继续用原主密码或恢复密钥解锁；选择删除时，会一并移除账册、备份与设置。
- 将整个数据目录复制到另一台电脑，即可迁移你的账册。

### 加密方式

- 解锁时，主密码通过 Argon2id 与 HKDF-SHA256 派生出解密所需的密钥。
- 账册内容使用 XChaCha20-Poly1305 进行认证加密（XLK2 容器格式），可以检测篡改与损坏。
- 恢复密钥采用带 CRC 校验的 Crockford Base32 编码。
- 密钥与派生材料在不再需要时会尽快从内存中清除。
- 加密实现使用成熟的 RustCrypto 库，不包含自创密码算法。

## 开发与构建

需要 Node.js、pnpm、Rust 1.92+ 以及 Tauri 2 工具链（Windows 上还需 NSIS；Linux 还需 webkit2gtk-4.1、libayatana-appindicator3、librsvg2、libxdo、libssl 等依赖；macOS 需 Xcode Command Line Tools）。

```bash
# 安装前端依赖
cd src
pnpm install

# 启动前端开发服务器（http://127.0.0.1:5180）
pnpm dev

# 构建前端
pnpm build

# 在仓库根目录运行桌面端开发/构建（使用项目自带的 Tauri CLI）
# Windows (PowerShell)
.\src\node_modules\.bin\tauri.cmd dev
.\src\node_modules\.bin\tauri.cmd build
# macOS / Linux
./src/node_modules/.bin/tauri dev
./src/node_modules/.bin/tauri build
# 如已安装 cargo-tauri，也可使用：cargo tauri dev / cargo tauri build
```

### 测试

```bash
# 前端类型检查、单元测试与对比度检查
cd src
pnpm typecheck
pnpm test
pnpm check:contrast

# 端到端测试（需要安装 Playwright 浏览器）
pnpm test:e2e

# Rust 测试
cd ../src-tauri
cargo test
```

### 生成主题变量

主题变量从 `src/src/themes/themes.ts` 生成到 `src/src/styles/tokens.css`：

```bash
cd src
pnpm gen:tokens
```

## 项目结构

```text
assets/            README 截图
src/               前端（Vue 3 + TypeScript + Vite）
  src/editor/      编辑器模型与渲染
  src/features/    认证、设置、恢复、保存与搜索
  src/themes/      主题与对比度检查
  src/ui/          界面组件
  tests/           前端单元测试
  e2e/             Playwright 端到端测试
src-tauri/         Rust 后端（Tauri 命令、加密、存储、窗口）
dist/              v0.1.3 发布文件
```

## 参与贡献

欢迎提交 Issue 和 Pull Request。提交改动前，请确保类型检查、前端测试、Rust 测试和端到端测试全部通过。

## 许可证

基于 [Apache-2.0](LICENSE) 许可开源。
