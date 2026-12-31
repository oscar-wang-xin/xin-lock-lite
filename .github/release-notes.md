## xin-lock-lite（鑫锁.lite）0.1.1

一个记录密码与 API Key 的本地加密记事本。软件不会保存主密码，也不会把它写入任何文件；每次解锁时临时计算解密所需的密钥。

本版本将程序、安装目录、数据目录与发布文件统一更名为 `xin-lock-lite`（中文名「鑫锁.lite」）。旧版本的数据会自动迁移：默认数据目录从「文档/xin-lock/data」迁移到「文档/xin-lock-lite/data」，自定义数据目录的指针文件也会自动沿用。

### 下载 / Downloads

**Windows**
- `xin-lock-lite_0.1.1_x64-setup.exe` — NSIS 安装版（按当前用户安装，无需管理员权限）
- `xin-lock-lite-v0.1.1-win-x64-portable.zip` — 便携版，解压后双击 `xin-lock-lite.exe` 即可运行

**macOS（Universal，Apple Silicon 与 Intel）**
- `xin-lock-lite_0.1.1_universal.dmg` — 打开后将 xin-lock-lite 拖入「应用程序」

**Linux**
- `xin-lock-lite_0.1.1_amd64.deb` — Debian / Ubuntu 安装包
- `xin-lock-lite_0.1.1_amd64.AppImage` — 通用 AppImage（添加可执行权限后运行）

校验文件：`SHA256SUMS.txt`

### 说明

- Windows 首次运行如出现 SmartScreen 提示（程序未签名），选择「更多信息 → 仍要运行」。
- macOS 首次打开如被阻止，在「系统设置 → 隐私与安全性」中允许打开。
- 加密：Argon2id + HKDF-SHA256 派生密钥，XChaCha20-Poly1305 加密账册；恢复密钥使用 Crockford Base32 校验。
- 许可证：Apache-2.0。
