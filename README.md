<p align="center">
  <img src="src-tauri/icons/icon.png" alt="xin-lock-lite 图标" width="120">
</p>

# xin-lock-lite

xin-lock-lite（应用名：XIN-LOCK 鑫锁）是一个完全离线的本地加密记事本桌面应用。数据只保存在本机，主密码不落盘，支持浅色/深色两套默认主题。

- 版本：v0.1.0
- 技术栈：Tauri 2（Rust）+ Vue 3 + TypeScript + Vite
- 平台：Windows（NSIS 安装包 / 便携版）

## 截图

<p align="center">
  <img src="assets/screenshot-light.png" alt="xin-lock-lite 浅色主题截图" width="800">
</p>

<p align="center">
  <img src="assets/screenshot-dark.png" alt="xin-lock-lite 深色主题截图" width="800">
</p>

## 功能

- 纸质风格编辑器：行首标签、划掉续行、行号、查找替换、快捷栏
- 标签页管理：多页签、重命名、关闭确认、搜索
- 本地加密存储：主密码解锁，支持恢复密钥重置主密码
- 自动锁定：空闲自动锁定，锁屏期间限制连续失败尝试
- 滚动备份：每次保存自动保留最近 2 份备份，支持从备份恢复
- 配置项：浅色/深色主题、字体、字号、行距、墨色、规则线
- 数据目录：首次启动可选目录，之后可迁移或恢复默认

## 安全模型

- 主密码通过 Argon2id 派生密钥，经 HKDF-SHA256 派生包装密钥
- 账册正文使用 XChaCha20-Poly1305 认证加密（XLK2 容器）
- 恢复密钥使用 Crockford Base32 编码并带 CRC 校验
- 主密码不保存；明文 `config.json` 仅包含非敏感设置
- 密钥与派生结果在内存中及时清零
- 密码学原语使用 RustCrypto 成熟库，不自研算法

数据目录默认位于 `<文档>\xin-lock\data`（可通过环境变量 `XIN_LOCK_DATA_DIR` 或首次启动向导更改），包含：

```text
vault.xinlock      当前账册（加密容器）
backups/           最近 2 份滚动备份
config.json        明文设置
lock-guard.json    锁屏失败计数与冷却状态
```

## 发布包

当前版本 `v0.1.0` 的 Windows x64 构建产物位于 `dist/`：

- `xin-lock_0.1.0_x64-setup.exe`：NSIS 安装包
- `xin-lock-v0.1.0-win-x64-portable.zip`：便携版
- `SHA256SUMS.txt`：SHA-256 校验和

## 开发与构建

需要 Node.js、pnpm、Rust 1.92+ 及 Tauri 2 构建环境（Windows 下另需 NSIS 相关工具链）。

```bash
# 安装前端依赖
cd src
pnpm install

# 前端开发服务器（http://127.0.0.1:5180）
pnpm dev

# 构建前端
pnpm build

# 桌面开发/构建（仓库根目录，使用项目内置 Tauri CLI）
src\node_modules\.bin\tauri.cmd dev
src\node_modules\.bin\tauri.cmd build
# 若已安装 cargo-tauri，也可使用：cargo tauri dev / cargo tauri build
```

## 测试

```bash
# 前端类型检查、单元测试、对比度检查
cd src
pnpm typecheck
pnpm test
pnpm check:contrast

# 端到端测试（需要 Playwright 浏览器）
pnpm test:e2e

# Rust 测试
cd ../src-tauri
cargo test
```

主题变量由 `src/src/themes/themes.ts` 生成到 `src/src/styles/tokens.css`：

```bash
cd src
pnpm gen:tokens
```

## 目录结构

```text
assets/             README 截图
src/                前端（Vue 3 + TypeScript + Vite）
  src/editor/       编辑器模型与渲染
  src/features/     认证、设置、恢复、保存、搜索等
  src/themes/       主题与对比度检查
  src/ui/           界面组件
  tests/            单元测试
  e2e/              Playwright 端到端测试
src-tauri/          Rust 后端（Tauri 命令、加密、存储）
dist/               v0.1.0 发布包
```

## 许可证

Apache-2.0，详见 [LICENSE](LICENSE)。
