//! xin-lock-lite · 鑫锁.lite · 加密 / vault 后端。
//!
//! 模块：
//! - `error`    统一错误类型 + 错误码序列化（`{ code, message }`）
//! - `crypto`   DEK、Argon2id 派生与校准、HKDF-SHA256、XChaCha20-Poly1305
//! - `recovery` Crockford Base32、CRC-10/ATM、归一化 / 校验 / 编解码
//! - `vault`    XLK2 容器、header 校验、key slot 包封 / 解封、VaultDoc、创建 / 轮换
//! - `storage`  数据目录解析、原子写、滚动备份（2 份）、恢复、状态
//! - `lock`     数据目录独占文件锁
//! - `config`   明文 config.json（不含敏感项）
//! - `lock_guard` 锁屏本地防暴力破解 sidecar（lock-guard.json）
//! - `session`  内存会话（DEK Zeroizing）
//! - `commands` AppState + Tauri commands

pub mod commands;
pub mod config;
pub mod crypto;
pub mod error;
pub mod lock;
pub mod lock_guard;
pub mod recovery;
pub mod session;
pub mod storage;
pub mod vault;
pub mod window;

use commands::AppState;
use std::error::Error;

/// 启动 Tauri 应用：单实例插件 + 数据目录解析 + 文件锁 + 命令注册。
pub fn run() {
    tauri::Builder::default()
        // 单实例：第二次启动时激活已有主窗口（unminimize + show + set_focus）；
        // 数据目录 `data.lock` 文件锁逻辑保持不变（真正抢锁失败仍由 AppState::init 报 ALREADY_LOCKED）。
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            use tauri::Manager;
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .on_window_event(|window, event| {
            window::handle_window_event(window, event);
        })
        .manage(window::CloseGuard::new())
        .setup(|app| {
            use tauri::Manager;
            let resolved = storage::resolve_data_dir_current()?;
            let data_dir = resolved.path.clone();
            let first_run = resolved.first_run;
            // 首次启动（first_run）不创建默认目录、不写任何文件；确认首次选择后再建目录 / 拿锁。
            if !first_run {
                storage::ensure_data_dir(&data_dir)?;
            }
            let saved_window = config::load_config(&data_dir).config.window;
            // 先恢复窗口几何（此时 tracker 尚未托管，恢复过程产生的 Resized/Moved 事件被忽略）。
            let mut initial_window = saved_window.clone();
            if let Some(window) = app.get_webview_window("main") {
                match window::apply_initial_placement(&window, &saved_window) {
                    Ok(effective) => initial_window = effective,
                    Err(e) => eprintln!("[xin-lock-lite] 窗口位置恢复失败（使用默认居中）：{e}"),
                }
            }
            // 首次启动 tracker 挂起（不绑定默认目录），移动/缩放/关闭都不会写默认目录；
            // 确认首次选择后由 confirm_first_run_data_dir 调用 set_data_dir 启用并落盘当前几何。
            let tracker = if first_run {
                window::WindowStateTracker::start_suspended(
                    initial_window,
                    window::WINDOW_STATE_DEBOUNCE,
                )
            } else {
                window::WindowStateTracker::start(
                    data_dir.clone(),
                    initial_window,
                    window::WINDOW_STATE_DEBOUNCE,
                )
            };
            app.manage(tracker);
            let state = AppState::init(resolved)?;
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::vault_status,
            commands::get_lock_state,
            commands::create_vault,
            commands::unlock_password,
            commands::unlock_recovery,
            commands::reset_with_recovery,
            commands::regenerate_recovery_key,
            commands::generate_recovery_key,
            commands::commit_recovery_rotation,
            commands::cancel_recovery_rotation,
            commands::change_password,
            commands::save_vault,
            commands::lock_vault,
            commands::list_backups,
            commands::restore_backup,
            commands::get_config,
            commands::set_config,
            commands::get_data_dir,
            commands::open_data_dir,
            commands::confirm_first_run_data_dir,
            commands::change_data_dir,
            commands::reset_data_dir,
            commands::pick_folder,
            commands::window_minimize,
            commands::window_toggle_maximize,
            commands::window_close,
            commands::window_start_dragging,
            commands::window_is_maximized,
            commands::window_set_always_on_top,
            commands::window_close_guard_ready,
        ])
        .run(tauri::generate_context!())
        .expect("启动 xin-lock-lite 失败");
}

/// 便于在错误上下文里把 `AppError` 转成 `Box<dyn Error>`（setup 闭包使用）。
#[allow(dead_code)]
fn boxed(err: impl Error + Send + Sync + 'static) -> Box<dyn Error> {
    Box::new(err)
}
