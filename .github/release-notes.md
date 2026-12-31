## XIN-LOCK 0.1.0

一个记录密码与 API Key 的本地加密记事本。所有内容先在本地用主密码加密，再保存到本机磁盘；软件不保存主密码，也不会上传任何数据。

### 下载 / Downloads

- **Windows x64**
  - `xin-lock_0.1.0_x64-setup.exe` — NSIS 安装版（按当前用户安装，无需管理员权限）
  - `xin-lock-v0.1.0-win-x64-portable.zip` — 便携版，解压后双击 `xin-lock.exe` 即可运行
- **macOS（Universal：Apple Silicon / Intel）**
  - `xin-lock_0.1.0_universal.dmg` — 打开后将 XIN-LOCK 拖入「应用程序」
- **Linux x64**
  - `xin-lock_0.1.0_amd64.deb` — Debian / Ubuntu 安装包
  - `xin-lock_0.1.0_amd64.AppImage` — 通用 AppImage（添加可执行权限后运行）

### 校验 / Verify

下载 `SHA256SUMS.txt` 后，在本目录执行：

```bash
# Windows
certutil -hashfile xin-lock_0.1.0_x64-setup.exe SHA256
# macOS / Linux
sha256sum -c SHA256SUMS.txt
```

### 说明 / Notes

- 未附带代码签名证书：Windows 可能出现 SmartScreen 提示；macOS 首次打开需在「系统设置 → 隐私与安全性」中允许，或右键选择「打开」。
- 安装新版本会保留已有账册与设置；卸载时会询问是否同时删除数据文件，默认保留。
- 账册内容使用 Argon2id + HKDF-SHA256 派生密钥，并用 XChaCha20-Poly1305 加密。
- 完整说明、构建方式与安全模型见仓库 README。许可证：Apache-2.0。
