## xin-lock-lite（鑫锁.lite）0.1.3

一个记录密码与 API Key 的本地加密记事本。软件不会保存主密码，也不会把它写入任何文件；每次解锁时临时计算解密所需的密钥。

### 本版本更新

- 优化开发构建中的 Argon2id 密钥派生速度：为 `argon2` 与 `blake2` 依赖开启优化编译，`tauri dev` 解锁耗时从约 3.4 秒降至约 0.4–0.6 秒。
- 正式版解锁保持快速，并按既有安全参数工作。

### 下载 / Downloads

**Windows**

- `xin-lock-lite_0.1.3_x64-setup.exe` — NSIS 安装版（按当前用户安装，无需管理员权限）
- `xin-lock-lite-v0.1.3-win-x64-portable.zip` — 便携版，解压后双击 `xin-lock-lite.exe` 即可运行

**macOS（Universal，Apple Silicon 与 Intel）**

- `xin-lock-lite_0.1.3_universal.dmg` — 打开后将 xin-lock-lite 拖入「应用程序」

**Linux**

- `xin-lock-lite_0.1.3_amd64.deb` — Debian / Ubuntu 安装包
- `xin-lock-lite_0.1.3_amd64.AppImage` — 通用 AppImage（添加可执行权限后运行）

校验文件：`SHA256SUMS.txt`

### 说明

- Windows 首次运行如出现 SmartScreen 提示（程序未签名），选择「更多信息 → 仍要运行」。
- macOS 首次打开如被阻止，在「系统设置 → 隐私与安全性」中允许打开。
- 加密：Argon2id + HKDF-SHA256 派生密钥，XChaCha20-Poly1305 加密账册；恢复密钥使用 Crockford Base32 校验。
- 许可证：Apache-2.0。
