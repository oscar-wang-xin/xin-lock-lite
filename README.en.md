<p align="center">
  <img src="src-tauri/icons/icon.png" alt="xin-lock-lite icon" width="120">
</p>

# xin-lock-lite

xin-lock-lite (application name: XIN-LOCK 鑫锁) is a fully offline, locally encrypted notebook desktop app. Data never leaves your machine, your master password is never stored, and the app ships with light and dark default themes.

- Version: v0.1.0
- Stack: Tauri 2 (Rust) + Vue 3 + TypeScript + Vite
- Platform: Windows (NSIS installer / portable package)

## Screenshots

<p align="center">
  <img src="assets/screenshot-light.png" alt="xin-lock-lite light theme screenshot" width="800">
</p>

<p align="center">
  <img src="assets/screenshot-dark.png" alt="xin-lock-lite dark theme screenshot" width="800">
</p>

## Features

- Paper-like editor: line tags, strike-through continuation, line numbers, find & replace, quick bar
- Tabs: multi-tab editing, rename, close confirmation, search
- Local encrypted storage: unlock with a master password, reset it with a recovery key
- Auto-lock: locks on idle and limits repeated failed attempts while locked
- Rolling backups: keeps the latest 2 backups on every save, with restore support
- Settings: light/dark theme, font, font size, line height, ink color, rule lines
- Data directory: pick a folder on first run, move it or restore the default later

## Security Model

- The master password is processed with Argon2id; keys are derived with HKDF-SHA256
- Vault contents use XChaCha20-Poly1305 authenticated encryption (XLK2 container)
- Recovery keys use Crockford Base32 with CRC validation
- The master password is never persisted; plaintext `config.json` only holds non-sensitive settings
- Keys and derived material are zeroized in memory
- Cryptography relies on audited RustCrypto crates; no custom primitives

The default data directory is `<Documents>\xin-lock\data` (change it via `XIN_LOCK_DATA_DIR` or the first-run chooser):

```text
vault.xinlock      encrypted vault (XLK2 container)
backups/           latest 2 rolling backups
config.json        plaintext settings
lock-guard.json    lock-screen attempt counter and cooldown state
```

## Releases

Windows x64 builds for `v0.1.0` are in `dist/`:

- `xin-lock_0.1.0_x64-setup.exe`: NSIS installer
- `xin-lock-v0.1.0-win-x64-portable.zip`: portable package
- `SHA256SUMS.txt`: SHA-256 checksums

## Development & Build

Requires Node.js, pnpm, Rust 1.92+, and the Tauri 2 toolchain (plus NSIS tooling on Windows).

```bash
# Frontend dependencies
cd src
pnpm install

# Frontend dev server (http://127.0.0.1:5180)
pnpm dev

# Build frontend
pnpm build

# Desktop dev/build (from repository root, using the bundled Tauri CLI)
src\node_modules\.bin\tauri.cmd dev
src\node_modules\.bin\tauri.cmd build
# If cargo-tauri is installed, `cargo tauri dev` / `cargo tauri build` also work
```

## Testing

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

Theme tokens are generated from `src/src/themes/themes.ts` into `src/src/styles/tokens.css`:

```bash
cd src
pnpm gen:tokens
```

## Project Layout

```text
assets/            README screenshots
src/               Frontend (Vue 3 + TypeScript + Vite)
  src/editor/      Editor model and rendering
  src/features/    Auth, settings, recovery, saving, search
  src/themes/      Themes and contrast checks
  src/ui/          UI components
  tests/           Unit tests
  e2e/             Playwright end-to-end tests
src-tauri/         Rust backend (Tauri commands, crypto, storage)
dist/              v0.1.0 release artifacts
```

## License

Apache-2.0, see [LICENSE](LICENSE).
