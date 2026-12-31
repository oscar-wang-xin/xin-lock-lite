//! 明文设置 `config.json`（不含任何敏感项；`customQuick` 严禁入内，随 vault 加密）。
//!
//! 字段与`freshDefaults()` 对齐，键名 camelCase（与前端 settings 对象一致）。
//! 未知字段（例如误传的 `customQuick`）在反序列化时被忽略、写入时不会落盘；
//! 损坏 JSON → 回退默认并返回 `recovered: true`。

use crate::error::AppError;
use crate::storage;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

pub const THEME_IDS: [&str; 2] = ["xuan", "ye"];
pub const FONT_IDS: [&str; 10] = [
    "serif", "sans", "kai", "fangsong", "hei", "lisu", "youyuan", "georgia", "segoeui", "consolas",
];
pub const LEADING_OPTIONS: [f64; 3] = [1.65, 2.05, 2.45];
pub const RULE_OPTIONS: [&str; 3] = ["none", "dashed", "solid"];
pub const AUTO_LOCK_OPTIONS: [u32; 5] = [0, 1, 5, 15, 30];
pub const QUICK_ORDER_IDS: [&str; 11] = [
    "token:newline",
    "token:date",
    "token:url",
    "token:user",
    "token:pwd",
    "token:note",
    "token:divider",
    "tpl:ai",
    "fmt:b",
    "fmt:i",
    "fmt:s",
];
pub const SIZE_MIN: f64 = 12.5;
pub const SIZE_MAX: f64 = 18.5;
pub const SIZE_DEFAULT: f64 = 14.5;
pub const WINDOW_MIN_WIDTH: u32 = 720;
pub const WINDOW_MIN_HEIGHT: u32 = 560;
pub const WINDOW_DEFAULT_WIDTH: u32 = 1100;
pub const WINDOW_DEFAULT_HEIGHT: u32 = 760;

/// 快捷键映射（默认值取自`DEFAULT_SHORTCUTS`）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct Shortcuts {
    pub search: String,
    pub bold: String,
    pub italic: String,
    pub del: String,
    pub strike: String,
    pub divider: String,
    pub settings: String,
    pub lock: String,
}

impl Default for Shortcuts {
    fn default() -> Self {
        Self {
            search: "Ctrl+F".into(),
            bold: "Ctrl+B".into(),
            italic: "Ctrl+I".into(),
            del: "Ctrl+Shift+D".into(),
            strike: "Ctrl+Shift+X".into(),
            divider: "Ctrl+Shift+L".into(),
            settings: "Ctrl+,".into(),
            lock: "Ctrl+Shift+Q".into(),
        }
    }
}

/// 窗口尺寸 / 位置（供 窗口状态恢复；位置可为空 = 系统默认居中）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct WindowConfig {
    pub width: u32,
    pub height: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub x: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub y: Option<i32>,
    pub maximized: bool,
}

impl Default for WindowConfig {
    fn default() -> Self {
        Self {
            width: WINDOW_DEFAULT_WIDTH,
            height: WINDOW_DEFAULT_HEIGHT,
            x: None,
            y: None,
            maximized: false,
        }
    }
}

/// 明文设置。**不得**出现 `customQuick`、密码哈希、恢复密钥等敏感字段。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    pub theme: String,
    pub tone: String,
    pub lang: String,
    pub leading: f64,
    pub font: String,
    pub size: f64,
    pub ink: u32,
    pub rule: String,
    pub auto_lock: u32,
    pub line_numbers: bool,
    pub show_quickbar: bool,
    pub quick_order: Vec<String>,
    pub shortcuts: Shortcuts,
    pub window: WindowConfig,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            theme: "xuan".into(),
            tone: "light".into(),
            lang: "zh".into(),
            leading: 2.05,
            font: "serif".into(),
            size: SIZE_DEFAULT,
            ink: 0,
            rule: "dashed".into(),
            auto_lock: 5,
            line_numbers: false,
            show_quickbar: true,
            quick_order: QUICK_ORDER_IDS.iter().map(|id| (*id).into()).collect(),
            shortcuts: Shortcuts::default(),
            window: WindowConfig::default(),
        }
    }
}

impl Config {
    /// 与`normalizeDb` 一致的宽松归一化：非法值回退默认。
    pub fn normalize(&mut self) {
        // 只保留浅色（宣纸 + 浅色窗口）与深色（夜墨 + 深色窗口）两套默认模板；
        // 旧版 12 色调或 theme/tone 不一致的配置在这里归一化为对应模板。
        let is_dark = self.theme == "ye" || self.tone == "dark";
        self.theme = if is_dark { "ye" } else { "xuan" }.into();
        self.tone = if is_dark { "dark" } else { "light" }.into();
        if self.lang != "en" {
            self.lang = "zh".into();
        }
        if !LEADING_OPTIONS
            .iter()
            .any(|l| (l - self.leading).abs() < 1e-9)
        {
            self.leading = 2.05;
        }
        if !FONT_IDS.contains(&self.font.as_str()) {
            self.font = "serif".into();
        }
        if !self.size.is_finite() || self.size <= 0.0 {
            self.size = SIZE_DEFAULT;
        }
        self.size =
            ((self.size.clamp(SIZE_MIN, SIZE_MAX) * 2.0).round() / 2.0).clamp(SIZE_MIN, SIZE_MAX);
        self.ink = self.ink.min(3);
        if !RULE_OPTIONS.contains(&self.rule.as_str()) {
            self.rule = "dashed".into();
        }
        if !AUTO_LOCK_OPTIONS.contains(&self.auto_lock) {
            self.auto_lock = 5;
        }
        let mut quick_order: Vec<String> = Vec::with_capacity(QUICK_ORDER_IDS.len());
        for id in &self.quick_order {
            if QUICK_ORDER_IDS.contains(&id.as_str()) && !quick_order.iter().any(|v| v == id) {
                quick_order.push(id.clone());
            }
        }
        for id in QUICK_ORDER_IDS {
            if !quick_order.iter().any(|v| v == id) {
                quick_order.push(id.into());
            }
        }
        self.quick_order = quick_order;
        // 快捷键：空串回退默认；其余保留用户自定义
        let defaults = Shortcuts::default();
        let pairs: [(&mut String, String); 8] = [
            (&mut self.shortcuts.search, defaults.search),
            (&mut self.shortcuts.bold, defaults.bold),
            (&mut self.shortcuts.italic, defaults.italic),
            (&mut self.shortcuts.del, defaults.del),
            (&mut self.shortcuts.strike, defaults.strike),
            (&mut self.shortcuts.divider, defaults.divider),
            (&mut self.shortcuts.settings, defaults.settings),
            (&mut self.shortcuts.lock, defaults.lock),
        ];
        for (slot, default) in pairs {
            if slot.trim().is_empty() {
                *slot = default;
            }
        }
        self.window.width = self.window.width.clamp(WINDOW_MIN_WIDTH, 16_384);
        self.window.height = self.window.height.clamp(WINDOW_MIN_HEIGHT, 16_384);
    }
}

/// `get_config` / `set_config` 返回。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigLoadResult {
    pub config: Config,
    /// `true` = config.json 存在但无法解析，已回退默认值（前端应提示）。
    pub recovered: bool,
}

/// 读取 config.json；不存在 → 默认（recovered=false）；损坏 → 默认（recovered=true）。
pub fn load_config(data_dir: &Path) -> ConfigLoadResult {
    let path = storage::config_path(data_dir);
    let bytes = match std::fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return ConfigLoadResult {
                config: Config::default(),
                recovered: false,
            }
        }
        Err(_) => {
            return ConfigLoadResult {
                config: Config::default(),
                recovered: true,
            }
        }
    };
    // 先确认顶层是 JSON 对象（否则 serde 的「结构体可从数组/空值反序列化」会误判）
    let value: serde_json::Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(_) => {
            return ConfigLoadResult {
                config: Config::default(),
                recovered: true,
            }
        }
    };
    if !value.is_object() {
        return ConfigLoadResult {
            config: Config::default(),
            recovered: true,
        };
    }
    match serde_json::from_value::<Config>(value) {
        Ok(mut config) => {
            config.normalize();
            ConfigLoadResult {
                config,
                recovered: false,
            }
        }
        Err(_) => ConfigLoadResult {
            config: Config::default(),
            recovered: true,
        },
    }
}

/// 进程级 config.json 写锁。
///
/// 所有对 `config.json` 的「读-改-写」路径——`save_config`（整份写入）、
/// `save_config_preserving_window`（前端 `set_config`）、`update_window_config`（窗口 tracker）——
/// 都必须先持有这把锁，确保「锁内重新读取磁盘最新配置 → 只改自己负责的字段 → 原子写回」
/// 串行执行，不会出现两个写入方互相覆盖字段或读到陈旧快照后整份写回。
static CONFIG_WRITE_LOCK: Mutex<()> = Mutex::new(());

fn lock_config_write() -> MutexGuard<'static, ()> {
    CONFIG_WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 归一化后原子写入 `config.json`；**调用方必须已持有 `CONFIG_WRITE_LOCK`**（避免重入死锁）。
fn write_config_unlocked(data_dir: &Path, config: &Config) -> Result<ConfigLoadResult, AppError> {
    storage::ensure_data_dir(data_dir)?;
    let mut normalized = config.clone();
    normalized.normalize();
    let mut bytes = serde_json::to_vec_pretty(&normalized)
        .map_err(|e| AppError::Io(format!("配置序列化失败：{e}")))?;
    bytes.push(b'\n');
    storage::atomic_write_file(&storage::config_path(data_dir), &bytes)?;
    Ok(ConfigLoadResult {
        config: normalized,
        recovered: false,
    })
}

/// 归一化后整份原子写入 config.json（供测试 / 内部完整写入；未知字段如 customQuick 不会落盘）。
/// 内部持有进程级写锁，与其它写路径串行。
pub fn save_config(data_dir: &Path, config: &Config) -> Result<ConfigLoadResult, AppError> {
    let _guard = lock_config_write();
    write_config_unlocked(data_dir, config)
}

/// 前端 `set_config` 路径：**保留磁盘最新 `window`**（窗口几何由 Rust 独占管理，前端传入的
/// `window` 永远不生效），其余字段以 `incoming` 为准。
///
/// - 磁盘存在且解析有效（`!recovered`）→ `incoming.window = disk.config.window`；
/// - 磁盘缺失或损坏（`recovered`）→ 沿用 `incoming.window`。
///
/// 全程持有进程级写锁，与窗口 tracker 的 `update_window_config` 串行合并。
pub fn save_config_preserving_window(
    data_dir: &Path,
    incoming: &Config,
) -> Result<ConfigLoadResult, AppError> {
    let _guard = lock_config_write();
    let disk = load_config(data_dir);
    let has_valid_disk = !disk.recovered && storage::config_path(data_dir).is_file();
    let mut merged = incoming.clone();
    if has_valid_disk {
        merged.window = disk.config.window;
    }
    write_config_unlocked(data_dir, &merged)
}

/// 窗口 tracker 路径：持进程级写锁读取磁盘最新配置（保留前端刚改的设置），
/// 只替换 `window` 字段后归一化并原子写回。
pub fn update_window_config(
    data_dir: &Path,
    window: &WindowConfig,
) -> Result<ConfigLoadResult, AppError> {
    let _guard = lock_config_write();
    let loaded = load_config(data_dir);
    // 磁盘 config.json 损坏时以默认设置为底合并窗口字段并写回；stderr 记一行。
    if loaded.recovered {
        eprintln!(
            "[xin-lock-lite] 配置文件已损坏，已恢复默认设置（窗口状态将按默认配置写回）：{}",
            storage::config_path(data_dir).display()
        );
    }
    let mut merged = loaded.config;
    merged.window = window.clone();
    write_config_unlocked(data_dir, &merged)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn defaults_match_reference() {
        let c = Config::default();
        assert_eq!(c.theme, "xuan");
        assert_eq!(c.tone, "light");
        assert_eq!(c.lang, "zh");
        assert_eq!(c.leading, 2.05);
        assert_eq!(c.font, "serif");
        assert_eq!(c.size, 14.5);
        assert_eq!(c.ink, 0);
        assert_eq!(c.rule, "dashed");
        assert_eq!(c.auto_lock, 5);
        assert!(!c.line_numbers);
        assert!(c.show_quickbar);
        assert_eq!(
            c.shortcuts,
            Shortcuts {
                search: "Ctrl+F".into(),
                bold: "Ctrl+B".into(),
                italic: "Ctrl+I".into(),
                del: "Ctrl+Shift+D".into(),
                strike: "Ctrl+Shift+X".into(),
                divider: "Ctrl+Shift+L".into(),
                settings: "Ctrl+,".into(),
                lock: "Ctrl+Shift+Q".into(),
            }
        );
        assert_eq!(c.window.width, 1100);
        assert_eq!(c.window.height, 760);
        assert_eq!(c.window.x, None);
        assert!(!c.window.maximized);
        // 默认值本身合法，归一化不改变
        let mut n = c.clone();
        n.normalize();
        assert_eq!(n, c);
    }

    #[test]
    fn missing_file_returns_defaults_not_recovered() {
        let tmp = tempfile::tempdir().unwrap();
        let r = load_config(tmp.path());
        assert_eq!(r.config, Config::default());
        assert!(!r.recovered);
    }

    #[test]
    fn save_and_load_roundtrip_camel_case_keys() {
        let tmp = tempfile::tempdir().unwrap();
        let c = Config {
            theme: "ye".into(),
            tone: "dark".into(),
            lang: "en".into(),
            leading: 2.45,
            font: "consolas".into(),
            size: 16.0,
            ink: 2,
            rule: "solid".into(),
            auto_lock: 15,
            line_numbers: true,
            show_quickbar: false,
            quick_order: {
                let mut q = Config::default().quick_order;
                q.swap(0, 4);
                q
            },
            shortcuts: Shortcuts {
                lock: "Ctrl+Alt+L".into(),
                ..Shortcuts::default()
            },
            window: WindowConfig {
                width: 1280,
                height: 900,
                x: Some(-120),
                y: Some(40),
                maximized: true,
            },
        };
        let saved = save_config(tmp.path(), &c).unwrap();
        assert!(!saved.recovered);
        assert_eq!(saved.config, c);

        let loaded = load_config(tmp.path());
        assert!(!loaded.recovered);
        assert_eq!(loaded.config, c);

        let text = std::fs::read_to_string(storage::config_path(tmp.path())).unwrap();
        let v: serde_json::Value = serde_json::from_str(&text).unwrap();
        for key in [
            "theme",
            "tone",
            "lang",
            "leading",
            "font",
            "size",
            "ink",
            "rule",
            "autoLock",
            "lineNumbers",
            "showQuickbar",
            "quickOrder",
            "shortcuts",
            "window",
        ] {
            assert!(v.get(key).is_some(), "缺少键 {key}");
        }
        assert_eq!(v["autoLock"], 15);
        assert_eq!(v["quickOrder"], serde_json::json!(c.quick_order));
        assert_eq!(v["window"]["width"], 1280);
        assert_eq!(v["window"]["x"], -120);
        assert_eq!(v["shortcuts"]["lock"], "Ctrl+Alt+L");
        assert!(v.get("customQuick").is_none());
        // 原子写不残留 tmp
        assert!(!tmp.path().join("config.json.tmp").exists());
    }

    #[test]
    fn corrupt_config_falls_back_to_defaults_with_recovered_flag() {
        let tmp = tempfile::tempdir().unwrap();
        let path = storage::config_path(tmp.path());
        for bad in ["{not json", "", "null", "[]", "{\"theme\": 123}"] {
            std::fs::write(&path, bad).unwrap();
            let r = load_config(tmp.path());
            assert_eq!(r.config, Config::default(), "bad input: {bad}");
            assert!(r.recovered, "bad input should mark recovered: {bad}");
        }
        // 合法 JSON 但部分未知字段：不视为损坏；未知键被忽略
        std::fs::write(&path, r#"{"theme":"ye","tone":"dark","futureKey":true}"#).unwrap();
        let r = load_config(tmp.path());
        assert!(!r.recovered);
        assert_eq!(r.config.theme, "ye");
        assert_eq!(r.config.tone, "dark");
        assert_eq!(r.config.size, 14.5);
    }

    #[test]
    fn custom_quick_is_dropped_and_never_written_to_config() {
        let tmp = tempfile::tempdir().unwrap();
        // 模拟前端把 customQuick 混进 config（含独特敏感串）
        let marker = "CUSTOM_QUICK_SECRET_SHOULD_NOT_BE_IN_CONFIG_9f3a";
        let input = json!({
            "theme": "xuan",
            "customQuick": [{"id": "q1", "name": "邮箱", "text": marker}],
            "recoveryKey": "AAAA-BBBB-CCCC-DDDD-EEEE-FFFF",
            "password": "my-master-password",
            "secretNote": marker
        });
        let mut cfg: Config = serde_json::from_value(input).unwrap();
        cfg.theme = "ye".into();
        cfg.tone = "dark".into();
        save_config(tmp.path(), &cfg).unwrap();
        let text = std::fs::read_to_string(storage::config_path(tmp.path())).unwrap();
        assert!(!text.contains("customQuick"));
        assert!(!text.contains(marker));
        assert!(!text.contains("recoveryKey"));
        assert!(!text.contains("password"));
        assert!(!text.contains("secretNote"));
        // 再读回也不含
        let loaded = load_config(tmp.path());
        assert_eq!(loaded.config.theme, "ye");
        let serialized = serde_json::to_string(&loaded.config).unwrap();
        assert!(!serialized.contains("customQuick"));
        assert!(!serialized.contains(marker));
    }

    #[test]
    fn normalize_clamps_and_repairs_values() {
        let mut c = Config {
            theme: "nope".into(),
            tone: "weird".into(),
            lang: "fr".into(),
            leading: 9.9,
            font: "comic-sans".into(),
            size: 99.0,
            ink: 9,
            rule: "dotted".into(),
            auto_lock: 7,
            line_numbers: true,
            show_quickbar: false,
            quick_order: vec![
                "token:date".into(),
                "unknown".into(),
                "token:date".into(),
                "fmt:b".into(),
            ],
            shortcuts: Shortcuts {
                search: "".into(),
                lock: "Alt+L".into(),
                ..Shortcuts::default()
            },
            window: WindowConfig {
                width: 100,
                height: 100,
                x: None,
                y: None,
                maximized: true,
            },
        };
        c.normalize();
        assert_eq!(c.theme, "xuan");
        assert_eq!(c.tone, "light");
        assert_eq!(c.lang, "zh");
        assert_eq!(c.leading, 2.05);
        assert_eq!(c.font, "serif");
        assert_eq!(c.size, SIZE_MAX);
        assert_eq!(c.ink, 3);
        assert_eq!(c.rule, "dashed");
        assert_eq!(c.auto_lock, 5);
        assert!(c.line_numbers);
        assert!(!c.show_quickbar);
        assert_eq!(c.quick_order[0], "token:date");
        assert_eq!(c.quick_order[1], "fmt:b");
        assert_eq!(c.quick_order.len(), QUICK_ORDER_IDS.len());
        assert_eq!(
            &c.quick_order[2..],
            &[
                "token:newline",
                "token:url",
                "token:user",
                "token:pwd",
                "token:note",
                "token:divider",
                "tpl:ai",
                "fmt:i",
                "fmt:s"
            ]
        );
        assert_eq!(c.shortcuts.search, "Ctrl+F");
        assert_eq!(c.shortcuts.lock, "Alt+L");
        assert_eq!(c.window.width, WINDOW_MIN_WIDTH);
        assert_eq!(c.window.height, WINDOW_MIN_HEIGHT);
        assert!(c.window.maximized);

        // 半档取整与下界
        let mut c2 = Config {
            size: 13.74,
            ..Config::default()
        };
        c2.normalize();
        assert_eq!(c2.size, 13.5);
        c2.size = 13.76;
        c2.normalize();
        assert_eq!(c2.size, 14.0);
        c2.size = 3.0;
        c2.normalize();
        assert_eq!(c2.size, SIZE_MIN);
        c2.size = f64::NAN;
        c2.normalize();
        assert_eq!(c2.size, SIZE_DEFAULT);

        // 合法 lang=en 保留
        let mut c3 = Config {
            lang: "en".into(),
            tone: "dark".into(),
            ..Config::default()
        };
        c3.normalize();
        assert_eq!(c3.lang, "en");
        assert_eq!(c3.theme, "ye");
        assert_eq!(c3.tone, "dark");

        // 已知全部主题 / 字体 ID 均被接受
        for t in THEME_IDS {
            let mut c = Config {
                theme: t.into(),
                ..Config::default()
            };
            c.normalize();
            assert_eq!(c.theme, t);
        }
        for f in FONT_IDS {
            let mut c = Config {
                font: f.into(),
                ..Config::default()
            };
            c.normalize();
            assert_eq!(c.font, f);
        }
        for l in LEADING_OPTIONS {
            let mut c = Config {
                leading: l,
                ..Config::default()
            };
            c.normalize();
            assert_eq!(c.leading, l);
        }
        for a in AUTO_LOCK_OPTIONS {
            let mut c = Config {
                auto_lock: a,
                ..Config::default()
            };
            c.normalize();
            assert_eq!(c.auto_lock, a);
        }
    }

    #[test]
    fn partial_shortcuts_and_window_filled_from_defaults() {
        let c: Config =
            serde_json::from_str(r#"{"shortcuts":{"search":"Ctrl+K"},"window":{"width":900}}"#)
                .unwrap();
        assert_eq!(c.shortcuts.search, "Ctrl+K");
        assert_eq!(c.shortcuts.lock, "Ctrl+Shift+Q");
        assert_eq!(c.window.width, 900);
        assert_eq!(c.window.height, 760);
        assert!(!c.window.maximized);
        assert_eq!(c.theme, "xuan");
    }

    #[test]
    fn set_config_preserves_window_saved_by_tracker() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();

        // 窗口 tracker 先写入窗口状态（含最大化）。
        let tracked = WindowConfig {
            width: 900,
            height: 640,
            x: Some(120),
            y: Some(80),
            maximized: true,
        };
        let tracked_res = update_window_config(dir, &tracked).unwrap();
        assert_eq!(tracked_res.config.window, tracked);

        // 前端 set_config：改 theme / tone，但传入默认（陈旧）window。
        let incoming = Config {
            theme: "ye".into(),
            tone: "dark".into(),
            ..Config::default()
        };
        assert_eq!(incoming.window, WindowConfig::default());
        let res = save_config_preserving_window(dir, &incoming).unwrap();
        assert_eq!(res.config.theme, "ye");
        assert_eq!(res.config.tone, "dark");
        // 磁盘 window 仍是 tracker 写的值，前端传入的 window 被忽略。
        assert_eq!(res.config.window, tracked);

        let disk = load_config(dir).config;
        assert_eq!(disk.theme, "ye");
        assert_eq!(disk.tone, "dark");
        assert_eq!(disk.window, tracked);
    }

    #[test]
    fn window_update_preserves_latest_frontend_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();

        let incoming = Config {
            theme: "ye".into(),
            tone: "dark".into(),
            lang: "en".into(),
            leading: 2.45,
            font: "kai".into(),
            size: 16.0,
            ink: 2,
            rule: "solid".into(),
            auto_lock: 15,
            line_numbers: true,
            show_quickbar: false,
            quick_order: Config::default().quick_order,
            shortcuts: Shortcuts {
                search: "Ctrl+K".into(),
                ..Shortcuts::default()
            },
            window: WindowConfig::default(),
        };
        save_config_preserving_window(dir, &incoming).unwrap();

        let tracked = WindowConfig {
            width: 980,
            height: 700,
            x: Some(-200),
            y: Some(40),
            maximized: false,
        };
        let res = update_window_config(dir, &tracked).unwrap();
        assert_eq!(res.config.window, tracked);

        let disk = load_config(dir).config;
        assert_eq!(disk.theme, "ye");
        assert_eq!(disk.tone, "dark");
        assert_eq!(disk.lang, "en");
        assert_eq!(disk.leading, 2.45);
        assert_eq!(disk.font, "kai");
        assert_eq!(disk.size, 16.0);
        assert_eq!(disk.ink, 2);
        assert_eq!(disk.rule, "solid");
        assert_eq!(disk.auto_lock, 15);
        assert!(disk.line_numbers);
        assert!(!disk.show_quickbar);
        assert_eq!(disk.shortcuts.search, "Ctrl+K");
        assert_eq!(disk.window, tracked);
    }

    #[test]
    fn preserving_window_uses_incoming_when_disk_missing_or_corrupt() {
        // 磁盘缺失 → 沿用 incoming.window
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("data");
        let incoming = Config {
            theme: "xuan".into(),
            window: WindowConfig {
                width: 1000,
                height: 700,
                x: Some(30),
                y: Some(40),
                maximized: false,
            },
            ..Config::default()
        };
        let res = save_config_preserving_window(&dir, &incoming).unwrap();
        assert_eq!(res.config.theme, "xuan");
        assert_eq!(res.config.window, incoming.window);

        // 磁盘损坏 → 同样沿用 incoming.window
        std::fs::write(storage::config_path(&dir), b"{oops").unwrap();
        let incoming2 = Config {
            theme: "ye".into(),
            tone: "dark".into(),
            window: WindowConfig {
                width: 820,
                height: 600,
                x: Some(-10),
                y: Some(20),
                maximized: true,
            },
            ..Config::default()
        };
        let res2 = save_config_preserving_window(&dir, &incoming2).unwrap();
        assert_eq!(res2.config.theme, "ye");
        assert_eq!(res2.config.window, incoming2.window);
        let disk = load_config(&dir).config;
        assert_eq!(disk.theme, "ye");
        assert_eq!(disk.window, incoming2.window);
    }

    #[test]
    fn concurrent_frontend_and_window_writes_do_not_lose_fields() {
        use std::sync::Arc;
        use std::thread;

        let tmp = tempfile::tempdir().unwrap();
        let dir = Arc::new(tmp.path().to_path_buf());
        save_config_preserving_window(dir.as_path(), &Config::default()).unwrap();

        let rounds: i32 = 80;
        let dir_a = Arc::clone(&dir);
        let thread_a = thread::spawn(move || {
            let mut last_theme = String::new();
            for i in 0..rounds {
                last_theme = if i % 2 == 0 {
                    "ye".to_string()
                } else {
                    "xuan".to_string()
                };
                let cfg = Config {
                    theme: last_theme.clone(),
                    tone: if last_theme == "ye" {
                        "dark".into()
                    } else {
                        "light".into()
                    },
                    ..Config::default()
                };
                save_config_preserving_window(dir_a.as_path(), &cfg).unwrap();
            }
            last_theme
        });

        let dir_b = Arc::clone(&dir);
        let thread_b = thread::spawn(move || {
            let mut last = WindowConfig::default();
            for i in 0..rounds {
                last = WindowConfig {
                    width: if i % 2 == 0 { 800 } else { 900 },
                    height: 640,
                    x: Some(50 + i),
                    y: Some(20 + i),
                    maximized: i % 3 == 0,
                };
                update_window_config(dir_b.as_path(), &last).unwrap();
            }
            last
        });

        let last_theme = thread_a.join().unwrap();
        let last_window = thread_b.join().unwrap();
        let disk = load_config(&dir).config;
        assert_eq!(disk.theme, last_theme);
        assert_eq!(disk.window, last_window);
    }

    #[test]
    fn concurrent_frontend_leading_and_window_position_writes_do_not_lose_fields() {
        use std::sync::Arc;
        use std::thread;

        let tmp = tempfile::tempdir().unwrap();
        let dir = Arc::new(tmp.path().to_path_buf());
        save_config_preserving_window(dir.as_path(), &Config::default()).unwrap();

        let rounds: i32 = 80;
        let dir_a = Arc::clone(&dir);
        let thread_a = thread::spawn(move || {
            let mut last_leading = 0.0_f64;
            for i in 0..rounds {
                last_leading = if i % 2 == 0 { 1.65 } else { 2.45 };
                let cfg = Config {
                    leading: last_leading,
                    ..Config::default()
                };
                save_config_preserving_window(dir_a.as_path(), &cfg).unwrap();
            }
            last_leading
        });

        let dir_b = Arc::clone(&dir);
        let thread_b = thread::spawn(move || {
            let mut last = WindowConfig::default();
            for i in 0..rounds {
                last = WindowConfig {
                    width: 1100,
                    height: 760,
                    x: Some(i * 3),
                    y: Some(i * 5),
                    maximized: false,
                };
                update_window_config(dir_b.as_path(), &last).unwrap();
            }
            last
        });

        let last_leading = thread_a.join().unwrap();
        let last_window = thread_b.join().unwrap();
        let disk = load_config(&dir).config;
        assert_eq!(disk.leading, last_leading);
        assert_eq!(disk.window, last_window);
    }

    // ---- corrupt config: update_window_config falls back to defaults and rewrites it ----

    #[test]
    fn update_window_config_recovers_corrupt_file_rv12e() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        std::fs::write(storage::config_path(dir), b"{ not json !!!").unwrap();
        let win = WindowConfig {
            width: 1111,
            height: 777,
            x: Some(10),
            y: Some(20),
            maximized: false,
        };
        let res = update_window_config(dir, &win).unwrap();
        assert!(!res.recovered);
        assert_eq!(res.config.window, win);
        assert_eq!(res.config.theme, Config::default().theme);
        let loaded = load_config(dir);
        assert!(!loaded.recovered, "损坏文件已被默认设置 + 新窗口字段重写");
        assert_eq!(loaded.config.window, win);
    }
}
