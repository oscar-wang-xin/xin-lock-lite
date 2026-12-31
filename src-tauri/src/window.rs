//! 窗口状态：几何纯函数（屏幕外钳制 / 合并）、启动恢复、事件监听与防抖落盘。
//!
//! - 配置存储：`config.json` 的 `window { width, height, x?, y?, maximized }`（明文，不含敏感项）。
//! - 约定：`width/height/x/y` 均为**逻辑像素**；保存时按窗口当时的 `scale_factor` 从物理像素换算，
//!   恢复时按启动时的 `scale_factor` 换算回物理像素后再按显示器物理矩形钳制。
//! - 最大化 / 最小化期间不覆盖普通尺寸与位置（仅记录 `maximized` 标志）。
//! - 运行中 `Resized` / `Moved` 先更新内存并防抖（500ms）落盘；`CloseRequested` / `Destroyed` 立即落盘。
//! - 落盘失败只记录日志，不 panic、不阻止关闭。
//! - 最大化状态变化时向前端 emit `xin://window-state`，载荷 `{ "maximized": bool }`。

use crate::config::{self, WindowConfig, WINDOW_MIN_HEIGHT, WINDOW_MIN_WIDTH};
use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;
use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewWindow, Window, WindowEvent};

/// 最大化 / 还原状态变化事件名（前端 `@tauri-apps/api/event` 的 `listen`）。
pub const WINDOW_STATE_EVENT: &str = "xin://window-state";
/// 原生关闭请求转发给前端的事件名（Alt+F4 / 任务栏关闭 / 系统菜单关闭等）。
pub const CLOSE_REQUESTED_EVENT: &str = "xin://close-requested";
/// 原生关闭协调状态（纯逻辑，便于单测）。
///
/// - `guard_ready`：前端已订阅 `xin://close-requested` 并调用 `window_close_guard_ready` 置位；
///   启动早期尚未就绪时原生关闭直接放行，避免「点了关闭没反应且关不掉」。
/// - `allow_once`：`close()` / `window_close` 命令置位，放行一次真正的关窗；
///   `CloseRequested` 到达时被消费一次并自动复位。
#[derive(Debug, Default)]
pub struct CloseGuard {
    allow_once: AtomicBool,
    guard_ready: AtomicBool,
}
impl CloseGuard {
    pub const fn new() -> Self {
        Self {
            allow_once: AtomicBool::new(false),
            guard_ready: AtomicBool::new(false),
        }
    }
    /// 前端监听就绪（`window_close_guard_ready` 命令调用）。
    pub fn mark_guard_ready(&self) {
        self.guard_ready.store(true, Ordering::Release);
    }
    pub fn is_guard_ready(&self) -> bool {
        self.guard_ready.load(Ordering::Acquire)
    }
    /// `close()` 在真正关窗前置位（放行一次）。
    pub fn allow_next_close(&self) {
        self.allow_once.store(true, Ordering::Release);
    }
    /// `window.close()` 失败时回滚，避免残留的放行位吞掉下一次原生关闭请求。
    pub fn revoke_allow(&self) {
        self.allow_once.store(false, Ordering::Release);
    }
    /// 原生 `CloseRequested` 判定：返回 `true` 表示应拦截并转发给前端；
    /// 返回 `false` 表示放行（`allow_once` 被消费一次，或前端尚未就绪 / 未托管）。
    pub fn intercept_close(&self) -> bool {
        if self.allow_once.swap(false, Ordering::AcqRel) {
            false
        } else {
            self.guard_ready.load(Ordering::Acquire)
        }
    }
}
/// 拖动 / 缩放停止后落盘的防抖间隔。
pub const WINDOW_STATE_DEBOUNCE: Duration = Duration::from_millis(500);
/// 逻辑尺寸上限（与 config 归一化保持一致）。
const WINDOW_MAX_SIDE: u32 = 16_384;

/// 事件载荷：`{ maximized: boolean }`。
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WindowStatePayload {
    pub maximized: bool,
}

/// 显示器矩形的物理像素坐标（左上角 + 宽高）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MonitorRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// 启动恢复时的窗口几何（`x/y` 为物理像素；`None` 表示居中）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WindowPlacement {
    /// 归一化后的逻辑宽高（用于写回 / 展示）。
    pub width: u32,
    pub height: u32,
    /// 实际 set_size 使用的物理宽高。
    pub physical_width: u32,
    pub physical_height: u32,
    /// 物理坐标位置；`None` 时调用方应 `center()`。
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub maximized: bool,
    pub centered: bool,
}

pub fn window_err(e: tauri::Error) -> AppError {
    AppError::WindowError(e.to_string())
}

// ---------------------------------------------------------------------------
// 纯函数：事件合并（最大化时不覆盖普通尺寸/位置）
// ---------------------------------------------------------------------------

/// 处理 `Resized`：返回 `maximized` 标志是否发生变化。
///
/// - `maximized == true`：只置 `maximized = true`，**不覆盖**普通 `width/height`；
/// - `maximized == false`：更新 `width/height`（夹到 `[最小, 16384]`）并置 `maximized = false`。
pub fn record_resized(cfg: &mut WindowConfig, width: u32, height: u32, maximized: bool) -> bool {
    let prev = cfg.maximized;
    if maximized {
        cfg.maximized = true;
    } else {
        cfg.width = width.clamp(WINDOW_MIN_WIDTH, WINDOW_MAX_SIDE);
        cfg.height = height.clamp(WINDOW_MIN_HEIGHT, WINDOW_MAX_SIDE);
        cfg.maximized = false;
    }
    prev != cfg.maximized
}

/// 处理 `Moved`：返回 `maximized` 标志是否发生变化。
///
/// - `maximized == true`：只置 `maximized = true`，**不覆盖**普通 `x/y`；
/// - `maximized == false`：更新 `x/y` 并置 `maximized = false`。
pub fn record_moved(cfg: &mut WindowConfig, x: i32, y: i32, maximized: bool) -> bool {
    let prev = cfg.maximized;
    if maximized {
        cfg.maximized = true;
    } else {
        cfg.x = Some(x);
        cfg.y = Some(y);
        cfg.maximized = false;
    }
    prev != cfg.maximized
}

/// 仅更新 `maximized` 标志（命令 `window_toggle_maximize` 调用）；返回是否发生变化。
pub fn record_maximized(cfg: &mut WindowConfig, maximized: bool) -> bool {
    let prev = cfg.maximized;
    cfg.maximized = maximized;
    prev != cfg.maximized
}

// ---------------------------------------------------------------------------
// 纯函数：启动时几何恢复（屏幕外钳制 / 回退居中）
// ---------------------------------------------------------------------------

/// 根据保存的窗口配置、DPI 缩放与当前显示器物理矩形计算启动放置位置。
///
/// 规则：
/// 1. 逻辑宽高夹到 `[720, 16384] × [560, 16384]`；
/// 2. 保存的 `x/y` 缺省、`scale` 非法或显示器列表为空 → **居中**；
/// 3. 窗口矩形与所有显示器均无交集（位置完全在可见区域外）→ **居中**；
/// 4. 有交集 → 选相交面积最大的显示器，把窗口钳制到该显示器矩形内；
///    若窗口比显示器还大，则缩小到显示器尺寸（不低于最小尺寸）；
/// 5. `maximized` 原样返回（调用方在设置尺寸/位置后再最大化）。
pub fn resolve_placement(
    saved: &WindowConfig,
    scale: f64,
    monitors: &[MonitorRect],
) -> WindowPlacement {
    let width = saved.width.clamp(WINDOW_MIN_WIDTH, WINDOW_MAX_SIDE);
    let height = saved.height.clamp(WINDOW_MIN_HEIGHT, WINDOW_MAX_SIDE);
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let to_px = |v: u32| -> u32 {
        let f = (v as f64 * scale).round();
        if f.is_finite() && f >= 1.0 {
            f.min(u32::MAX as f64) as u32
        } else {
            1
        }
    };
    let min_pw = to_px(WINDOW_MIN_WIDTH);
    let min_ph = to_px(WINDOW_MIN_HEIGHT);
    let mut pw = to_px(width);
    let mut ph = to_px(height);

    let centered = WindowPlacement {
        width,
        height,
        physical_width: pw,
        physical_height: ph,
        x: None,
        y: None,
        maximized: saved.maximized,
        centered: true,
    };

    let (Some(sx), Some(sy)) = (saved.x, saved.y) else {
        return centered;
    };
    if monitors.is_empty() {
        return centered;
    }
    let px = (sx as f64 * scale).round() as i64;
    let py = (sy as f64 * scale).round() as i64;

    // 选相交面积最大的显示器（必须 > 0）。
    let mut best: Option<(u64, MonitorRect)> = None;
    for m in monitors {
        let ix0 = px.max(m.x as i64);
        let iy0 = py.max(m.y as i64);
        let ix1 = (px + pw as i64).min(m.x as i64 + m.width as i64);
        let iy1 = (py + ph as i64).min(m.y as i64 + m.height as i64);
        let iw = (ix1 - ix0).max(0) as u64;
        let ih = (iy1 - iy0).max(0) as u64;
        let area = iw.saturating_mul(ih);
        if area > 0 && best.is_none_or(|(a, _)| area > a) {
            best = Some((area, *m));
        }
    }
    let Some((_, mon)) = best else {
        return centered;
    };

    // 窗口大于显示器时收缩（不低于最小尺寸；若显示器比最小尺寸还小则取显示器尺寸）。
    let mon_w = mon.width.max(1);
    let mon_h = mon.height.max(1);
    pw = pw.min(mon_w).max(min_pw.min(mon_w)).max(1);
    ph = ph.min(mon_h).max(min_ph.min(mon_h)).max(1);

    let min_x = mon.x as i64;
    let max_x = mon.x as i64 + mon.width as i64 - pw as i64;
    let cx = px.clamp(min_x, max_x.max(min_x));
    let min_y = mon.y as i64;
    let max_y = mon.y as i64 + mon.height as i64 - ph as i64;
    let cy = py.clamp(min_y, max_y.max(min_y));

    let lw = ((pw as f64) / scale)
        .round()
        .clamp(WINDOW_MIN_WIDTH as f64, WINDOW_MAX_SIDE as f64) as u32;
    let lh = ((ph as f64) / scale)
        .round()
        .clamp(WINDOW_MIN_HEIGHT as f64, WINDOW_MAX_SIDE as f64) as u32;

    WindowPlacement {
        width: lw,
        height: lh,
        physical_width: pw,
        physical_height: ph,
        x: Some(cx.clamp(i32::MIN as i64, i32::MAX as i64) as i32),
        y: Some(cy.clamp(i32::MIN as i64, i32::MAX as i64) as i32),
        maximized: saved.maximized,
        centered: false,
    }
}

// ---------------------------------------------------------------------------
// Tauri 侧：启动恢复 / 命令 / 事件
// ---------------------------------------------------------------------------

/// 启动时按 `config.window` 恢复主窗口的尺寸、位置与最大化状态。
///
/// 返回**实际生效**的窗口配置（居中时 `x/y = None`；越界钳制后的逻辑坐标），
/// 供 `WindowStateTracker` 作为内存初值，避免把屏幕外的旧坐标继续写回 `config.json`。
pub fn apply_initial_placement(
    window: &WebviewWindow,
    saved: &WindowConfig,
) -> Result<WindowConfig, AppError> {
    let raw_scale = window.scale_factor().map_err(window_err)?;
    let scale = if raw_scale.is_finite() && raw_scale > 0.0 {
        raw_scale
    } else {
        1.0
    };
    let mut monitors = Vec::new();
    if let Ok(list) = window.available_monitors() {
        for m in list {
            let p = m.position();
            let s = m.size();
            monitors.push(MonitorRect {
                x: p.x,
                y: p.y,
                width: s.width,
                height: s.height,
            });
        }
    }
    let placement = resolve_placement(saved, scale, &monitors);
    window
        .set_size(PhysicalSize::new(
            placement.physical_width,
            placement.physical_height,
        ))
        .map_err(window_err)?;
    if placement.centered || placement.x.is_none() || placement.y.is_none() {
        window.center().map_err(window_err)?;
    } else if let (Some(x), Some(y)) = (placement.x, placement.y) {
        window
            .set_position(PhysicalPosition::new(x, y))
            .map_err(window_err)?;
    }
    if placement.maximized {
        window.maximize().map_err(window_err)?;
    }
    let to_logical = |v: i32| -> i32 {
        let f = (v as f64 / scale).round();
        if f.is_finite() {
            f.clamp(i32::MIN as f64, i32::MAX as f64) as i32
        } else {
            0
        }
    };
    Ok(WindowConfig {
        width: placement.width,
        height: placement.height,
        x: placement.x.map(to_logical),
        y: placement.y.map(to_logical),
        maximized: placement.maximized,
    })
}

pub fn minimize(window: &WebviewWindow) -> Result<(), AppError> {
    window.minimize().map_err(window_err)
}

pub fn close(window: &WebviewWindow) -> Result<(), AppError> {
    // `CloseRequested` 会在关闭前同步落盘窗口状态（见 `handle_window_event`）。
    // 先放行一次（`allow_once`），避免 `window.close()` 触发的 `CloseRequested` 被再次拦截转发。
    let guard = window.try_state::<CloseGuard>();
    if let Some(g) = guard.as_ref() {
        g.allow_next_close();
    }
    match window.close() {
        Ok(()) => Ok(()),
        Err(e) => {
            if let Some(g) = guard.as_ref() {
                g.revoke_allow();
            }
            Err(window_err(e))
        }
    }
}

pub fn start_dragging(window: &WebviewWindow) -> Result<(), AppError> {
    window.start_dragging().map_err(window_err)
}

pub fn is_maximized(window: &WebviewWindow) -> Result<bool, AppError> {
    window.is_maximized().map_err(window_err)
}
/// 设置 / 取消窗口置顶，返回生效后的状态；不写 `config.json`（不持久化）。
pub fn set_always_on_top(window: &WebviewWindow, on: bool) -> Result<bool, AppError> {
    window.set_always_on_top(on).map_err(window_err)?;
    Ok(on)
}

/// 最大化 ↔ 还原，返回切换后的状态；状态确有变化时 emit `xin://window-state`。
pub fn toggle_maximize(window: &WebviewWindow) -> Result<bool, AppError> {
    let maximized = if window.is_maximized().map_err(window_err)? {
        window.unmaximize().map_err(window_err)?;
        false
    } else {
        window.maximize().map_err(window_err)?;
        true
    };
    let should_emit = match window.try_state::<WindowStateTracker>() {
        Some(tracker) => tracker.update_maximized(maximized),
        None => true,
    };
    if should_emit {
        emit_window_state(window, maximized);
    }
    Ok(maximized)
}

fn emit_window_state<R: tauri::Runtime, E: Emitter<R>>(emitter: &E, maximized: bool) {
    let _ = emitter.emit(WINDOW_STATE_EVENT, WindowStatePayload { maximized });
}

/// Tauri 全局窗口事件处理器：更新 / 防抖落盘窗口状态，并在最大化状态变化时通知前端。
pub fn handle_window_event(window: &Window, event: &WindowEvent) {
    if window.label() != "main" {
        return;
    }
    match event {
        WindowEvent::Resized(size) => {
            // 最小化时 Windows 会给出 0 尺寸 / 极小尺寸，忽略。
            if window.is_minimized().unwrap_or(false) {
                return;
            }
            let scale = window.scale_factor().unwrap_or(1.0);
            let logical = size.to_logical::<f64>(scale);
            let w = logical.width.round();
            let h = logical.height.round();
            if !w.is_finite() || !h.is_finite() || w < 1.0 || h < 1.0 {
                return;
            }
            let w = w.min(u32::MAX as f64) as u32;
            let h = h.min(u32::MAX as f64) as u32;
            let maximized = window.is_maximized().unwrap_or(false);
            if let Some(tracker) = window.try_state::<WindowStateTracker>() {
                if tracker.update_resize(w, h, maximized) {
                    emit_window_state(window, maximized);
                }
            }
        }
        WindowEvent::Moved(pos) => {
            // 最小化时 Windows 会把窗口移到 -32000,-32000，忽略。
            if window.is_minimized().unwrap_or(false) {
                return;
            }
            let scale = window.scale_factor().unwrap_or(1.0);
            let logical = pos.to_logical::<f64>(scale);
            let x = logical.x.round();
            let y = logical.y.round();
            if !x.is_finite() || !y.is_finite() {
                return;
            }
            let x = x.clamp(i32::MIN as f64, i32::MAX as f64) as i32;
            let y = y.clamp(i32::MIN as f64, i32::MAX as f64) as i32;
            let maximized = window.is_maximized().unwrap_or(false);
            if let Some(tracker) = window.try_state::<WindowStateTracker>() {
                if tracker.update_move(x, y, maximized) {
                    emit_window_state(window, maximized);
                }
            }
        }
        WindowEvent::CloseRequested { api, .. } => {
            // 原生关闭请求（Alt+F4 / 任务栏 / 系统菜单 / 标题栏 ×）：
            // - `allow_once` 已置位（前端 `window_close` 命令或启动早期）→ 放行并落盘；
            // - 前端监听已就绪 → 拦截并转发 `xin://close-requested`，由前端保存保护流程决定；
            // - 前端监听尚未就绪（启动早期）→ 直接放行，避免关闭无响应。
            let intercept = match window.try_state::<CloseGuard>() {
                Some(guard) => guard.intercept_close(),
                None => false,
            };
            if intercept {
                api.prevent_close();
                let _ = window.emit(CLOSE_REQUESTED_EVENT, ());
            } else if let Some(tracker) = window.try_state::<WindowStateTracker>() {
                tracker.flush();
            }
        }
        WindowEvent::Destroyed => {
            if let Some(tracker) = window.try_state::<WindowStateTracker>() {
                tracker.flush();
            }
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// 窗口状态跟踪器（内存合并 + 防抖线程 + 原子写回 config.json）
// ---------------------------------------------------------------------------

struct TrackerInner {
    current: WindowConfig,
    dirty: bool,
    stop: bool,
}

struct TrackerShared {
    /// 首次选择自定义目录后可在原地切换（不重启）。
    /// 首次启动尚未确认数据目录前为 `None`（挂起，不向默认目录写任何文件）。
    data_dir: std::sync::RwLock<Option<PathBuf>>,
    /// 串行化「取快照 + 落盘」，防止 flush 与防抖线程的旧快照互相覆盖。
    persist_lock: Mutex<()>,
    inner: Mutex<TrackerInner>,
    cv: Condvar,
}

impl TrackerShared {
    fn current_data_dir(&self) -> Option<PathBuf> {
        self.data_dir
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn set_data_dir(&self, dir: Option<PathBuf>) {
        *self
            .data_dir
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = dir;
    }

    fn lock_persist(&self) -> std::sync::MutexGuard<'_, ()> {
        match self.persist_lock.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    /// 只更新 `config.json` 的 `window` 字段（保留前端最新设置）。
    /// 跨路径串行由 `config::update_window_config` 内部的进程级写锁保证。
    /// 挂起（尚未确认数据目录）时跳过；调用方持 `persist_lock`。
    /// 失败只写 stderr，不 panic。
    fn persist(&self, window_cfg: &WindowConfig) {
        let Some(dir) = self.current_data_dir() else {
            return;
        };
        if let Err(e) = config::update_window_config(&dir, window_cfg) {
            eprintln!("[xin-lock-lite] 窗口状态保存失败（已忽略）：{e}");
        }
    }
}

/// 托管在 Tauri 状态中的窗口状态跟踪器（`Send + Sync`）。
pub struct WindowStateTracker {
    shared: Arc<TrackerShared>,
    handle: Mutex<Option<JoinHandle<()>>>,
}

impl WindowStateTracker {
    /// 启动防抖写盘线程；`initial` 为启动时读到的窗口配置。
    pub fn start(data_dir: PathBuf, initial: WindowConfig, debounce: Duration) -> Self {
        Self::start_with(Some(data_dir), initial, debounce)
    }

    /// 首次启动挂起（不绑定任何数据目录，不创建/写入 config.json）；
    /// 确认首次选择后调用 `set_data_dir` 启用并落盘当前几何。
    pub fn start_suspended(initial: WindowConfig, debounce: Duration) -> Self {
        Self::start_with(None, initial, debounce)
    }

    fn start_with(data_dir: Option<PathBuf>, initial: WindowConfig, debounce: Duration) -> Self {
        let shared = Arc::new(TrackerShared {
            data_dir: std::sync::RwLock::new(data_dir),
            persist_lock: Mutex::new(()),
            inner: Mutex::new(TrackerInner {
                current: initial,
                dirty: false,
                stop: false,
            }),
            cv: Condvar::new(),
        });
        let thread_shared = Arc::clone(&shared);
        let handle = thread::Builder::new()
            .name("xin-window-state".into())
            .spawn(move || writer_loop(thread_shared, debounce))
            .ok();
        Self {
            shared,
            handle: Mutex::new(handle),
        }
    }

    /// 当前内存中的窗口配置（测试 / 诊断用）。
    pub fn snapshot(&self) -> WindowConfig {
        let g = lock_inner(&self.shared);
        g.current.clone()
    }

    /// 启用（或切换）窗口状态落盘的数据目录并立即持久化当前几何。
    /// 首次选择确认后调用；挂起期间内存中的最新几何也在此落盘。
    pub fn set_data_dir(&self, data_dir: PathBuf) {
        let _persist_guard = self.shared.lock_persist();
        self.shared.set_data_dir(Some(data_dir));
        let snapshot = {
            let mut g = lock_inner(&self.shared);
            g.dirty = false;
            g.current.clone()
        };
        self.shared.persist(&snapshot);
    }

    /// 当前落盘目录（测试 / 诊断用）；未启用时为 `None`。
    pub fn data_dir(&self) -> Option<PathBuf> {
        self.shared.current_data_dir()
    }

    /// 记录一次 `Resized`；返回 `maximized` 标志是否变化。
    pub fn update_resize(&self, width: u32, height: u32, maximized: bool) -> bool {
        let mut g = lock_inner(&self.shared);
        let prev = g.current.clone();
        let changed = record_resized(&mut g.current, width, height, maximized);
        if g.current != prev {
            g.dirty = true;
            self.shared.cv.notify_all();
        }
        changed
    }

    /// 记录一次 `Moved`；返回 `maximized` 标志是否变化。
    pub fn update_move(&self, x: i32, y: i32, maximized: bool) -> bool {
        let mut g = lock_inner(&self.shared);
        let prev = g.current.clone();
        let changed = record_moved(&mut g.current, x, y, maximized);
        if g.current != prev {
            g.dirty = true;
            self.shared.cv.notify_all();
        }
        changed
    }

    /// 仅记录最大化标志（`window_toggle_maximize`）；返回标志是否变化。
    pub fn update_maximized(&self, maximized: bool) -> bool {
        let mut g = lock_inner(&self.shared);
        let prev = g.current.clone();
        let changed = record_maximized(&mut g.current, maximized);
        if g.current != prev {
            g.dirty = true;
            self.shared.cv.notify_all();
        }
        changed
    }

    /// 立即落盘（`CloseRequested` / `Destroyed` 时调用）；无改动则不做任何事。
    /// 与防抖线程共用 `persist_lock`，串行取快照并落盘，旧快照不会覆盖本次新快照。
    pub fn flush(&self) {
        let _persist_guard = self.shared.lock_persist();
        if self.shared.current_data_dir().is_none() {
            // 首次启动挂起中（尚未确认数据目录）→ 不写任何文件，保留内存几何。
            return;
        }
        let snapshot = {
            let mut g = lock_inner(&self.shared);
            if !g.dirty {
                return;
            }
            g.dirty = false;
            g.current.clone()
        };
        self.shared.persist(&snapshot);
    }
}

impl Drop for WindowStateTracker {
    fn drop(&mut self) {
        if let Ok(mut g) = self.shared.inner.lock() {
            g.stop = true;
            self.shared.cv.notify_all();
        }
        if let Ok(mut h) = self.handle.lock() {
            if let Some(join) = h.take() {
                let _ = join.join();
            }
        }
    }
}

fn lock_inner(shared: &TrackerShared) -> std::sync::MutexGuard<'_, TrackerInner> {
    match shared.inner.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn writer_loop(shared: Arc<TrackerShared>, debounce: Duration) {
    let mut guard = lock_inner(&shared);
    loop {
        while !guard.dirty && !guard.stop {
            guard = match shared.cv.wait(guard) {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
        }
        if guard.stop {
            break;
        }
        // 防抖：每次收到新更新都会唤醒并重新计时。
        while !guard.stop {
            let (g, timeout) = match shared.cv.wait_timeout(guard, debounce) {
                Ok(r) => r,
                Err(p) => p.into_inner(),
            };
            guard = g;
            if timeout.timed_out() {
                break;
            }
        }
        if guard.stop {
            break;
        }
        // 先释放 inner 锁再取 persist_lock（与 flush/set_data_dir 的加锁顺序一致），
        // 持 persist_lock 后重新取 inner 最新快照，避免把旧 current 写回新快照之后。
        drop(guard);
        {
            let _persist_guard = shared.lock_persist();
            let snapshot = {
                let mut g = lock_inner(&shared);
                if g.stop {
                    drop(g);
                    guard = lock_inner(&shared);
                    break;
                }
                g.dirty = false;
                g.current.clone()
            };
            shared.persist(&snapshot);
        }
        guard = lock_inner(&shared);
    }
    // 退出前补写尚未落盘的改动。
    // 退出前补写尚未落盘的改动——先释放 inner 锁，持 persist_lock 后在锁内复查 dirty 并取最新快照，
    // 与 flush() 同构；无改动不写，避免在取锁窗口写入旧快照或被 flush 抢先清 dirty 后重复写。
    drop(guard);
    {
        let _persist_guard = shared.lock_persist();
        let snapshot = {
            let mut g = lock_inner(&shared);
            if !g.dirty {
                return;
            }
            g.dirty = false;
            g.current.clone()
        };
        shared.persist(&snapshot);
    }
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;

    const HD: MonitorRect = MonitorRect {
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
    };

    fn saved(width: u32, height: u32, x: Option<i32>, y: Option<i32>) -> WindowConfig {
        WindowConfig {
            width,
            height,
            x,
            y,
            maximized: false,
        }
    }

    #[test]
    fn payload_serializes_camel_case() {
        let v = serde_json::to_value(WindowStatePayload { maximized: true }).unwrap();
        assert_eq!(v, serde_json::json!({ "maximized": true }));
        let r: WindowStatePayload = serde_json::from_value(v).unwrap();
        assert!(r.maximized);
    }

    #[test]
    fn record_resize_keeps_normal_size_when_maximized() {
        let mut cfg = saved(1100, 760, Some(100), Some(80));
        // 普通缩放：更新尺寸
        assert!(!record_resized(&mut cfg, 1280, 800, false));
        assert_eq!((cfg.width, cfg.height), (1280, 800));
        assert!(!cfg.maximized);
        // 最大化：只置标志，不覆盖普通尺寸
        assert!(record_resized(&mut cfg, 1920, 1040, true));
        assert!(cfg.maximized);
        assert_eq!((cfg.width, cfg.height), (1280, 800));
        // 还原：更新回普通尺寸
        assert!(record_resized(&mut cfg, 1280, 800, false));
        assert!(!cfg.maximized);
        // 低于最小尺寸夹紧
        record_resized(&mut cfg, 100, 50, false);
        assert_eq!((cfg.width, cfg.height), (720, 560));
        // 超大尺寸夹紧
        record_resized(&mut cfg, 99_999, 99_999, false);
        assert_eq!((cfg.width, cfg.height), (16_384, 16_384));
        // 未变化时返回 false
        assert!(!record_resized(&mut cfg, 16_384, 16_384, false));
    }

    #[test]
    fn record_move_keeps_normal_position_when_maximized() {
        let mut cfg = saved(1100, 760, Some(100), Some(80));
        assert!(!record_moved(&mut cfg, 250, 180, false));
        assert_eq!((cfg.x, cfg.y), (Some(250), Some(180)));
        // 最大化时 Moved 不覆盖普通位置
        assert!(record_moved(&mut cfg, -32000, -32000, true));
        assert!(cfg.maximized);
        assert_eq!((cfg.x, cfg.y), (Some(250), Some(180)));
        // 还原后的位置更新
        assert!(record_moved(&mut cfg, 300, 200, false));
        assert!(!cfg.maximized);
        assert_eq!((cfg.x, cfg.y), (Some(300), Some(200)));
    }

    #[test]
    fn record_maximized_only_flips_flag() {
        let mut cfg = saved(1100, 760, Some(10), Some(20));
        assert!(record_maximized(&mut cfg, true));
        assert!(cfg.maximized);
        assert_eq!((cfg.width, cfg.height), (1100, 760));
        assert_eq!((cfg.x, cfg.y), (Some(10), Some(20)));
        assert!(!record_maximized(&mut cfg, true));
        assert!(record_maximized(&mut cfg, false));
        assert!(!cfg.maximized);
        assert_eq!((cfg.x, cfg.y), (Some(10), Some(20)));
    }

    #[test]
    fn placement_centers_when_no_position_saved() {
        let p = resolve_placement(&saved(1100, 760, None, None), 1.0, &[HD]);
        assert!(p.centered);
        assert_eq!((p.x, p.y), (None, None));
        assert_eq!((p.width, p.height), (1100, 760));
        assert_eq!((p.physical_width, p.physical_height), (1100, 760));
    }

    #[test]
    fn placement_centers_when_offscreen_or_no_monitors() {
        // 完全在显示器外
        let p = resolve_placement(&saved(1100, 760, Some(5000), Some(5000)), 1.0, &[HD]);
        assert!(p.centered);
        assert_eq!((p.x, p.y), (None, None));
        // 左侧完全在外
        let p = resolve_placement(&saved(1100, 760, Some(-2000), Some(100)), 1.0, &[HD]);
        assert!(p.centered);
        // 没有显示器信息
        let p = resolve_placement(&saved(1100, 760, Some(100), Some(100)), 1.0, &[]);
        assert!(p.centered);
        // 非法缩放按 1.0
        let p = resolve_placement(&saved(1100, 760, Some(100), Some(100)), 0.0, &[HD]);
        assert!(!p.centered);
        assert_eq!((p.x, p.y), (Some(100), Some(100)));
    }

    #[test]
    fn placement_clamps_partially_offscreen_into_monitor() {
        // 右/下越界 → 钳制到 1920-1100=820 / 1080-760=320
        let p = resolve_placement(&saved(1100, 760, Some(1800), Some(900)), 1.0, &[HD]);
        assert!(!p.centered);
        assert_eq!((p.x, p.y), (Some(820), Some(320)));
        // 左上越界 → 钳制到 0,0
        let p = resolve_placement(&saved(1100, 760, Some(-500), Some(-300)), 1.0, &[HD]);
        assert!(!p.centered);
        assert_eq!((p.x, p.y), (Some(0), Some(0)));
        // 正常范围内保持原样
        let p = resolve_placement(&saved(1100, 760, Some(100), Some(80)), 1.0, &[HD]);
        assert!(!p.centered);
        assert_eq!((p.x, p.y), (Some(100), Some(80)));
    }

    #[test]
    fn placement_picks_monitor_with_largest_intersection() {
        let monitors = [
            MonitorRect {
                x: 0,
                y: 0,
                width: 1920,
                height: 1080,
            },
            MonitorRect {
                x: 1920,
                y: 0,
                width: 2560,
                height: 1440,
            },
        ];
        // 窗口大部分在第二块屏（x=2200，宽 1100 → 完全在 1920..4480）
        let p = resolve_placement(&saved(1100, 760, Some(2200), Some(200)), 1.0, &monitors);
        assert!(!p.centered);
        assert_eq!((p.x, p.y), (Some(2200), Some(200)));
        // 跨屏但主要在第二块、右侧越界 → 钳制到第二块范围内
        let p = resolve_placement(&saved(1100, 760, Some(4000), Some(900)), 1.0, &monitors);
        assert!(!p.centered);
        assert_eq!((p.x, p.y), (Some(1920 + 2560 - 1100), Some(1440 - 760)));
    }

    #[test]
    fn placement_handles_hidpi_and_oversized_window() {
        // 1.5x DPI：1920x1080 逻辑 = 2880x1620 物理
        let hidpi = MonitorRect {
            x: 0,
            y: 0,
            width: 2880,
            height: 1620,
        };
        let p = resolve_placement(&saved(1100, 760, Some(800), Some(500)), 1.5, &[hidpi]);
        assert!(!p.centered);
        assert_eq!((p.physical_width, p.physical_height), (1650, 1140));
        // px=1200, py=750 → 1200+1650=2850 ≤ 2880；750+1140=1890 > 1620 → y=480
        assert_eq!((p.x, p.y), (Some(1200), Some(480)));
        assert_eq!((p.width, p.height), (1100, 760));

        // 窗口比显示器大 → 收缩到显示器尺寸
        let p = resolve_placement(&saved(3000, 2000, Some(0), Some(0)), 1.0, &[HD]);
        assert!(!p.centered);
        assert_eq!((p.physical_width, p.physical_height), (1920, 1080));
        assert_eq!((p.width, p.height), (1920, 1080));
        assert_eq!((p.x, p.y), (Some(0), Some(0)));
    }

    #[test]
    fn placement_preserves_maximized_flag() {
        let mut cfg = saved(1100, 760, Some(100), Some(80));
        cfg.maximized = true;
        let p = resolve_placement(&cfg, 1.0, &[HD]);
        assert!(p.maximized);
        assert_eq!((p.x, p.y), (Some(100), Some(80)));
        let mut off = saved(1100, 760, Some(9000), Some(9000));
        off.maximized = true;
        let p = resolve_placement(&off, 1.0, &[HD]);
        assert!(p.maximized);
        assert!(p.centered);
    }

    #[test]
    fn tracker_debounces_and_flushes_window_state_only() {
        let tmp = tempfile::tempdir().unwrap();
        let data_dir = tmp.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        // 先写入一份含非默认设置的 config，确认落盘只合并 window 字段。
        let cfg = Config {
            theme: "ye".into(),
            tone: "dark".into(),
            ..Config::default()
        };
        config::save_config(&data_dir, &cfg).unwrap();

        let tracker = WindowStateTracker::start(
            data_dir.clone(),
            WindowConfig::default(),
            Duration::from_millis(30),
        );
        assert!(!tracker.update_resize(1280, 800, false));
        assert!(!tracker.update_move(111, 222, false));
        assert!(tracker.update_maximized(true));
        // 最大化状态下的 Resized 不覆盖普通尺寸。
        assert!(!tracker.update_resize(1920, 1040, true));
        let snap = tracker.snapshot();
        assert_eq!((snap.width, snap.height), (1280, 800));
        assert_eq!((snap.x, snap.y), (Some(111), Some(222)));
        assert!(snap.maximized);

        // 等待防抖线程落盘。
        let mut persisted = None;
        for _ in 0..100 {
            let loaded = config::load_config(&data_dir).config;
            if loaded.window.maximized {
                persisted = Some(loaded);
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        let persisted = persisted.expect("防抖线程应在超时前落盘");
        assert_eq!(persisted.theme, "ye");
        assert_eq!(persisted.tone, "dark");
        assert_eq!(persisted.window.width, 1280);
        assert_eq!(persisted.window.height, 800);
        assert_eq!(persisted.window.x, Some(111));
        assert_eq!(persisted.window.y, Some(222));
        assert!(persisted.window.maximized);

        // flush 同步落盘（不等防抖）。
        tracker.update_move(333, 444, false);
        tracker.flush();
        let loaded = config::load_config(&data_dir).config;
        assert_eq!(loaded.window.x, Some(333));
        assert_eq!(loaded.window.y, Some(444));
        assert!(!loaded.window.maximized);
        drop(tracker);
    }

    #[test]
    fn tracker_persist_failure_does_not_panic() {
        let tmp = tempfile::tempdir().unwrap();
        // data_dir 的父路径是一个文件 → ensure_data_dir 失败。
        let blocked = tmp.path().join("blocked");
        std::fs::write(&blocked, b"x").unwrap();
        let tracker = WindowStateTracker::start(
            blocked.join("data"),
            WindowConfig::default(),
            Duration::from_millis(20),
        );
        tracker.update_resize(1280, 800, false);
        tracker.flush();
        drop(tracker);
    }
    #[test]
    fn close_guard_allows_before_ready_then_intercepts() {
        let guard = CloseGuard::default();
        assert!(!guard.is_guard_ready());
        // 启动早期（前端监听尚未就绪）：直接放行，不拦截。
        assert!(!guard.intercept_close());
        guard.mark_guard_ready();
        assert!(guard.is_guard_ready());
        // 就绪后：原生关闭请求被拦截转发。
        assert!(guard.intercept_close());
        // 连续请求仍被拦截（不会自动放行）。
        assert!(guard.intercept_close());
    }
    #[test]
    fn close_guard_allow_once_is_consumed_exactly_once() {
        let guard = CloseGuard::new();
        guard.mark_guard_ready();
        guard.allow_next_close();
        // 放行一次，并消费 allow_once。
        assert!(!guard.intercept_close());
        // 下一次请求重新被拦截。
        assert!(guard.intercept_close());
    }
    #[test]
    fn close_guard_revoke_allow_restores_interception() {
        let guard = CloseGuard::new();
        guard.mark_guard_ready();
        // 模拟 `window.close()` 失败后回滚放行位。
        guard.allow_next_close();
        guard.revoke_allow();
        assert!(guard.intercept_close());
    }
    #[test]
    fn close_guard_repeated_allow_does_not_stack() {
        let guard = CloseGuard::new();
        guard.mark_guard_ready();
        guard.allow_next_close();
        guard.allow_next_close();
        // 多次置位仍只放行一次（原子布尔，不是计数）。
        assert!(!guard.intercept_close());
        assert!(guard.intercept_close());
    }
    #[test]
    fn close_guard_allow_when_not_ready_still_consumed() {
        let guard = CloseGuard::new();
        guard.allow_next_close();
        // 未就绪时本来就放行，且 allow_once 仍被消费，避免就绪后残留放行。
        assert!(!guard.intercept_close());
        guard.mark_guard_ready();
        assert!(guard.intercept_close());
    }
    #[test]
    fn close_guard_default_does_not_intercept() {
        let guard = CloseGuard::default();
        assert!(!guard.intercept_close());
        assert!(!guard.is_guard_ready());
    }
    #[test]
    fn close_requested_event_name_is_stable() {
        assert_eq!(CLOSE_REQUESTED_EVENT, "xin://close-requested");
        assert_eq!(WINDOW_STATE_EVENT, "xin://window-state");
    }

    // ---- tracker 数据目录可换 ----

    #[test]
    fn tracker_set_data_dir_redirects_persist_to_new_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let old_dir = tmp.path().join("old-data");
        let new_dir = tmp.path().join("new-data");
        std::fs::create_dir_all(&old_dir).unwrap();
        std::fs::create_dir_all(&new_dir).unwrap();
        let tracker = WindowStateTracker::start(
            old_dir.clone(),
            WindowConfig::default(),
            Duration::from_millis(30),
        );
        assert_eq!(tracker.data_dir(), Some(old_dir.clone()));
        // 首次自定义目录确认后切换
        tracker.set_data_dir(new_dir.clone());
        assert_eq!(tracker.data_dir(), Some(new_dir.clone()));
        assert!(!tracker.update_resize(1280, 800, false));
        assert!(!tracker.update_move(55, 66, false));
        tracker.flush();
        // 新目录写入 config.json（含 window），旧目录不产生 config.json
        let loaded = config::load_config(&new_dir).config;
        assert!(!config::load_config(&new_dir).recovered);
        assert_eq!(loaded.window.width, 1280);
        assert_eq!(loaded.window.height, 800);
        assert_eq!(loaded.window.x, Some(55));
        assert_eq!(loaded.window.y, Some(66));
        assert!(
            !crate::storage::config_path(&old_dir).exists(),
            "旧目录不应被 tracker 写入 config.json"
        );
    }
    #[test]
    fn tracker_suspended_first_run_creates_no_dir_and_set_data_dir_persists_r3() {
        let tmp = tempfile::tempdir().unwrap();
        let default_dir = tmp.path().join("Documents").join("xin-lock-lite");
        assert!(!default_dir.exists());
        let initial = WindowConfig::default();
        let tracker = WindowStateTracker::start_suspended(initial, Duration::from_millis(15));
        assert_eq!(tracker.data_dir(), None, "挂起期间不绑定任何数据目录");
        // 移动 / 缩放 / 最大化 / flush 均不得创建默认目录、config.json 或 backups。
        tracker.update_resize(1280, 800, false);
        tracker.update_move(120, 140, false);
        tracker.update_maximized(true);
        tracker.flush();
        thread::sleep(Duration::from_millis(60));
        assert!(!default_dir.exists(), "首次运行时默认目录不得被创建");
        assert!(!crate::storage::config_path(&default_dir).exists());
        assert!(!crate::storage::backups_dir(&default_dir).exists());

        // 确认选择（默认或自定义）后 set_data_dir 启用并立即固化当前几何。
        let chosen = tmp.path().join("chosen");
        tracker.set_data_dir(chosen.clone());
        assert_eq!(tracker.data_dir(), Some(chosen.clone()));
        let loaded = config::load_config(&chosen).config;
        assert_eq!((loaded.window.width, loaded.window.height), (1280, 800));
        assert_eq!((loaded.window.x, loaded.window.y), (Some(120), Some(140)));
        assert!(loaded.window.maximized);
        thread::sleep(Duration::from_millis(40));
        let loaded_after = config::load_config(&chosen).config;
        assert_eq!(
            (loaded_after.window.width, loaded_after.window.height),
            (1280, 800),
            "挂起期间的陈旧防抖快照不得覆盖 set_data_dir 落盘的新几何"
        );
        assert_eq!(
            (loaded_after.window.x, loaded_after.window.y),
            (Some(120), Some(140))
        );
        assert!(
            !default_dir.exists(),
            "确认后默认目录仍不应产生 side effect"
        );
    }

    #[test]
    fn tracker_flush_and_writer_serialize_latest_snapshot_r14() {
        let tmp = tempfile::tempdir().unwrap();
        let data_dir = tmp.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let tracker = WindowStateTracker::start(
            data_dir.clone(),
            WindowConfig::default(),
            Duration::from_millis(10),
        );
        tracker.update_move(10, 20, false);
        tracker.flush();
        let cfg1 = config::load_config(&data_dir).config;
        assert_eq!((cfg1.window.x, cfg1.window.y), (Some(10), Some(20)));

        // 防抖线程可能正在落盘旧快照；随后更新 + flush 必须写最新值，且等待后不会被旧值回写。
        tracker.update_move(30, 40, false);
        tracker.update_move(50, 60, false);
        tracker.flush();
        let cfg2 = config::load_config(&data_dir).config;
        assert_eq!((cfg2.window.x, cfg2.window.y), (Some(50), Some(60)));
        thread::sleep(Duration::from_millis(50));
        let cfg3 = config::load_config(&data_dir).config;
        assert_eq!((cfg3.window.x, cfg3.window.y), (Some(50), Some(60)));
        tracker.update_move(70, 80, false);
        tracker.flush();
        thread::sleep(Duration::from_millis(40));
        let cfg4 = config::load_config(&data_dir).config;
        assert_eq!((cfg4.window.x, cfg4.window.y), (Some(70), Some(80)));
    }
}
