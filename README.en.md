<p align="center">
  <img src="src-tauri/icons/icon.png" alt="xin-lock-lite icon" width="128">
</p>

<h1 align="center">xin-lock-lite</h1>

<p align="center">
  A local encrypted notebook for your passwords and API keys<br>
  xin-lock-lite · your data stays on your computer
</p>

<p align="center">
  <img alt="Version" src="https://img.shields.io/badge/version-0.1.3-blue">
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey">
  <img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-green">
  <img alt="Tauri" src="https://img.shields.io/badge/Tauri-2-24c8db">
</p>

<p align="center">
  English | <a href="README.md">简体中文</a>
</p>

---

## Overview

xin-lock-lite (**鑫锁.lite**) is a local encrypted password notebook for Windows, macOS, and Linux. It is made for the growing collection of website passwords, API keys, and account details you need to keep track of.

It works like a paper notebook you can reach for anytime: organize with tabs, write line by line, and use line tags, strike-through, find & replace, and quick input. The difference is that everything is encrypted with your master password before it is saved, and it never leaves your computer.

No account or internet connection is required, and the app never sends your data to any server. Your master password is kept only in your memory: **the app never saves it and never writes it to any file**. Each time you unlock the app, you enter your master password and the app derives the keys needed to decrypt your notebook.

> This is a local password notebook, not a browser autofill extension or cloud sync service. Keep your master password or recovery key safe: if you forget your master password, you can reset it with the recovery key; if both are lost, the notebook cannot be decrypted.

## Features

| Feature | Description |
| --- | --- |
| Passwords & keys | Keep website passwords, API keys, access tokens, and account notes in one encrypted notebook |
| Paper-like editor | Line tags, strike-through, line numbers, find & replace, and a quick input bar |
| Quick command ordering | Drag commands in the quick input bar to reorder them; the order is saved automatically and shared by the `/` and leading `+` menus |
| Multiple tabs | Separate work and personal accounts, with rename, close confirmation, and tab search |
| Local encrypted storage | Unlock with a master password; reset it with a recovery key if forgotten |
| Auto-lock | Locks automatically when idle and limits repeated failed password attempts while locked |
| Rolling backups | Keeps the latest 2 backups on every save, with restore support |
| Themes | Light and dark default themes; adjustable font, size, line height, ink color, and rule lines |
| Data directory | Choose a data directory on first run; move it or restore the default later |

## Screenshots

<p align="center">
  <img src="assets/screenshot-light.png" alt="xin-lock-lite light theme" width="800">
</p>

<p align="center">
  <img src="assets/screenshot-dark.png" alt="xin-lock-lite dark theme" width="800">
</p>

## Download

Version `v0.1.3` is published on [GitHub Releases](https://github.com/oscar-wang-xin/xin-lock-lite/releases/tag/v0.1.3):

| Platform | File | Description |
| --- | --- | --- |
| Windows x64 | [`xin-lock-lite_0.1.3_x64-setup.exe`](https://github.com/oscar-wang-xin/xin-lock-lite/releases/download/v0.1.3/xin-lock-lite_0.1.3_x64-setup.exe) | NSIS installer; installs for the current user without administrator rights |
| Windows x64 | [`xin-lock-lite-v0.1.3-win-x64-portable.zip`](https://github.com/oscar-wang-xin/xin-lock-lite/releases/download/v0.1.3/xin-lock-lite-v0.1.3-win-x64-portable.zip) | Portable package; extract and run `xin-lock-lite.exe` |
| macOS Universal | [`xin-lock-lite_0.1.3_universal.dmg`](https://github.com/oscar-wang-xin/xin-lock-lite/releases/download/v0.1.3/xin-lock-lite_0.1.3_universal.dmg) | Apple Silicon and Intel; drag xin-lock-lite into Applications after opening |
| Linux x64 | [`xin-lock-lite_0.1.3_amd64.deb`](https://github.com/oscar-wang-xin/xin-lock-lite/releases/download/v0.1.3/xin-lock-lite_0.1.3_amd64.deb) | Debian / Ubuntu package; install with `sudo apt install ./xin-lock-lite_0.1.3_amd64.deb` |
| Linux x64 | [`xin-lock-lite_0.1.3_amd64.AppImage`](https://github.com/oscar-wang-xin/xin-lock-lite/releases/download/v0.1.3/xin-lock-lite_0.1.3_amd64.AppImage) | Portable AppImage; make it executable (`chmod +x`) and run |
| Checksums | [`SHA256SUMS.txt`](https://github.com/oscar-wang-xin/xin-lock-lite/releases/download/v0.1.3/SHA256SUMS.txt) | SHA-256 checksums for all release files |

Verify a downloaded file:

```powershell
Get-FileHash .\xin-lock-lite_0.1.3_x64-setup.exe -Algorithm SHA256
```

```bash
sha256sum -c SHA256SUMS.txt
```

The app is not code-signed yet: Windows SmartScreen may show a warning on first launch — choose "More info → Run anyway"; on macOS, allow the app under System Settings → Privacy & Security or right-click it and choose Open.

## Data and Privacy

All data stays in the local data directory, which defaults to `<Documents>/xin-lock-lite/data` (usually `C:\Users\<username>\Documents\xin-lock-lite\data` on Windows, and `~/Documents/xin-lock-lite/data` on macOS and Linux). You can choose another directory on first run or set the `XIN_LOCK_LITE_DATA_DIR` environment variable.

```text
vault.xinlock      current notebook (encrypted file)
backups/           latest 2 rolling backups
config.json        plaintext settings (theme, font, size, etc.; no notebook content or passwords)
lock-guard.json    lock-screen failed-attempt count and cooldown state
```

- **Upgrades and reinstalls** keep your notebook and settings intact; data from the previous `xin-lock` folder is migrated to `xin-lock-lite` on first launch.
- **Uninstalling** asks whether to delete your data files, and keeps them by default. If you keep them, simply reinstall and unlock with your original master password or recovery key. If you choose to delete them, the notebook, backups, and settings are removed together.
- Copy the entire data directory to another computer to migrate your notebook.

### Encryption

- On unlock, your master password is processed with Argon2id and HKDF-SHA256 to derive the decryption keys.
- Notebook contents are authenticated-encrypted with XChaCha20-Poly1305 (XLK2 container format), so tampering or corruption can be detected.
- Recovery keys use Crockford Base32 encoding with a CRC check.
- Keys and derived material are cleared from memory as soon as they are no longer needed.
- Cryptography uses established RustCrypto libraries; no custom cryptographic algorithms are implemented.

## Development & Build

Requires Node.js, pnpm, Rust 1.92+, and the Tauri 2 toolchain (plus NSIS on Windows; webkit2gtk-4.1, libayatana-appindicator3, librsvg2, libxdo, and libssl on Linux; Xcode Command Line Tools on macOS).

```bash
# Install frontend dependencies
cd src
pnpm install

# Start the frontend dev server (http://127.0.0.1:5180)
pnpm dev

# Build the frontend
pnpm build

# Run desktop dev/build from the repository root (using the bundled Tauri CLI)
# Windows (PowerShell)
.\src\node_modules\.bin\tauri.cmd dev
.\src\node_modules\.bin\tauri.cmd build
# macOS / Linux
./src/node_modules/.bin/tauri dev
./src/node_modules/.bin/tauri build
# If cargo-tauri is installed: cargo tauri dev / cargo tauri build
```

### Testing

```bash
# Frontend typecheck, unit tests, contrast check
cd src
pnpm typecheck
pnpm test
pnpm check:contrast

# End-to-end tests (requires Playwright browsers)
pnpm test:e2e

# Rust tests
cd ../src-tauri
cargo test
```

### Generate theme tokens

Theme tokens are generated from `src/src/themes/themes.ts` into `src/src/styles/tokens.css`:

```bash
cd src
pnpm gen:tokens
```

## Project Structure

```text
assets/            README screenshots
src/               Frontend (Vue 3 + TypeScript + Vite)
  src/editor/      Editor model and rendering
  src/features/    Auth, settings, recovery, saving, search
  src/themes/      Themes and contrast checks
  src/ui/          UI components
  tests/           Frontend unit tests
  e2e/             Playwright end-to-end tests
src-tauri/         Rust backend (Tauri commands, crypto, storage, window)
```

## Contributing

Issues and pull requests are welcome. Before submitting a change, make sure the typecheck, frontend tests, Rust tests, and end-to-end tests pass.

## License

Licensed under the [Apache-2.0](LICENSE) license.
