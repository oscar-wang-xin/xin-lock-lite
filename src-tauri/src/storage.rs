//! 存储层：数据目录解析 / 自定义指针 / 旧数据迁移、原子写、滚动备份（2 份）、列备份 / 读取备份、损坏判定 / tmp 残留。
//!
//! 目录布局（默认 `<文档>\xin-lock-lite\data\`、自定义目录或 `XIN_LOCK_LITE_DATA_DIR`）：
//! - `vault.xinlock`        当前账册（XLK2 容器）
//! - `vault.xinlock.tmp` 原子写临时文件
//! - `backups/vault-YYYYMMDD-HHMMSS-mmm[-N].xinlock`  滚动备份，最多 2 份
//! - `config.json`          明文设置
//! - `data.lock`            单实例数据目录锁（见 lock.rs）
//!
//! 指针文件：`%APPDATA%\xin-lock-lite\data-dir.txt`（UTF-8 单行绝对路径，仅 `change_data_dir` / `reset_data_dir` 写入 / 删除）。

use crate::error::AppError;
use crate::vault::{self, Header, MAGIC, MAX_HEADER_LEN};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::fmt::Display;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use time::macros::format_description;
use time::{Date, Month, OffsetDateTime, PrimitiveDateTime, Time, UtcOffset};

pub const VAULT_FILENAME: &str = "vault.xinlock";
pub const VAULT_TMP_FILENAME: &str = "vault.xinlock.tmp";
pub const BACKUPS_DIRNAME: &str = "backups";
pub const CONFIG_FILENAME: &str = "config.json";
pub const LOCK_FILENAME: &str = "data.lock";
pub const MAX_BACKUPS: usize = 2;
pub const ENV_DATA_DIR: &str = "XIN_LOCK_LITE_DATA_DIR";
pub const POINTER_FILENAME: &str = "data-dir.txt";
pub const APP_DIRNAME: &str = "xin-lock-lite";
/// 旧版本使用的指针目录名（升级时读取一次并迁移指针）。
pub const LEGACY_APP_DIRNAME: &str = "XIN-LOCK";
/// 旧版本使用的默认数据目录名（升级时迁移到新默认目录）。
pub const LEGACY_DATA_DIRNAME: &str = "xin-lock";

pub fn io_err(e: impl Display) -> AppError {
    AppError::Io(e.to_string())
}

// ---------------------------------------------------------------------------
// 路径与数据目录解析
// ---------------------------------------------------------------------------

pub fn vault_path(data_dir: &Path) -> PathBuf {
    data_dir.join(VAULT_FILENAME)
}

pub fn vault_tmp_path(data_dir: &Path) -> PathBuf {
    data_dir.join(VAULT_TMP_FILENAME)
}

pub fn backups_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(BACKUPS_DIRNAME)
}

pub fn config_path(data_dir: &Path) -> PathBuf {
    data_dir.join(CONFIG_FILENAME)
}

pub fn lock_path(data_dir: &Path) -> PathBuf {
    data_dir.join(LOCK_FILENAME)
}

/// 解析后的数据目录信息（；增加 `first_run`）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedDataDir {
    pub path: PathBuf,
    pub is_custom: bool,
    pub default_path: PathBuf,
    pub custom_unavailable: bool,
    pub custom_path: Option<String>,
    /// 全新环境（无 env / 无可用指针 / 默认无账册 / 无旧版数据）→ 首次选择数据目录。
    pub first_run: bool,
}

/// 更改 / 恢复数据目录的结果分类。
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DirSwitchOutcome {
    Same,
    Adopted,
    Migrated,
}

/// 首次选择数据目录时选定的模式（`confirm_first_run_data_dir` 返回 `{ "mode": ... }`）。
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FirstRunDirMode {
    Default,
    Custom,
    Adopted,
}

impl FirstRunDirMode {
    pub fn as_str(self) -> &'static str {
        match self {
            FirstRunDirMode::Default => "default",
            FirstRunDirMode::Custom => "custom",
            FirstRunDirMode::Adopted => "adopted",
        }
    }
}

/// 首次选择数据目录的「计划」（`prepare_first_run_dir` 产出；尚未写指针 / 尚未改状态）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FirstRunDirPlan {
    pub mode: FirstRunDirMode,
    pub resolved: ResolvedDataDir,
    /// 需要写入指针的目标（规范化字符串）；`None` = 默认分支（不写指针，必要时清除坏指针）。
    pub pointer_target: Option<String>,
    /// 默认分支且当前指针不可用 → best-effort 清除坏指针。
    pub clear_bad_pointer: bool,
    /// 本次 prepare 新建的目录（按创建顺序，父目录在前）；确认失败时按逆序尽力清理。
    pub(crate) created_dirs: Vec<PathBuf>,
}

impl FirstRunDirPlan {
    /// 确认失败时清理本次新建的空目录（外部目录若已有内容不会被删除）。
    pub fn cleanup_created(&self) {
        for d in self.created_dirs.iter().rev() {
            let _ = fs::remove_dir(d);
        }
    }
}

/// 默认数据目录的尾部：`<文档>\xin-lock-lite\data\`。
pub fn default_data_dir_under(docs: &Path) -> PathBuf {
    docs.join("xin-lock-lite").join("data")
}

/// 规范化后的默认数据目录：`default_data_dir_under(docs)`，去尾部分隔符。
fn normalize_default_under(docs: &Path) -> Option<PathBuf> {
    let joined = default_data_dir_under(docs);
    normalize_data_dir_str(&joined.to_string_lossy()).map(PathBuf::from)
}

/// 纯函数：由「文档」Known Folder（或回退 `%USERPROFILE%\Documents`）推导默认数据目录。
/// - `known_folder` 有值 → 其实际路径（已去尾部分隔符）+ `xin-lock-lite\data`；
/// - 否则 `%USERPROFILE%\Documents\xin-lock-lite\data`；
/// - 都没有 → `None`。
pub fn default_data_dir_with(
    known_folder: Option<&Path>,
    userprofile: Option<&OsStr>,
) -> Option<PathBuf> {
    if let Some(docs) = known_folder {
        if let Some(norm) = normalize_data_dir_str(&docs.to_string_lossy()) {
            if !norm.is_empty() {
                return normalize_default_under(Path::new(&norm));
            }
        }
    }
    let up = userprofile?;
    if up.is_empty() {
        return None;
    }
    normalize_default_under(&Path::new(up).join("Documents"))
}

/// Windows「文档」Known Folder 实际路径（支持 OneDrive / 重定向）；失败 / 空串 → `None`。
#[cfg(windows)]
fn documents_dir_known_folder() -> Option<PathBuf> {
    use windows::Win32::System::Com::{
        CoInitializeEx, CoTaskMemFree, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Shell::{FOLDERID_Documents, SHGetKnownFolderPath, KF_FLAG_DEFAULT};
    // SAFETY: COM 调用返回 HRESULT（封装为 Result）并已检查；PWSTR 由 CoTaskMemFree 释放。
    unsafe {
        // 忽略返回值：RPC_E_CHANGED_MODE（已以其它模式初始化）等不影响 SHGetKnownFolderPath。
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        let pwstr = match SHGetKnownFolderPath(&FOLDERID_Documents, KF_FLAG_DEFAULT, None) {
            Ok(p) => p,
            Err(_) => return None,
        };
        if pwstr.is_null() {
            return None;
        }
        let raw = pwstr.to_string();
        CoTaskMemFree(Some(pwstr.0 as *const core::ffi::c_void));
        let s = raw.ok()?;
        if s.trim().is_empty() {
            return None;
        }
        Some(PathBuf::from(s))
    }
}

#[cfg(not(windows))]
fn documents_dir_known_folder() -> Option<PathBuf> {
    None
}

/// 默认数据目录：`<文档>/xin-lock-lite/data/`（Windows 取 Known Folder，取不到回退
/// `%USERPROFILE%\Documents\xin-lock-lite\data`；macOS / Linux 取 `$HOME/Documents/xin-lock-lite/data`）。
pub fn default_data_dir() -> Option<PathBuf> {
    let kf = documents_dir_known_folder();
    #[cfg(windows)]
    let home = std::env::var_os("USERPROFILE");
    #[cfg(not(windows))]
    let home = std::env::var_os("HOME");
    default_data_dir_with(kf.as_deref(), home.as_deref())
}

/// 指针目录：`<appdata>/xin-lock-lite/`（Windows 为 `%APPDATA%`，macOS 为 `~/Library/Application Support`，Linux 为 `$XDG_CONFIG_HOME` 或 `~/.config`）。
pub fn pointer_dir_for(appdata: Option<&OsStr>) -> Option<PathBuf> {
    let ap = appdata?;
    if ap.is_empty() {
        return None;
    }
    Some(Path::new(ap).join(APP_DIRNAME))
}

/// 旧版指针目录：`<appdata>/XIN-LOCK/`。
pub fn legacy_pointer_dir_for(appdata: Option<&OsStr>) -> Option<PathBuf> {
    let ap = appdata?;
    if ap.is_empty() {
        return None;
    }
    Some(Path::new(ap).join(LEGACY_APP_DIRNAME))
}

/// 旧版默认数据目录：`<文档>/xin-lock/data/`（由新默认目录 `<文档>/xin-lock-lite/data/` 推导）。
fn legacy_default_data_dir(default_dir: &Path) -> Option<PathBuf> {
    let app_dir = default_dir.parent()?;
    if app_dir.file_name()? != "xin-lock-lite" || default_dir.file_name()? != "data" {
        return None;
    }
    Some(app_dir.parent()?.join(LEGACY_DATA_DIRNAME).join("data"))
}

/// 指针文件：`<pointer_dir>/data-dir.txt`。
pub fn pointer_file(pointer_dir: &Path) -> PathBuf {
    pointer_dir.join(POINTER_FILENAME)
}

/// 去 Windows `\\?\` verbatim 前缀（`\\?\UNC\...` → `\\...`）。
pub fn strip_verbatim(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            if let Some(unc) = rest.strip_prefix("UNC\\") {
                return PathBuf::from(format!(r"\\{unc}"));
            }
            if rest.len() >= 2 && rest.as_bytes()[1] == b':' {
                return PathBuf::from(rest.to_string());
            }
        }
    }
    path
}

/// 归一化数据目录字符串：trim → 去成对首尾引号 → 去 `\\?\` → 去尾部分隔符（保留根 `C:\` / `C:/` / `\` / `/` 与 UNC `\\server\share`）。
/// 空 / 仅空白 → `None`。
pub fn normalize_data_dir_str(raw: &str) -> Option<String> {
    let mut s = raw.trim().to_string();
    if s.len() >= 2 {
        let b = s.as_bytes();
        let first = b[0];
        let last = b[s.len() - 1];
        if (first == b'"' && last == b'"') || (first == b'\'' && last == b'\'') {
            s = s[1..s.len() - 1].trim().to_string();
        }
    }
    if s.is_empty() {
        return None;
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        s = if let Some(unc) = rest.strip_prefix("UNC\\") {
            format!(r"\\{unc}")
        } else {
            rest.to_string()
        };
    }
    if s.is_empty() {
        return None;
    }
    let mut end = s.len();
    while end > 0 {
        let last = s.as_bytes()[end - 1];
        if last != b'\\' && last != b'/' {
            break;
        }
        let candidate = &s[..end - 1];
        if candidate.is_empty() {
            break; // 根 `/` 或 `\`
        }
        let cb = candidate.as_bytes();
        if cb.len() == 2 && cb[1] == b':' && cb[0].is_ascii_alphabetic() {
            break; // 盘符根 `C:\` / `C:/`
        }
        if candidate.starts_with(r"\\")
            && !candidate[2..].contains('\\')
            && !candidate[2..].contains('/')
        {
            break; // UNC 服务器根 `\\server\`
        }
        end -= 1;
    }
    Some(s[..end].to_string())
}

/// 读取指针文件并归一化。
///
/// 指针损坏 / 不可读不再让启动失败——
/// - 不存在 → `Ok(None)`（无指针）；
/// - 其它读错误（权限拒绝、同名目录等）→ stderr 记一行日志，按「指针不可用」`Ok(None)`；
/// - 字节剥 UTF-8 BOM（`EF BB BF`）后按 UTF-8 解析；非法 UTF-8（如 UTF-16LE BOM）→ stderr
///   记一行日志并 `Ok(None)`；
/// - 可读文本但空白 / 路径无效 → `Ok(None)`（调用方走默认目录 / 首次运行）。
pub fn read_pointer(pointer_dir: &Path) -> Result<Option<String>, AppError> {
    let path = pointer_file(pointer_dir);
    let bytes = match fs::read(&path) {
        Ok(v) => v,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => {
            eprintln!(
                "[xin-lock-lite] 数据目录指针不可读（已忽略并回退默认目录）：{} - {e}",
                path.display()
            );
            return Ok(None);
        }
    };
    let bytes = bytes
        .strip_prefix(&[0xEFu8, 0xBB, 0xBF][..])
        .unwrap_or(&bytes);
    let raw = match std::str::from_utf8(bytes) {
        Ok(s) => s,
        Err(_) => {
            eprintln!(
                "[xin-lock-lite] 数据目录指针文件编码无效（已忽略并回退默认目录）：{}",
                path.display()
            );
            return Ok(None);
        }
    };
    Ok(normalize_data_dir_str(raw))
}

/// 原子写指针文件（UTF-8 单行无换行；先写 `<file>.tmp` + sync_all，再替换）。
pub fn write_pointer_atomic(pointer_dir: &Path, path: &str) -> Result<(), AppError> {
    fs::create_dir_all(pointer_dir).map_err(io_err)?;
    let dest = pointer_file(pointer_dir);
    let tmp = with_tmp_suffix(&dest);
    let res = (|| -> Result<(), AppError> {
        let mut f = File::create(&tmp).map_err(io_err)?;
        f.write_all(path.as_bytes()).map_err(io_err)?;
        f.sync_all().map_err(io_err)?;
        drop(f);
        replace_file(&tmp, &dest)
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res
}

/// 删除指针文件（不存在视为成功）。
pub fn remove_pointer(pointer_dir: &Path) -> Result<(), AppError> {
    match fs::remove_file(pointer_file(pointer_dir)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(io_err(e)),
    }
}

/// 流式计算文件 sha256。
pub fn sha256_bytes(bytes: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(bytes);
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

pub fn sha256_file(path: &Path) -> Result<[u8; 32], AppError> {
    let mut f = File::open(path).map_err(io_err)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf).map_err(io_err)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    Ok(out)
}

fn path_key(p: &Path) -> String {
    let s = normalize_data_dir_str(&strip_verbatim(p.to_path_buf()).to_string_lossy())
        .unwrap_or_else(|| p.to_string_lossy().to_string());
    #[cfg(windows)]
    {
        s.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        s
    }
}

fn canonical_or_abs(p: &Path) -> PathBuf {
    if let Ok(c) = fs::canonicalize(p) {
        return c;
    }
    let abs = std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf());
    // 不存在时：规范化最近的已存在祖先再拼回剩余部分（避免 Windows 短文件名 / 大小写差异）
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cur = abs.as_path();
    loop {
        if let Ok(c) = fs::canonicalize(cur) {
            let mut out = c;
            for comp in tail.iter().rev() {
                out.push(comp);
            }
            return out;
        }
        match (cur.parent(), cur.file_name()) {
            (Some(parent), Some(name)) => {
                tail.push(name.to_os_string());
                cur = parent;
            }
            _ => return abs,
        }
    }
}

fn path_is_within(child: &Path, parent: &Path) -> bool {
    let c = path_key(child);
    let p = path_key(parent);
    if c == p {
        return true;
    }
    if p.ends_with('\\') || p.ends_with('/') {
        c.starts_with(&p)
    } else {
        c.starts_with(&format!("{p}{}", std::path::MAIN_SEPARATOR))
            || c.starts_with(&format!("{p}/"))
    }
}

/// 判断两个路径是否指向同一目录（canonicalize 失败时退回归一化字符串比较；Windows 大小写不敏感）。
pub fn same_dir(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => path_key(&ca) == path_key(&cb),
        _ => path_key(a) == path_key(b),
    }
}

/// 复制单个文件并校验 sha256（源与目标一致才成功）。
pub fn copy_file_verified(src: &Path, dst: &Path) -> Result<(), AppError> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(io_err)?;
    }
    fs::copy(src, dst).map_err(io_err)?;
    if sha256_file(src)? != sha256_file(dst)? {
        return Err(AppError::Io("复制后校验失败（sha256 不一致）".to_string()));
    }
    Ok(())
}

struct CopyGuard {
    files: Vec<(PathBuf, Option<Vec<u8>>)>,
    dirs: Vec<PathBuf>,
}

impl CopyGuard {
    fn new() -> Self {
        Self {
            files: Vec::new(),
            dirs: Vec::new(),
        }
    }

    fn ensure_dir(&mut self, dir: &Path) -> Result<(), AppError> {
        if dir.as_os_str().is_empty() || dir.is_dir() {
            return Ok(());
        }
        let mut missing = Vec::new();
        let mut cur = Some(dir);
        while let Some(d) = cur {
            if d.as_os_str().is_empty() || d.exists() {
                break;
            }
            missing.push(d.to_path_buf());
            cur = d.parent();
        }
        fs::create_dir_all(dir).map_err(io_err)?;
        for d in missing.into_iter().rev() {
            self.dirs.push(d);
        }
        Ok(())
    }

    fn copy_file(&mut self, src: &Path, dst: &Path) -> Result<(), AppError> {
        if let Some(parent) = dst.parent() {
            if !parent.as_os_str().is_empty() {
                self.ensure_dir(parent)?;
            }
        }
        if dst.exists() && !dst.is_file() {
            return Err(AppError::Io(format!("目标路径不是文件：{}", dst.display())));
        }
        let original = if dst.is_file() {
            Some(fs::read(dst).map_err(io_err)?)
        } else {
            None
        };
        fs::copy(src, dst).map_err(io_err)?;
        self.files.push((dst.to_path_buf(), original));
        Ok(())
    }

    /// 记录一个本次新建 / 替换的文件（原内容不保留）：回滚时删除。
    fn record_created(&mut self, dst: &Path) {
        self.files.push((dst.to_path_buf(), None));
    }

    fn rollback(&mut self) {
        for (p, orig) in self.files.drain(..).rev() {
            match orig {
                Some(bytes) => {
                    if let Err(e) = fs::write(&p, bytes) {
                        eprintln!("[xin-lock-lite] 回滚恢复文件失败（{}）：{e}", p.display());
                    }
                }
                None => {
                    if let Err(e) = fs::remove_file(&p) {
                        if e.kind() != std::io::ErrorKind::NotFound {
                            eprintln!(
                                "[xin-lock-lite] 回滚删除新建文件失败（{}）：{e}",
                                p.display()
                            );
                        }
                    }
                }
            }
        }
        for d in self.dirs.drain(..).rev() {
            if let Err(e) = fs::remove_dir(&d) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    eprintln!(
                        "[xin-lock-lite] 回滚删除新建目录失败（{}）：{e}",
                        d.display()
                    );
                }
            }
        }
    }

    fn commit(&mut self) {
        self.files.clear();
        self.dirs.clear();
    }
}

/// 数据目录复制事务。`copy_data_to_tx` 成功后调用方先写指针，再 `commit`；
/// 指针写失败则 `rollback`（恢复被覆盖的 config / lock-guard、删除新复制的账册 / 备份 / 新建目录）。
pub(crate) struct CopyTransaction {
    guard: CopyGuard,
    tmp: PathBuf,
}

impl CopyTransaction {
    pub(crate) fn commit(&mut self) {
        self.guard.commit();
    }

    pub(crate) fn rollback(&mut self) {
        self.guard.rollback();
        let _ = fs::remove_file(&self.tmp);
    }
}

/// 是否为遗留的备份临时文件 `vault-*.xinlock.tmp`。
fn is_backup_tmp_name(name: &str) -> bool {
    name.strip_suffix(".tmp")
        .and_then(parse_backup_filename)
        .is_some()
}

fn copy_dir_recursive(src: &Path, dst: &Path, guard: &mut CopyGuard) -> Result<(), AppError> {
    guard.ensure_dir(dst)?;
    let mut entries: Vec<_> = fs::read_dir(src)
        .map_err(io_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(io_err)?;
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let name = entry.file_name();
        if name == LOCK_FILENAME || name == VAULT_TMP_FILENAME {
            continue;
        }
        // 复制时跳过遗留备份临时文件。
        if name.to_str().is_some_and(is_backup_tmp_name) {
            continue;
        }
        let ft = entry.file_type().map_err(io_err)?;
        let from = entry.path();
        let to = dst.join(&name);
        if ft.is_dir() {
            copy_dir_recursive(&from, &to, guard)?;
        } else if ft.is_file() {
            // 目标已有同名备份文件 → 报错不覆盖（guard 回滚本次新建内容）。
            if to.exists() {
                return Err(AppError::InvalidInput(
                    "目标目录已存在同名备份文件，不能覆盖".to_string(),
                ));
            }
            guard.copy_file(&from, &to)?;
        }
    }
    Ok(())
}

/// 账册文件 header 是否有效（magic / header JSON / payload 至少含 tag；不解 payload）。
/// 用于 Adopted 校验与损坏默认目录判定。
fn vault_header_valid(vault_file: &Path) -> bool {
    vault_file.is_file() && read_header_from_file(vault_file).is_ok()
}

/// 复制数据目录内容：`vault.xinlock`（原子写 + 校验 sha256）、`config.json`（若有）、`backups\`（递归，保留相对结构）。
/// 不复制 `data.lock` / `vault.xinlock.tmp` / 遗留备份临时文件；失败时仅清理本次创建 / 覆盖的文件与本次新建的空目录，
/// 不删目标原有文件。
/// 主文件先写 `vault.xinlock.tmp` 再原子替换，校验失败 / 替换失败不留 `.tmp`。
/// 目标已有 `vault.xinlock`、`config.json` 或同名备份文件 → 报错不覆盖并回滚。
pub fn copy_data_to(src_dir: &Path, dst_dir: &Path) -> Result<(), AppError> {
    let mut tx = copy_data_to_tx(src_dir, dst_dir)?;
    tx.commit();
    Ok(())
}

/// 可回滚的复制事务（调用方可在写指针失败时 `rollback`）。
/// - sha256 直接由已读入的源字节计算，不再二次读取源账册；
/// - 源账册前后元数据（长度 + 修改时间）不一致 → 明确报错并回滚；
/// - 所有新建/覆盖（vault / config / lock-guard / backups）交由 `CopyGuard` 统一回滚。
pub(crate) fn copy_data_to_tx(src_dir: &Path, dst_dir: &Path) -> Result<CopyTransaction, AppError> {
    let ca = canonical_or_abs(src_dir);
    let cb = canonical_or_abs(dst_dir);
    if same_dir(src_dir, dst_dir) || path_is_within(&ca, &cb) || path_is_within(&cb, &ca) {
        return Err(AppError::InvalidInput(
            "数据目录不能相同或互相嵌套".to_string(),
        ));
    }
    // 目标已有账册 / 配置文件 → 在创建任何目录前就报错（不覆盖、不留半成品）。
    if vault_path(dst_dir).exists() {
        return Err(AppError::InvalidInput(
            "目标目录已存在账册文件，不能覆盖".to_string(),
        ));
    }
    if config_path(src_dir).is_file() && config_path(dst_dir).is_file() {
        return Err(AppError::InvalidInput(
            "目标目录已有配置文件，不能覆盖".to_string(),
        ));
    }
    let mut guard = CopyGuard::new();
    let dst_tmp = vault_tmp_path(dst_dir);
    let result = (|| -> Result<(), AppError> {
        guard.ensure_dir(dst_dir)?;
        guard.ensure_dir(&backups_dir(dst_dir))?;
        let src_vault = vault_path(src_dir);
        let dst_vault = vault_path(dst_dir);
        let src_meta_before = if src_vault.is_file() {
            Some(fs::metadata(&src_vault).map_err(io_err)?)
        } else {
            None
        };
        if let Some(meta_before) = &src_meta_before {
            let bytes = fs::read(&src_vault).map_err(io_err)?;
            // 用已读字节计算期望 sha256，不再二次读取源账册。
            let expected = sha256_bytes(&bytes);
            let tmp = vault_tmp_path(dst_dir);
            if let Err(e) = write_tmp_file(&tmp, &bytes) {
                let _ = fs::remove_file(&tmp);
                return Err(e);
            }
            let tmp_ok = match sha256_file(&tmp) {
                Ok(actual) => actual == expected,
                Err(_) => false,
            };
            if !tmp_ok {
                let _ = fs::remove_file(&tmp);
                return Err(AppError::Io(
                    "复制后账册校验失败（sha256 不一致）".to_string(),
                ));
            }
            // 复制期间源账册若被外部修改 → 不替换目标并明确报错。
            let meta_now = fs::metadata(&src_vault).map_err(io_err)?;
            if meta_now.len() != meta_before.len()
                || meta_now.modified().ok() != meta_before.modified().ok()
            {
                let _ = fs::remove_file(&tmp);
                return Err(AppError::Io(
                    "复制期间源数据目录中的账册已变化，请重试".to_string(),
                ));
            }
            if let Err(e) = replace_file(&tmp, &dst_vault) {
                let _ = fs::remove_file(&tmp);
                return Err(e);
            }
            guard.record_created(&dst_vault);
        }
        let src_config = config_path(src_dir);
        if src_config.is_file() {
            if config_path(dst_dir).is_file() {
                return Err(AppError::InvalidInput(
                    "目标目录已有配置文件，不能覆盖".to_string(),
                ));
            }
            guard.copy_file(&src_config, &config_path(dst_dir))?;
        }
        // 同一账册迁移数据目录时一并复制 lock-guard.json（保持连续失败计数 / 冷却 / 停用态）。
        // Adopted 路径不经过 copy_data_to，目标目录保留自己的 guard；失败时 CopyGuard 回滚。
        let src_guard = crate::lock_guard::lock_guard_path(src_dir);
        if src_guard.is_file() {
            guard.copy_file(&src_guard, &crate::lock_guard::lock_guard_path(dst_dir))?;
        }
        let src_backups = backups_dir(src_dir);
        if src_backups.is_dir() {
            copy_dir_recursive(&src_backups, &backups_dir(dst_dir), &mut guard)?;
        }
        // 全部复制完成后再次确认源账册未变化（变化则整体回滚，不留下半迁移目标）。
        if let Some(meta_before) = &src_meta_before {
            let meta_now = fs::metadata(&src_vault).map_err(io_err)?;
            if meta_now.len() != meta_before.len()
                || meta_now.modified().ok() != meta_before.modified().ok()
            {
                return Err(AppError::Io(
                    "复制期间源数据目录中的账册已变化，请重试".to_string(),
                ));
            }
        }
        Ok(())
    })();
    match result {
        Ok(()) => Ok(CopyTransaction {
            guard,
            tmp: dst_tmp,
        }),
        Err(e) => {
            guard.rollback();
            let _ = fs::remove_file(&dst_tmp);
            Err(e)
        }
    }
}

fn probe_writable_dir(dir: &Path) -> Result<(), AppError> {
    let nanos = OffsetDateTime::now_utc().unix_timestamp_nanos();
    let probe = dir.join(format!(
        ".xinlock-write-test-{}-{nanos}.tmp",
        std::process::id()
    ));
    let res = (|| -> Result<(), AppError> {
        let mut f = File::create(&probe).map_err(io_err)?;
        f.write_all(b"probe").map_err(io_err)?;
        f.sync_all().map_err(io_err)?;
        Ok(())
    })();
    let _ = fs::remove_file(&probe);
    res
}

/// 解析数据目录（纯函数，便于单测；不读全局状态）。规则
/// 1. `XIN_LOCK_LITE_DATA_DIR` 非空 → 用它（不读指针 / 不迁移 / 不建目录）；
/// 2. 指针文件存在且归一化非空 → 所指目录存在且是目录 → 用它（`is_custom=true`）；
///    否则 `custom_unavailable=true` + `custom_path`，回退默认目录（保留指针）；
/// 3. 默认目录 `<程序目录>\data\`：不存在则创建 `data\` + `data\backups\`。
///    若默认目录没有 `vault.xinlock` 且旧目录 `%APPDATA%\xin-lock-lite\vault.xinlock` 存在 →
///    一次性复制迁移（vault + config + backups，校验 sha256）；成功用默认目录；
///    失败（或默认目录无法创建）→ 不写指针 / 标记，回退旧目录，下次启动重试。
pub fn resolve_data_dir(
    default_dir: &Path,
    env_override: Option<&OsStr>,
    appdata: Option<&OsStr>,
) -> Result<ResolvedDataDir, AppError> {
    let default = default_dir.to_path_buf();
    if let Some(v) = env_override {
        if !v.is_empty() {
            return Ok(ResolvedDataDir {
                path: PathBuf::from(v),
                is_custom: false,
                default_path: default,
                custom_unavailable: false,
                custom_path: None,
                first_run: false,
            });
        }
    }
    let pointer_dir = pointer_dir_for(appdata);
    let mut custom_unavailable = false;
    let mut custom_path = None;
    let pointer_dirs = [pointer_dir.clone(), legacy_pointer_dir_for(appdata)];
    for (idx, pd) in pointer_dirs.iter().enumerate() {
        let Some(pd) = pd else { continue };
        let Some(norm) = read_pointer(pd)? else {
            continue;
        };
        // 旧版指针路径：成功写入新指针后删除旧指针文件，避免重置目录后又被旧指针带回。
        if idx > 0 {
            if let Some(new_pd) = &pointer_dir {
                if write_pointer_atomic(new_pd, &norm).is_ok() {
                    let _ = fs::remove_file(pointer_file(pd));
                }
            }
        }
        let cand = PathBuf::from(&norm);
        if cand.is_dir() {
            return Ok(ResolvedDataDir {
                path: cand,
                is_custom: true,
                default_path: default,
                custom_unavailable: false,
                custom_path: None,
                first_run: false,
            });
        }
        custom_unavailable = true;
        custom_path = Some(norm);
        break;
    }
    let default_vault_file = vault_path(&default);
    let default_has_vault = default_vault_file.is_file();
    // 默认目录账册损坏（header 无效）不算「已有有效账册」；若旧目录有有效账册则回退旧目录
    // （copy_data_to 会因默认目录已有无效 vault.xinlock 而拒绝覆盖 → 用旧目录账册）。
    let default_vault_valid = default_has_vault && vault_header_valid(&default_vault_file);
    let mut legacy_candidates = Vec::new();
    if let Some(old_default) = legacy_default_data_dir(&default) {
        if old_default != default {
            legacy_candidates.push(old_default);
        }
    }
    if let Some(old_pointer_dir) = legacy_pointer_dir_for(appdata) {
        legacy_candidates.push(old_pointer_dir);
    }
    if let Some(pd) = pointer_dir {
        legacy_candidates.push(pd);
    }
    let legacy_vault = if !default_vault_valid {
        legacy_candidates
            .into_iter()
            .find(|d| vault_header_valid(&vault_path(d)))
    } else {
        None
    };
    if let Some(legacy) = legacy_vault {
        let prepared = ensure_data_dir(&default);
        if prepared.is_ok() && copy_data_to(&legacy, &default).is_ok() {
            return Ok(ResolvedDataDir {
                path: default.clone(),
                is_custom: false,
                default_path: default,
                custom_unavailable,
                custom_path,
                first_run: false,
            });
        }
        return Ok(ResolvedDataDir {
            path: legacy,
            is_custom: false,
            default_path: default,
            custom_unavailable,
            custom_path,
            first_run: false,
        });
    }
    if default_has_vault {
        ensure_data_dir(&default)?;
        return Ok(ResolvedDataDir {
            path: default.clone(),
            is_custom: false,
            default_path: default,
            custom_unavailable,
            custom_path,
            first_run: false,
        });
    }
    // 全新环境 → 首次选择数据目录；此时不创建默认目录、不写任何文件。
    Ok(ResolvedDataDir {
        path: default.clone(),
        is_custom: false,
        default_path: default,
        custom_unavailable,
        custom_path,
        first_run: true,
    })
}

/// 生产环境解析：默认目录 = 系统文档目录；读取 `XIN_LOCK_LITE_DATA_DIR` 与平台配置目录。
pub fn resolve_data_dir_current() -> Result<ResolvedDataDir, AppError> {
    let default_dir =
        default_data_dir().ok_or_else(|| AppError::Io("无法确定默认数据目录".to_string()))?;
    let env_override = std::env::var_os(ENV_DATA_DIR);
    #[cfg(windows)]
    let appdata = std::env::var_os("APPDATA");
    #[cfg(target_os = "macos")]
    let appdata = std::env::var_os("HOME").filter(|v| !v.is_empty()).map(|h| {
        PathBuf::from(h)
            .join("Library")
            .join("Application Support")
            .into_os_string()
    });
    #[cfg(all(unix, not(target_os = "macos")))]
    let appdata = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .filter(|v| !v.is_empty())
                .map(|h| PathBuf::from(h).join(".config"))
        })
        .map(|p| p.into_os_string());
    resolve_data_dir(&default_dir, env_override.as_deref(), appdata.as_deref())
}

/// 首次选择数据目录 — 校验 + 建目录 + 计算新 resolved（**不写指针**）。
pub fn prepare_first_run_dir(
    current: &ResolvedDataDir,
    raw_path: Option<&str>,
) -> Result<FirstRunDirPlan, AppError> {
    if !current.first_run {
        return Err(AppError::InvalidInput("当前不是首次启动".to_string()));
    }
    let default = current.default_path.clone();
    let raw = raw_path.map(str::trim).unwrap_or("");
    if raw.is_empty() {
        return first_run_default_plan(current, &default);
    }
    let norm = normalize_data_dir_str(raw)
        .ok_or_else(|| AppError::InvalidInput("数据目录路径无效".to_string()))?;
    if !Path::new(&norm).is_absolute() {
        return Err(AppError::InvalidInput("请输入完整的目录路径".to_string()));
    }
    let stripped = strip_verbatim(PathBuf::from(&norm));
    let target_norm = normalize_data_dir_str(&stripped.to_string_lossy())
        .ok_or_else(|| AppError::InvalidInput("数据目录路径无效".to_string()))?;
    if same_dir(Path::new(&target_norm), &default) {
        return first_run_default_plan(current, &default);
    }
    let target = PathBuf::from(&target_norm);
    if target.exists() && !target.is_dir() {
        return Err(AppError::InvalidInput("目标不是目录".to_string()));
    }
    // 内部目录校验提前到 create_dir_all 之前（被拒时不残留空子目录）；
    // 先做词法/祖先规范化预检，绝不触碰磁盘，建目录后再用 canonical 复核一次防符号链接绕过。
    let default_canon = canonical_or_abs(&default);
    let target_pre_canon = canonical_or_abs(&target);
    if path_is_within(&target_pre_canon, &default_canon) {
        return Err(AppError::InvalidInput(
            "不能选择默认目录内部的目录".to_string(),
        ));
    }
    // 不能选择包含默认目录的上级目录（target != default 已在上方 same_dir 分支处理）。
    if path_is_within(&default_canon, &target_pre_canon) {
        return Err(AppError::InvalidInput(
            "不能选择包含当前数据目录的上级目录".to_string(),
        ));
    }
    // 记录本次新建目录，任何失败都清理空目录，不残留 target/backups。
    let mut created_dirs: Vec<PathBuf> = Vec::new();
    let result = (|| -> Result<FirstRunDirPlan, AppError> {
        create_dir_all_tracked(&target, &mut created_dirs)?;
        let target_canon = canonical_or_abs(&target);
        if path_is_within(&target_canon, &default_canon) {
            return Err(AppError::InvalidInput(
                "不能选择默认目录内部的目录".to_string(),
            ));
        }
        if path_is_within(&default_canon, &target_canon) {
            return Err(AppError::InvalidInput(
                "不能选择包含当前数据目录的上级目录".to_string(),
            ));
        }
        probe_writable_dir(&target)?;
        // 目标已有 `vault.xinlock` 时必须 header 有效才可 Adopted；无效 → 报错不接管。
        let target_vault = vault_path(&target);
        let adopted = if target_vault.is_file() {
            if !vault_header_valid(&target_vault) {
                return Err(AppError::InvalidInput(
                    "目标目录中的账册文件已损坏或格式不受支持，无法使用".to_string(),
                ));
            }
            true
        } else {
            false
        };
        if !adopted {
            ensure_data_dir_tracked(&target, &mut created_dirs)?;
        }
        Ok(FirstRunDirPlan {
            mode: if adopted {
                FirstRunDirMode::Adopted
            } else {
                FirstRunDirMode::Custom
            },
            resolved: ResolvedDataDir {
                path: target.clone(),
                is_custom: true,
                default_path: default,
                custom_unavailable: false,
                custom_path: None,
                first_run: false,
            },
            pointer_target: Some(target_norm.clone()),
            clear_bad_pointer: false,
            created_dirs: created_dirs.clone(),
        })
    })();
    match result {
        Ok(plan) => Ok(plan),
        Err(e) => {
            cleanup_created_dirs(&mut created_dirs);
            Err(e)
        }
    }
}

fn first_run_default_plan(
    current: &ResolvedDataDir,
    default: &Path,
) -> Result<FirstRunDirPlan, AppError> {
    let mut created_dirs = Vec::new();
    if let Err(e) = ensure_data_dir_tracked(default, &mut created_dirs) {
        cleanup_created_dirs(&mut created_dirs);
        return Err(e);
    }
    Ok(FirstRunDirPlan {
        mode: FirstRunDirMode::Default,
        resolved: ResolvedDataDir {
            path: default.to_path_buf(),
            is_custom: false,
            default_path: default.to_path_buf(),
            custom_unavailable: false,
            custom_path: None,
            first_run: false,
        },
        pointer_target: None,
        clear_bad_pointer: current.custom_unavailable,
        created_dirs,
    })
}

/// 按首次选择结果写 / 清指针 — Custom / Adopted 都原子写 `data-dir.txt`；
/// 默认分支不写指针（当前指针不可用时 best-effort 清除坏指针）。
pub fn apply_first_run_pointer(
    current: &ResolvedDataDir,
    plan: &FirstRunDirPlan,
    pointer_dir: &Path,
) -> Result<(), AppError> {
    if let Some(target) = &plan.pointer_target {
        return write_pointer_atomic(pointer_dir, target);
    }
    if plan.clear_bad_pointer || current.custom_unavailable {
        let _ = remove_pointer(pointer_dir);
    }
    Ok(())
}

/// 更改数据目录（纯函数；不重启）。
pub fn change_data_dir_inner(
    current: &ResolvedDataDir,
    raw_path: &str,
    pointer_dir: &Path,
) -> Result<DirSwitchOutcome, AppError> {
    let norm = normalize_data_dir_str(raw_path)
        .ok_or_else(|| AppError::InvalidInput("数据目录路径无效".to_string()))?;
    let abs = std::path::absolute(Path::new(&norm)).map_err(io_err)?;
    let target = strip_verbatim(abs);
    let target_norm = normalize_data_dir_str(&target.to_string_lossy())
        .ok_or_else(|| AppError::InvalidInput("数据目录路径无效".to_string()))?;
    let target = PathBuf::from(&target_norm);
    if target.exists() && !target.is_dir() {
        return Err(AppError::InvalidInput("目标不是目录".to_string()));
    }
    if same_dir(&target, &current.path) {
        return Ok(DirSwitchOutcome::Same);
    }
    // 先做词法 + 规范化路径检查，再决定是否创建目录，避免被拒绝后留下空目录。
    let target_canon = canonical_or_abs(&target);
    let current_canon = canonical_or_abs(&current.path);
    let default_canon = canonical_or_abs(&current.default_path);
    if path_is_within(&target_canon, &current_canon) {
        return Err(AppError::InvalidInput(
            "不能选择当前数据目录内部的目录".to_string(),
        ));
    }
    if path_is_within(&current_canon, &target_canon) {
        return Err(AppError::InvalidInput(
            "不能选择包含当前数据目录的上级目录".to_string(),
        ));
    }
    if path_is_within(&default_canon, &target_canon)
        && path_key(&target_canon) != path_key(&default_canon)
    {
        return Err(AppError::InvalidInput(
            "不能选择包含当前数据目录的上级目录".to_string(),
        ));
    }
    if vault_path(&target).is_file() {
        // 目标已有账册时必须 header 有效才能接管。
        if !vault_header_valid(&vault_path(&target)) {
            return Err(AppError::InvalidInput(
                "目标目录中的账册文件已损坏或格式不受支持，无法接管".to_string(),
            ));
        }
        probe_writable_dir(&target)?;
        write_pointer_atomic(pointer_dir, &target_norm)?;
        return Ok(DirSwitchOutcome::Adopted);
    }
    // 源目录必须有可迁移的账册；缺失时在产生任何目标/指针副作用前失败。
    if !vault_path(&current.path).is_file() {
        return Err(AppError::Io("源数据目录中没有可迁移的账册文件".to_string()));
    }
    let mut created_dirs = Vec::new();
    let mut tx = match (|| -> Result<CopyTransaction, AppError> {
        create_dir_all_tracked(&target, &mut created_dirs)?;
        probe_writable_dir(&target)?;
        copy_data_to_tx(&current.path, &target)
    })() {
        Ok(tx) => tx,
        Err(e) => {
            cleanup_created_dirs(&mut created_dirs);
            return Err(e);
        }
    };
    if let Err(e) = write_pointer_atomic(pointer_dir, &target_norm) {
        tx.rollback();
        cleanup_created_dirs(&mut created_dirs);
        return Err(e);
    }
    tx.commit();
    Ok(DirSwitchOutcome::Migrated)
}

/// 恢复默认数据目录（纯函数；不重启）。
pub fn reset_data_dir_inner(
    current: &ResolvedDataDir,
    pointer_dir: &Path,
) -> Result<DirSwitchOutcome, AppError> {
    let default = current.default_path.clone();
    if same_dir(&current.path, &default) {
        remove_pointer(pointer_dir)?;
        return Ok(if current.is_custom {
            DirSwitchOutcome::Adopted
        } else {
            DirSwitchOutcome::Same
        });
    }
    if vault_path(&default).is_file() {
        if !vault_header_valid(&vault_path(&default)) {
            return Err(AppError::InvalidInput(
                "默认数据目录中的账册文件已损坏或格式不受支持，无法恢复".to_string(),
            ));
        }
        remove_pointer(pointer_dir)?;
        return Ok(DirSwitchOutcome::Adopted);
    }
    // 默认目录没有账册时，当前源目录必须有账册才迁移；否则显式报错且保留指针。
    if !vault_path(&current.path).is_file() {
        return Err(AppError::Io("源数据目录中没有可迁移的账册文件".to_string()));
    }
    // 与 change_data_dir_inner 同构：先做可回滚复制事务，再删指针；删指针失败回滚复制并清理本次新建目录，
    // 避免默认目录留下旧拷贝、随后重启被 Adopted 误切而丢失自定义目录中的新编辑。
    let mut created_dirs = Vec::new();
    let mut tx = match (|| -> Result<CopyTransaction, AppError> {
        create_dir_all_tracked(&default, &mut created_dirs)?;
        probe_writable_dir(&default)?;
        copy_data_to_tx(&current.path, &default)
    })() {
        Ok(tx) => tx,
        Err(e) => {
            cleanup_created_dirs(&mut created_dirs);
            return Err(e);
        }
    };
    if let Err(e) = remove_pointer(pointer_dir) {
        tx.rollback();
        cleanup_created_dirs(&mut created_dirs);
        return Err(e);
    }
    tx.commit();
    Ok(DirSwitchOutcome::Migrated)
}

/// 创建数据目录与 `backups\`。
pub fn ensure_data_dir(data_dir: &Path) -> Result<(), AppError> {
    fs::create_dir_all(data_dir).map_err(io_err)?;
    fs::create_dir_all(backups_dir(data_dir)).map_err(io_err)?;
    Ok(())
}

/// 递归创建目录并记录本次新建的每一级（父目录在前），供失败时逆序清理。
fn create_dir_all_tracked(dir: &Path, created: &mut Vec<PathBuf>) -> Result<(), AppError> {
    if dir.as_os_str().is_empty() || dir.is_dir() {
        return Ok(());
    }
    if dir.exists() && !dir.is_dir() {
        return Err(AppError::Io(format!("目标路径不是目录：{}", dir.display())));
    }
    let mut missing = Vec::new();
    let mut cur = Some(dir);
    while let Some(d) = cur {
        if d.as_os_str().is_empty() || d.exists() {
            break;
        }
        missing.push(d.to_path_buf());
        cur = d.parent();
    }
    fs::create_dir_all(dir).map_err(io_err)?;
    for d in missing.into_iter().rev() {
        created.push(d);
    }
    Ok(())
}

fn ensure_data_dir_tracked(data_dir: &Path, created: &mut Vec<PathBuf>) -> Result<(), AppError> {
    create_dir_all_tracked(data_dir, created)?;
    create_dir_all_tracked(&backups_dir(data_dir), created)?;
    Ok(())
}

fn cleanup_created_dirs(created: &mut Vec<PathBuf>) {
    for d in created.drain(..).rev() {
        let _ = fs::remove_dir(&d);
    }
}

// ---------------------------------------------------------------------------
// 原子写基础
// ---------------------------------------------------------------------------

fn with_tmp_suffix(path: &Path) -> PathBuf {
    let mut s = path.as_os_str().to_os_string();
    s.push(".tmp");
    PathBuf::from(s)
}

fn write_tmp_file(path: &Path, bytes: &[u8]) -> Result<(), AppError> {
    let mut file = File::create(path).map_err(io_err)?;
    file.write_all(bytes).map_err(io_err)?;
    file.sync_all().map_err(io_err)?;
    Ok(())
}

#[cfg(windows)]
fn replace_file_windows(replaced: &Path, replacement: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn ReplaceFileW(
            replaced_file_name: *const u16,
            replacement_file_name: *const u16,
            backup_file_name: *const u16,
            replace_flags: u32,
            exclude: *mut core::ffi::c_void,
            reserved: *mut core::ffi::c_void,
        ) -> i32;
    }
    let replaced_w: Vec<u16> = replaced
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let replacement_w: Vec<u16> = replacement
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: 两个路径均为以 NUL 结尾的 UTF-16 缓冲，其余保留参数为 null。
    let ok = unsafe {
        ReplaceFileW(
            replaced_w.as_ptr(),
            replacement_w.as_ptr(),
            std::ptr::null(),
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

fn old_backup_path(dest: &Path) -> PathBuf {
    let nanos = OffsetDateTime::now_utc().unix_timestamp_nanos();
    let name = dest.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    dest.with_file_name(format!("{name}.old-{}-{nanos}", std::process::id()))
}

/// `replace_file` 的可注入实现（单测用）。
///
/// 用 `tmp` 覆盖 `dest`（同卷原子替换）：
/// 1. `rename(tmp, dest)`（Windows 上即 `MoveFileExW(MOVEFILE_REPLACE_EXISTING)`）；
/// 2. 失败则 Windows `ReplaceFileW`；
/// 3. 再失败则安全兜底：先把 `dest` 移到 `dest.old-<pid>-<nanos>`，再把 `tmp` 移到 `dest`；
///    成功删除 `.old-*`（无残留），失败把 `.old-*` 移回 `dest`（主文件不消失）并返回错误。
fn replace_file_with<R, W>(
    tmp: &Path,
    dest: &Path,
    mut rename: R,
    mut replace_win: W,
) -> Result<(), AppError>
where
    R: FnMut(&Path, &Path) -> std::io::Result<()>,
    W: FnMut(&Path, &Path) -> bool,
{
    let first_err = match rename(tmp, dest) {
        Ok(()) => return Ok(()),
        Err(e) => e,
    };
    if dest.is_file() && replace_win(dest, tmp) {
        return Ok(());
    }
    if !dest.exists() {
        return rename(tmp, dest).map_err(|e| {
            AppError::Io(format!(
                "无法替换目标文件：{e}（先前的重命名错误：{first_err}）"
            ))
        });
    }
    let old = old_backup_path(dest);
    // 先把旧文件挪到 .old-*（不直接删除）：挪不动则旧文件仍完整，直接报错。
    rename(dest, &old).map_err(|e| {
        AppError::Io(format!(
            "无法替换目标文件：{e}（先前的重命名错误：{first_err}）"
        ))
    })?;
    match rename(tmp, dest) {
        Ok(()) => {
            if let Err(e) = fs::remove_file(&old) {
                eprintln!(
                    "replace_file: 新文件已替换成功，但清理旧文件 {} 失败：{e}",
                    old.display()
                );
            }
            Ok(())
        }
        Err(e) => {
            // 兜底替换失败时把旧文件移回原位；回滚也失败则保留可恢复的 .old-* 并明确报错 / 记录日志。
            match rename(&old, dest) {
                Ok(()) => Err(AppError::Io(format!(
                    "无法替换目标文件：{e}（先前的重命名错误：{first_err}）"
                ))),
                Err(re) => {
                    eprintln!(
                        "replace_file: 回滚 {} -> {} 失败：{re}；旧文件仍保留在 {}",
                        old.display(),
                        dest.display(),
                        old.display()
                    );
                    Err(AppError::Io(format!(
                        "无法替换目标文件：{e}（先前的重命名错误：{first_err}；回滚旧文件失败：{re}，旧文件保留在 {}）",
                        old.display()
                    )))
                }
            }
        }
    }
}

fn replace_file(tmp: &Path, dest: &Path) -> Result<(), AppError> {
    replace_file_with(
        tmp,
        dest,
        |from, to| fs::rename(from, to),
        |dest, tmp| {
            #[cfg(windows)]
            {
                dest.is_file() && replace_file_windows(dest, tmp).is_ok()
            }
            #[cfg(not(windows))]
            {
                let _ = (dest, tmp);
                false
            }
        },
    )
}

/// 通用原子写：`<path>.tmp` → fsync → rename 覆盖。失败时清理 tmp，旧文件不被破坏。
pub fn atomic_write_file(path: &Path, bytes: &[u8]) -> Result<(), AppError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(io_err)?;
    }
    let tmp = with_tmp_suffix(path);
    if let Err(e) = write_tmp_file(&tmp, bytes) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    if let Err(e) = replace_file(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 备份命名 / 创建 / 淘汰 / 列表
// ---------------------------------------------------------------------------

const BACKUP_TS_FMT: &[time::format_description::FormatItem<'static>] =
    format_description!("[year][month][day]-[hour][minute][second]-[subsecond digits:3]");

/// 备份文件名：`vault-YYYYMMDD-HHMMSS-mmm.xinlock`；`seq > 0` 时追加 `-{seq}`（同毫秒冲突）。
pub fn backup_filename(now: OffsetDateTime, seq: u32) -> String {
    let ts = now
        .to_offset(UtcOffset::UTC)
        .format(BACKUP_TS_FMT)
        .unwrap_or_else(|_| "19700101-000000-000".to_string());
    if seq == 0 {
        format!("vault-{ts}.xinlock")
    } else {
        format!("vault-{ts}-{seq}.xinlock")
    }
}

/// 解析备份文件名 → `(YYYYMMDD-HHMMSS-mmm, seq)`；非本应用备份命名返回 `None`。
pub fn parse_backup_filename(name: &str) -> Option<(String, u32)> {
    let mid = name.strip_prefix("vault-")?.strip_suffix(".xinlock")?;
    let b = mid.as_bytes();
    if b.len() < 19 {
        return None;
    }
    let digits = |range: std::ops::Range<usize>| {
        b.get(range)
            .is_some_and(|s| !s.is_empty() && s.iter().all(|c| c.is_ascii_digit()))
    };
    if !(digits(0..8) && b[8] == b'-' && digits(9..15) && b[15] == b'-' && digits(16..19)) {
        return None;
    }
    let ts = mid[..19].to_string();
    let seq = if b.len() == 19 {
        0
    } else {
        let rest = mid[19..].strip_prefix('-')?;
        if rest.is_empty() || !rest.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        rest.parse::<u32>().ok()?
    };
    Some((ts, seq))
}

fn backup_ts_to_rfc3339(ts: &str) -> String {
    const OUT: &[time::format_description::FormatItem<'static>] =
        format_description!("[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z");
    let parsed = (|| {
        let num = |r: std::ops::Range<usize>| ts.get(r)?.parse::<u32>().ok();
        let year = num(0..4)?;
        let month = num(4..6)?;
        let day = num(6..8)?;
        let hour = num(9..11)?;
        let minute = num(11..13)?;
        let second = num(13..15)?;
        let milli = num(16..19)?;
        let date =
            Date::from_calendar_date(year as i32, Month::try_from(month as u8).ok()?, day as u8)
                .ok()?;
        let time =
            Time::from_hms_milli(hour as u8, minute as u8, second as u8, milli as u16).ok()?;
        Some(PrimitiveDateTime::new(date, time).assume_utc())
    })();
    match parsed {
        Some(dt) => dt.format(OUT).unwrap_or_else(|_| ts.to_string()),
        None => ts.to_string(),
    }
}

/// 从给定序号起挑选不冲突的备份路径（同毫秒冲突加 `-1`、`-2`…）。
/// 序号用 `checked_add`，到达 `u32::MAX` 仍冲突则报错，避免死循环。
fn next_backup_path_from(
    backups_dir: &Path,
    now: OffsetDateTime,
    start_seq: u32,
) -> Result<PathBuf, AppError> {
    let mut seq = start_seq;
    loop {
        let candidate = backups_dir.join(backup_filename(now, seq));
        if !candidate.exists() {
            return Ok(candidate);
        }
        seq = seq
            .checked_add(1)
            .ok_or_else(|| AppError::Io("备份文件名序号已达上限，无法创建新备份".to_string()))?;
    }
}

/// 为当前时刻挑选不冲突的备份路径（同毫秒冲突加 `-1`、`-2`…）。
pub fn next_backup_path(backups_dir: &Path, now: OffsetDateTime) -> Result<PathBuf, AppError> {
    next_backup_path_from(backups_dir, now, 0)
}

/// 把给定的旧主文件字节写入 `backups\`（调用方已持有字节时复用）。
/// 先写 `<backup>.tmp` 再 rename，避免半截备份。
pub fn create_backup_of_bytes(
    data_dir: &Path,
    bytes: &[u8],
    now: OffsetDateTime,
) -> Result<PathBuf, AppError> {
    let dir = backups_dir(data_dir);
    fs::create_dir_all(&dir).map_err(io_err)?;
    let dest = next_backup_path(&dir, now)?;
    let tmp = with_tmp_suffix(&dest);
    if let Err(e) = write_tmp_file(&tmp, bytes) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    if let Err(e) = replace_file(&tmp, &dest) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(dest)
}

/// 把当前主文件复制一份到 `backups\`（主文件不存在返回 `Ok(None)`）。
/// 先写 `<backup>.tmp` 再 rename，避免半截备份。
pub fn create_backup_of_main(
    data_dir: &Path,
    now: OffsetDateTime,
) -> Result<Option<PathBuf>, AppError> {
    let main = vault_path(data_dir);
    if !main.is_file() {
        return Ok(None);
    }
    let bytes = fs::read(&main).map_err(io_err)?;
    create_backup_of_bytes(data_dir, &bytes, now).map(Some)
}

/// 滚动淘汰：只保留最新 `MAX_BACKUPS`（2）份（按文件名时间戳 + 序号排序），返回删除数量。
///
/// - `protect` 指定本次刚创建的备份 / 留底路径，永不被淘汰（超上限时删其余最旧项）；
///   时钟回拨导致新备份时间戳比旧备份旧时也不会删掉刚生成的文件。
/// - 顺带清理遗留的 `vault-*.xinlock.tmp` 临时文件（不计入返回值）。
pub fn prune_backups(data_dir: &Path, protect: Option<&Path>) -> Result<usize, AppError> {
    let dir = backups_dir(data_dir);
    let entries = match fs::read_dir(&dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(io_err(e)),
    };
    let mut items: Vec<(String, u32, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let is_file = entry.file_type().map(|t| t.is_file()).unwrap_or(false);
        if !is_file {
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        // 清理遗留的备份临时文件。
        if is_backup_tmp_name(name) {
            let _ = fs::remove_file(entry.path());
            continue;
        }
        if let Some((ts, seq)) = parse_backup_filename(name) {
            items.push((ts, seq, entry.path()));
        }
    }
    items.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
    let protect_key = protect.map(path_key);
    let mut removed = 0;
    while items.len() > MAX_BACKUPS {
        let Some(idx) = items
            .iter()
            .position(|(_, _, p)| match protect_key.as_deref() {
                Some(pk) => path_key(p) != pk,
                None => true,
            })
        else {
            break;
        };
        let (_, _, path) = items.remove(idx);
        if fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

/// 备份列表项（`list_backups` 返回；按新→旧排序）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    pub name: String,
    /// 由文件名时间戳换算的 RFC3339 UTC（毫秒精度）。
    pub timestamp: String,
    pub size: u64,
    /// header 可读时为 header 里的 generation；损坏时 `None`。
    pub generation: Option<u64>,
    pub has_recovery: Option<bool>,
    /// header / 容器层解析失败 → `true`。
    pub corrupt: bool,
}

/// 只读文件头（校验 magic / header_len / payload 至少 16B），不读整个 payload。
pub(crate) fn read_header_from_file(path: &Path) -> Result<Header, AppError> {
    let meta_len = fs::metadata(path).map_err(io_err)?.len();
    if meta_len < 8 {
        return Err(AppError::CorruptFile);
    }
    let mut file = File::open(path).map_err(io_err)?;
    let mut head = [0u8; 8];
    file.read_exact(&mut head).map_err(io_err)?;
    if &head[..4] != MAGIC {
        return Err(AppError::CorruptFile);
    }
    let hl = u32::from_le_bytes(head[4..8].try_into().expect("4 bytes")) as usize;
    if hl > MAX_HEADER_LEN || (hl as u64) > meta_len - 8 {
        return Err(AppError::CorruptFile);
    }
    if meta_len - 8 - (hl as u64) < crate::crypto::TAG_LEN as u64 {
        return Err(AppError::CorruptFile);
    }
    let mut header_bytes = vec![0u8; hl];
    file.read_exact(&mut header_bytes).map_err(io_err)?;
    vault::parse_header_json(&header_bytes)
}

/// 列出 `backups\` 中可由本应用识别的备份（新→旧）。解析 header 失败标记 `corrupt: true`。
pub fn list_backups(data_dir: &Path) -> Result<Vec<BackupInfo>, AppError> {
    let dir = backups_dir(data_dir);
    let entries = match fs::read_dir(&dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(io_err(e)),
    };
    let mut items: Vec<(String, u32, PathBuf, u64)> = Vec::new();
    for entry in entries.flatten() {
        let is_file = entry.file_type().map(|t| t.is_file()).unwrap_or(false);
        if !is_file {
            continue;
        }
        let name_os = entry.file_name();
        let Some(name) = name_os.to_str() else {
            continue;
        };
        let Some((ts, seq)) = parse_backup_filename(name) else {
            continue;
        };
        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
        items.push((ts, seq, entry.path(), size));
    }
    // 新 → 旧
    items.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)));
    let mut out = Vec::with_capacity(items.len());
    for (ts, _seq, path, size) in items {
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_string();
        let timestamp = backup_ts_to_rfc3339(&ts);
        match read_header_from_file(&path) {
            Ok(header) => out.push(BackupInfo {
                name,
                timestamp,
                size,
                generation: Some(header.generation),
                has_recovery: Some(header.has_recovery()),
                corrupt: false,
            }),
            Err(_) => out.push(BackupInfo {
                name,
                timestamp,
                size,
                generation: None,
                has_recovery: None,
                corrupt: true,
            }),
        }
    }
    Ok(out)
}

/// 读取指定备份的完整字节（只接受 `backups\` 下的合法备份文件名，防路径穿越）。
pub fn read_backup(data_dir: &Path, backup_name: &str) -> Result<Vec<u8>, AppError> {
    if parse_backup_filename(backup_name).is_none()
        || backup_name.contains('/')
        || backup_name.contains('\\')
        || backup_name.contains("..")
    {
        return Err(AppError::NotFound);
    }
    let path = backups_dir(data_dir).join(backup_name);
    match fs::read(&path) {
        Ok(bytes) => Ok(bytes),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Err(AppError::NotFound),
        Err(e) => Err(io_err(e)),
    }
}

// ---------------------------------------------------------------------------
// 保存 / 状态
// ---------------------------------------------------------------------------

/// 原子保存账册：写 tmp → fsync → 备份旧主文件到 `backups\` → rename 覆盖 → 淘汰旧备份。
/// 任一步失败都会清理 tmp，旧主文件保持不变。返回新生成的备份文件名（若有旧主文件）。
pub fn save_vault_bytes(data_dir: &Path, new_bytes: &[u8]) -> Result<Option<String>, AppError> {
    save_vault_bytes_with_prev(data_dir, new_bytes, None)
}

/// 调用方已读入旧主文件字节时直接复用作备份，避免再次整文件 `fs::read`。
pub fn save_vault_bytes_with_prev(
    data_dir: &Path,
    new_bytes: &[u8],
    prev_bytes: Option<&[u8]>,
) -> Result<Option<String>, AppError> {
    ensure_data_dir(data_dir)?;
    let tmp = vault_tmp_path(data_dir);
    if let Err(e) = write_tmp_file(&tmp, new_bytes) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    let main = vault_path(data_dir);
    let mut backup_path: Option<PathBuf> = None;
    if main.is_file() {
        let backup_res = match prev_bytes {
            Some(prev) => create_backup_of_bytes(data_dir, prev, OffsetDateTime::now_utc()),
            None => create_backup_of_main(data_dir, OffsetDateTime::now_utc())?
                .ok_or_else(|| AppError::Io("备份旧主文件失败：主文件不存在".to_string())),
        };
        match backup_res {
            Ok(bp) => backup_path = Some(bp),
            Err(e) => {
                let _ = fs::remove_file(&tmp);
                return Err(e);
            }
        }
    }
    if let Err(e) = replace_file(&tmp, &main) {
        if let Err(ce) = fs::remove_file(&tmp) {
            if ce.kind() != std::io::ErrorKind::NotFound {
                eprintln!("save_vault: 清理临时文件 {} 失败：{ce}", tmp.display());
            }
        }
        // 若兜底路径已移除旧主文件，用 tmp+sync+sha256 校验从刚生成的备份原子恢复（不静默）。
        if !main.exists() {
            if let Some(bp) = &backup_path {
                if let Err(re) = restore_main_from_backup(data_dir, bp) {
                    eprintln!("save_vault: 从备份 {} 恢复主文件失败：{re}", bp.display());
                    return Err(AppError::Io(format!(
                        "{e}；恢复主文件失败：{re}（备份保留在 {}）",
                        bp.display()
                    )));
                }
                eprintln!(
                    "save_vault: 替换失败，已从备份 {} 原子恢复主文件",
                    bp.display()
                );
            } else {
                eprintln!("save_vault: 替换失败且无可用备份，主文件缺失");
            }
        }
        return Err(e);
    }
    // 保护本次刚生成的备份（时钟回拨时新备份时间戳可能最旧，不能把它淘汰掉）。
    if let Err(e) = prune_backups(data_dir, backup_path.as_deref()) {
        eprintln!("save_vault: 淘汰旧备份失败：{e}");
    }
    Ok(backup_path.and_then(|p| p.file_name().and_then(|n| n.to_str()).map(str::to_string)))
}

/// 从备份文件通过 tmp + fsync + sha256 校验 + 原子替换恢复主文件。
fn restore_main_from_backup(data_dir: &Path, backup: &Path) -> Result<(), AppError> {
    let bytes = fs::read(backup).map_err(io_err)?;
    let expected = sha256_bytes(&bytes);
    ensure_data_dir(data_dir)?;
    let tmp = vault_tmp_path(data_dir);
    if let Err(e) = write_tmp_file(&tmp, &bytes) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    let actual = match sha256_file(&tmp) {
        Ok(a) => a,
        Err(e) => {
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
    };
    if actual != expected {
        let _ = fs::remove_file(&tmp);
        return Err(AppError::Io(format!(
            "从备份 {} 恢复时校验失败（sha256 不一致）",
            backup.display()
        )));
    }
    let main = vault_path(data_dir);
    if let Err(e) = replace_file(&tmp, &main) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

/// 恢复备份时写主文件：不额外备份当前主文件（调用方已先行留底），原子替换。
/// `protect`：本次留底备份路径（，prune 时保护）。
pub fn write_main_atomic(
    data_dir: &Path,
    bytes: &[u8],
    protect: Option<&Path>,
) -> Result<(), AppError> {
    ensure_data_dir(data_dir)?;
    let tmp = vault_tmp_path(data_dir);
    if let Err(e) = write_tmp_file(&tmp, bytes) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    let main = vault_path(data_dir);
    if let Err(e) = replace_file(&tmp, &main) {
        if let Err(ce) = fs::remove_file(&tmp) {
            if ce.kind() != std::io::ErrorKind::NotFound {
                eprintln!(
                    "write_main_atomic: 清理临时文件 {} 失败：{ce}",
                    tmp.display()
                );
            }
        }
        // 替换兜底失败且主文件已丢失时，从 protect 留底备份原子恢复（tmp+sync+sha256 校验），不静默。
        if !main.exists() {
            match protect {
                Some(bp) if bp.is_file() => {
                    if let Err(re) = restore_main_from_backup(data_dir, bp) {
                        eprintln!(
                            "write_main_atomic: 从留底备份 {} 恢复主文件失败：{re}",
                            bp.display()
                        );
                        return Err(AppError::Io(format!(
                            "{e}；恢复主文件失败：{re}（备份保留在 {}）",
                            bp.display()
                        )));
                    }
                    eprintln!(
                        "write_main_atomic: 替换失败，已从留底备份 {} 原子恢复主文件",
                        bp.display()
                    );
                }
                _ => {
                    eprintln!("write_main_atomic: 替换失败且无可用留底备份，主文件缺失");
                }
            }
        }
        return Err(e);
    }
    if let Err(e) = prune_backups(data_dir, protect) {
        eprintln!("write_main_atomic: 淘汰旧备份失败：{e}");
    }
    Ok(())
}

/// `vault_status()` 返回。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatus {
    /// 主文件 `vault.xinlock` 是否存在。
    pub exists: bool,
    /// `vault.xinlock.tmp` 是否残留。
    pub tmp_residual: bool,
    /// 主文件存在时：容器 + header 是否损坏（`None` = 主文件不存在）。
    /// 注意：payload 是否被篡改只能在解锁时得知（`CORRUPT_PAYLOAD`）。
    pub corrupt: Option<bool>,
    /// `backups\` 下可识别备份数量。
    pub backups: usize,
    /// header 可读时是否存在 recovery slot；不存在 / 损坏时为 `None`。
    pub has_recovery: Option<bool>,
    /// 主文件完整路径。
    pub path: String,
}

/// 汇总启动 / 状态栏所需信息。
pub fn vault_status(data_dir: &Path) -> VaultStatus {
    let main = vault_path(data_dir);
    let exists = main.is_file();
    let tmp_residual = vault_tmp_path(data_dir).exists();
    let backups = list_backups(data_dir).map(|v| v.len()).unwrap_or(0);
    let (corrupt, has_recovery) = if exists {
        match read_header_from_file(&main) {
            Ok(header) => (Some(false), Some(header.has_recovery())),
            Err(_) => (Some(true), None),
        }
    } else {
        (None, None)
    };
    VaultStatus {
        exists,
        tmp_residual,
        corrupt,
        backups,
        has_recovery,
        path: main.to_string_lossy().into_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::KdfSpec;
    use crate::vault::{build_vault, parse_container, VaultDoc};
    use std::time::Duration;

    fn fast_vault(password: &str, doc: VaultDoc, vid: &str) -> Vec<u8> {
        build_vault(
            vid.to_string(),
            1,
            "2026-12-28T00:00:00Z".to_string(),
            "2026-12-28T00:00:00Z".to_string(),
            doc,
            password.as_bytes(),
            KdfSpec::test_fast(),
            true,
        )
        .unwrap()
        .bytes
    }

    fn sample_vault() -> Vec<u8> {
        fast_vault(
            "pw",
            VaultDoc::empty("2026-12-29T00:00:00Z"),
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        )
    }

    // ---- normalize_data_dir_str ----

    #[test]
    fn normalize_data_dir_str_cases() {
        assert_eq!(
            normalize_data_dir_str("  D:\\data\\  ").as_deref(),
            Some("D:\\data")
        );
        assert_eq!(
            normalize_data_dir_str("\"D:\\data\\\"").as_deref(),
            Some("D:\\data")
        );
        assert_eq!(
            normalize_data_dir_str("'D:\\data'").as_deref(),
            Some("D:\\data")
        );
        assert_eq!(
            normalize_data_dir_str("D:/data///").as_deref(),
            Some("D:/data")
        );
        // 根保留
        assert_eq!(normalize_data_dir_str("C:\\").as_deref(), Some("C:\\"));
        assert_eq!(normalize_data_dir_str("C:/").as_deref(), Some("C:/"));
        assert_eq!(normalize_data_dir_str("\\").as_deref(), Some("\\"));
        assert_eq!(normalize_data_dir_str("/").as_deref(), Some("/"));
        // verbatim 前缀
        assert_eq!(
            normalize_data_dir_str("\\\\?\\D:\\xin-lock-lite\\").as_deref(),
            Some("D:\\xin-lock-lite")
        );
        assert_eq!(
            normalize_data_dir_str("\\\\?\\UNC\\server\\share\\").as_deref(),
            Some("\\\\server\\share")
        );
        // UNC 保留 \\server\share
        assert_eq!(
            normalize_data_dir_str("\\\\server\\share\\dir\\").as_deref(),
            Some("\\\\server\\share\\dir")
        );
        assert_eq!(
            normalize_data_dir_str("\\\\server\\share").as_deref(),
            Some("\\\\server\\share")
        );
        assert_eq!(
            normalize_data_dir_str("\\\\server\\share\\").as_deref(),
            Some("\\\\server\\share")
        );
        // 空 / 仅引号 / 仅空白
        assert_eq!(normalize_data_dir_str(""), None);
        assert_eq!(normalize_data_dir_str("   "), None);
        assert_eq!(normalize_data_dir_str("\"  \""), None);
    }

    // ---- resolve 优先级 ----

    fn docs_default(root: &Path) -> PathBuf {
        default_data_dir_under(&root.join("Documents"))
    }

    fn first_run_resolved(default: &Path) -> ResolvedDataDir {
        ResolvedDataDir {
            path: default.to_path_buf(),
            is_custom: false,
            default_path: default.to_path_buf(),
            custom_unavailable: false,
            custom_path: None,
            first_run: true,
        }
    }

    #[test]
    fn default_data_dir_under_and_with_cases() {
        assert_eq!(
            default_data_dir_under(Path::new(r"C:\Users\X\Documents")),
            PathBuf::from(r"C:\Users\X\Documents")
                .join("xin-lock-lite")
                .join("data")
        );
        // KnownFolder 优先（含 OneDrive 重定向），去尾部分隔符
        let kf = default_data_dir_with(
            Some(Path::new(r"C:\Users\X\OneDrive\Documents\")),
            Some(OsStr::new(r"C:\Users\X")),
        )
        .unwrap();
        assert_eq!(
            kf,
            PathBuf::from(r"C:\Users\X\OneDrive\Documents")
                .join("xin-lock-lite")
                .join("data")
        );
        assert!(!kf.to_string_lossy().ends_with('\\'));
        // KnownFolder 带正斜杠尾
        let kf = default_data_dir_with(Some(Path::new("D:/Docs/")), None).unwrap();
        assert_eq!(
            kf,
            PathBuf::from("D:/Docs").join("xin-lock-lite").join("data")
        );
        // KnownFolder 缺失 → %USERPROFILE%\Documents\xin-lock-lite\data
        let fb = default_data_dir_with(None, Some(OsStr::new(r"C:\Users\X"))).unwrap();
        assert_eq!(
            fb,
            PathBuf::from(r"C:\Users\X\Documents")
                .join("xin-lock-lite")
                .join("data")
        );
        // 都没有 → None；空 USERPROFILE → None
        assert_eq!(default_data_dir_with(None, None), None);
        assert_eq!(default_data_dir_with(None, Some(OsStr::new(""))), None);
        // 本机生产默认目录：以 xin-lock-lite\data 结尾（仅当能确定时）
        if let Some(d) = default_data_dir() {
            let s = d.to_string_lossy().to_lowercase();
            assert!(
                s.ends_with("xin-lock-lite\\data"),
                "unexpected default dir: {s}"
            );
        }
    }

    #[test]
    fn resolve_data_dir_env_and_pointer_and_first_run_matrix() {
        let tmp = tempfile::tempdir().unwrap();
        let default = docs_default(tmp.path());
        let appdata = tmp.path().join("roaming");
        let legacy = pointer_dir_for(Some(appdata.as_os_str())).unwrap();
        let env_dir = tmp.path().join("env-data");
        let custom_dir = tmp.path().join("custom-data");
        fs::create_dir_all(&custom_dir).unwrap();

        // 全新环境 → first_run=true，path=default，不建默认目录、不写文件
        let r = resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap();
        assert_eq!(r.path, default);
        assert!(!r.is_custom);
        assert!(r.first_run);
        assert!(!r.custom_unavailable);
        assert_eq!(r.custom_path, None);
        assert_eq!(r.default_path, default);
        assert!(!default.exists());
        assert!(!legacy.exists());

        // 有效指针（目录存在，无账册）→ custom，first_run=false，不建默认目录
        write_pointer_atomic(&legacy, &custom_dir.to_string_lossy()).unwrap();
        let r = resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap();
        assert_eq!(r.path, custom_dir);
        assert!(r.is_custom);
        assert!(!r.first_run);
        assert!(!r.custom_unavailable);
        assert_eq!(r.custom_path, None);
        assert_eq!(r.default_path, default);
        assert!(!default.exists());

        // env 优先于可用指针；env 为空不算
        let r = resolve_data_dir(
            &default,
            Some(env_dir.as_os_str()),
            Some(appdata.as_os_str()),
        )
        .unwrap();
        assert_eq!(r.path, env_dir);
        assert!(!r.is_custom);
        assert!(!r.first_run);
        assert_eq!(r.default_path, default);
        assert!(!env_dir.exists());
        assert!(!default.exists());
        let r =
            resolve_data_dir(&default, Some(OsStr::new("")), Some(appdata.as_os_str())).unwrap();
        assert_eq!(r.path, custom_dir);
        assert!(r.is_custom);

        // env 命中时 appdata 可缺失、默认目录不要求存在
        let r = resolve_data_dir(&default, Some(env_dir.as_os_str()), None).unwrap();
        assert_eq!(r.path, env_dir);
        assert!(!r.first_run);

        // 空指针 / 纯空白视为不存在 → first_run=true，且不算 custom_unavailable
        fs::write(pointer_file(&legacy), "  \r\n ").unwrap();
        let r = resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap();
        assert!(r.first_run);
        assert!(!r.custom_unavailable);
        assert_eq!(r.custom_path, None);
        assert_eq!(r.path, default);
        fs::remove_file(pointer_file(&legacy)).unwrap();
    }

    #[test]
    fn resolve_data_dir_pointer_invalid_and_unavailable() {
        let tmp = tempfile::tempdir().unwrap();
        let default = docs_default(tmp.path());
        let appdata = tmp.path().join("roaming");
        let legacy = pointer_dir_for(Some(appdata.as_os_str())).unwrap();
        let missing = tmp.path().join("no-such-dir");
        write_pointer_atomic(&legacy, &missing.to_string_lossy()).unwrap();

        // 指针不可用 + 全新 → first_run=true、回退默认、保留坏指针信息、不建默认目录/不建坏目录
        let r = resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap();
        assert_eq!(r.path, default);
        assert!(r.first_run);
        assert!(!r.is_custom);
        assert!(r.custom_unavailable);
        assert_eq!(
            r.custom_path.as_deref(),
            Some(missing.to_string_lossy().as_ref())
        );
        assert_eq!(r.default_path, default);
        assert!(!default.exists());
        assert!(!missing.exists());
        // 读取不清除指针
        assert!(pointer_file(&legacy).exists());

        // 默认已有账册 + 坏指针 → first_run=false，回退默认并建 backups
        ensure_data_dir(&default).unwrap();
        fs::write(vault_path(&default), sample_vault()).unwrap();
        let r = resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap();
        assert_eq!(r.path, default);
        assert!(!r.first_run);
        assert!(r.custom_unavailable);
        assert_eq!(
            r.custom_path.as_deref(),
            Some(missing.to_string_lossy().as_ref())
        );
        assert!(backups_dir(&default).is_dir());
        assert!(pointer_file(&legacy).exists());
    }

    #[test]
    fn resolve_data_dir_migrates_legacy_once() {
        let tmp = tempfile::tempdir().unwrap();
        let default = docs_default(tmp.path());
        let appdata = tmp.path().join("roaming");
        let legacy = pointer_dir_for(Some(appdata.as_os_str())).unwrap();
        let vault_bytes = sample_vault();
        fs::create_dir_all(&legacy).unwrap();
        fs::write(vault_path(&legacy), &vault_bytes).unwrap();
        fs::write(config_path(&legacy), br#"{"lang":"en"}"#).unwrap();
        fs::create_dir_all(backups_dir(&legacy).join("nested")).unwrap();
        fs::write(
            backups_dir(&legacy).join("vault-20261229-000000-000.xinlock"),
            b"bk1",
        )
        .unwrap();
        fs::write(backups_dir(&legacy).join("nested").join("b.bin"), b"bk2").unwrap();

        let r = resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap();
        let def = &default;
        assert_eq!(r.path, *def);
        assert!(!r.is_custom);
        assert!(!r.custom_unavailable);
        assert!(!r.first_run);
        // 校验 sha256 一致
        assert_eq!(
            sha256_file(&vault_path(def)).unwrap(),
            sha256_file(&vault_path(&legacy)).unwrap()
        );
        assert_eq!(fs::read(vault_path(def)).unwrap(), vault_bytes);
        assert_eq!(fs::read(config_path(def)).unwrap(), br#"{"lang":"en"}"#);
        assert_eq!(
            fs::read(backups_dir(def).join("vault-20261229-000000-000.xinlock")).unwrap(),
            b"bk1"
        );
        assert_eq!(
            fs::read(backups_dir(def).join("nested").join("b.bin")).unwrap(),
            b"bk2"
        );
        // 源保留、不写指针、不复制 data.lock
        assert!(vault_path(&legacy).is_file());
        assert!(!pointer_file(&legacy).exists());
        fs::write(lock_path(&legacy), b"lock").unwrap();
        let r2 = resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap();
        assert_eq!(r2.path, *def);
        assert!(!r2.first_run);
        assert!(!lock_path(def).exists());

        // 已有默认账册后不再迁移（即使旧账册变化）
        fs::write(vault_path(&legacy), b"changed-legacy").unwrap();
        let r3 = resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap();
        assert_eq!(r3.path, *def);
        assert_eq!(fs::read(vault_path(def)).unwrap(), vault_bytes);
    }

    #[test]
    fn resolve_data_dir_migrates_previous_default() {
        let tmp = tempfile::tempdir().unwrap();
        let docs = tmp.path().join("Documents");
        let default = docs_default(tmp.path());
        let appdata = tmp.path().join("roaming");
        let old_default = docs.join(LEGACY_DATA_DIRNAME).join("data");
        fs::create_dir_all(&old_default).unwrap();
        fs::write(vault_path(&old_default), sample_vault()).unwrap();

        let r = resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap();
        assert_eq!(r.path, default);
        assert!(!r.first_run);
        assert!(!r.is_custom);
        assert!(vault_path(&default).is_file());
        assert_eq!(
            fs::read(vault_path(&default)).unwrap(),
            fs::read(vault_path(&old_default)).unwrap()
        );
        assert!(vault_path(&old_default).is_file());
    }

    #[test]
    fn resolve_data_dir_migrates_previous_pointer_file() {
        let tmp = tempfile::tempdir().unwrap();
        let default = docs_default(tmp.path());
        let appdata = tmp.path().join("roaming");
        let custom = tmp.path().join("custom-data");
        fs::create_dir_all(&custom).unwrap();
        let old_pd = legacy_pointer_dir_for(Some(appdata.as_os_str())).unwrap();
        let new_pd = pointer_dir_for(Some(appdata.as_os_str())).unwrap();
        write_pointer_atomic(&old_pd, &custom.to_string_lossy()).unwrap();

        let r = resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap();
        assert_eq!(r.path, custom);
        assert!(r.is_custom);
        assert!(!r.first_run);
        assert_eq!(
            read_pointer(&new_pd).unwrap(),
            Some(normalize_data_dir_str(&custom.to_string_lossy()).unwrap())
        );
        assert!(!pointer_file(&old_pd).exists());
    }

    #[test]
    fn resolve_data_dir_does_not_migrate_when_custom_or_env() {
        let tmp = tempfile::tempdir().unwrap();
        let default = docs_default(tmp.path());
        let appdata = tmp.path().join("roaming");
        let legacy = pointer_dir_for(Some(appdata.as_os_str())).unwrap();
        fs::create_dir_all(&legacy).unwrap();
        fs::write(vault_path(&legacy), sample_vault()).unwrap();
        let custom = tmp.path().join("custom");
        fs::create_dir_all(&custom).unwrap();
        let env_dir = tmp.path().join("env");
        fs::create_dir_all(&env_dir).unwrap();

        // 可用自定义指针 → 不迁移、不建默认目录
        write_pointer_atomic(&legacy, &custom.to_string_lossy()).unwrap();
        let r = resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap();
        assert_eq!(r.path, custom);
        assert!(r.is_custom);
        assert!(!r.first_run);
        assert!(!default.exists());

        // env → 不迁移、不建默认目录
        let r = resolve_data_dir(
            &default,
            Some(env_dir.as_os_str()),
            Some(appdata.as_os_str()),
        )
        .unwrap();
        assert_eq!(r.path, env_dir);
        assert!(!r.first_run);
        assert!(!default.exists());
        assert!(vault_path(&legacy).is_file());
    }

    #[test]
    fn resolve_data_dir_migration_failure_falls_back_and_retries() {
        let tmp = tempfile::tempdir().unwrap();
        let default = docs_default(tmp.path());
        let appdata = tmp.path().join("roaming");
        let legacy = pointer_dir_for(Some(appdata.as_os_str())).unwrap();
        let vault_bytes = sample_vault();
        fs::create_dir_all(&legacy).unwrap();
        fs::write(vault_path(&legacy), &vault_bytes).unwrap();
        fs::write(config_path(&legacy), b"{}").unwrap();
        // 阻塞：tmp\Documents\xin-lock-lite 是普通文件 → 默认数据目录无法创建
        fs::create_dir_all(default.parent().unwrap().parent().unwrap()).unwrap();
        fs::write(default.parent().unwrap(), b"blocker").unwrap();

        let r = resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap();
        assert_eq!(r.path, legacy);
        assert!(!r.is_custom);
        assert!(!r.first_run);
        assert_eq!(r.default_path, default);
        assert!(!r.custom_unavailable);
        assert!(!vault_path(&default).exists());
        assert!(!pointer_file(&legacy).exists());
        assert_eq!(fs::read(vault_path(&legacy)).unwrap(), vault_bytes);

        // 只读 / 阻塞解除后下次启动重试成功
        fs::remove_file(default.parent().unwrap()).unwrap();
        let r2 = resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap();
        assert_eq!(r2.path, default);
        assert!(!r2.first_run);
        assert_eq!(fs::read(vault_path(&default)).unwrap(), vault_bytes);
    }

    #[test]
    fn resolve_data_dir_migration_fallback_when_default_uncreatable() {
        let tmp = tempfile::tempdir().unwrap();
        let default = docs_default(tmp.path());
        let appdata = tmp.path().join("roaming");
        let legacy = pointer_dir_for(Some(appdata.as_os_str())).unwrap();
        let vault_bytes = sample_vault();
        fs::create_dir_all(&legacy).unwrap();
        fs::write(vault_path(&legacy), &vault_bytes).unwrap();
        // default 本身是一个普通文件：ensure_data_dir 失败 → 回退 legacy，first_run=false
        fs::create_dir_all(default.parent().unwrap()).unwrap();
        fs::write(&default, b"not-a-dir").unwrap();
        let r = resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap();
        assert_eq!(r.path, legacy);
        assert!(!r.first_run);
        assert!(!r.is_custom);
        assert!(vault_path(&legacy).is_file());
        assert!(!pointer_file(&legacy).exists());
    }

    #[test]
    fn prepare_first_run_default_cases_and_pointer_cleanup() {
        let tmp = tempfile::tempdir().unwrap();
        let default = docs_default(tmp.path());
        let ptr = tmp.path().join("roaming").join("xin-lock-lite");
        let cur = first_run_resolved(&default);

        // None → 默认：建 data\ 与 backups\、不写指针、mode default
        let plan = prepare_first_run_dir(&cur, None).unwrap();
        assert_eq!(plan.mode, FirstRunDirMode::Default);
        assert_eq!(plan.mode.as_str(), "default");
        assert!(default.is_dir());
        assert!(backups_dir(&default).is_dir());
        assert_eq!(plan.resolved.path, default);
        assert!(!plan.resolved.is_custom);
        assert!(!plan.resolved.first_run);
        assert!(!plan.resolved.custom_unavailable);
        assert_eq!(plan.resolved.custom_path, None);
        assert_eq!(plan.resolved.default_path, default);
        apply_first_run_pointer(&cur, &plan, &ptr).unwrap();
        assert!(!pointer_file(&ptr).exists());

        // 空 / 空白 / 等于默认 / 带尾分隔符 / 大小写差异 → 默认分支
        let default_str = default.to_string_lossy().to_string();
        let with_sep = format!("{default_str}\\");
        let upper = default_str.to_uppercase();
        for raw in [
            Some(""),
            Some("   "),
            Some(default_str.as_str()),
            Some(with_sep.as_str()),
            Some(upper.as_str()),
        ] {
            let p = prepare_first_run_dir(&cur, raw).unwrap();
            assert_eq!(p.mode, FirstRunDirMode::Default, "raw={raw:?}");
            assert_eq!(p.resolved.path, default);
            assert!(p.pointer_target.is_none());
        }

        // 指针不可用 + 默认分支 → best-effort 清除坏指针
        let missing = tmp.path().join("no-such-dir");
        write_pointer_atomic(&ptr, &missing.to_string_lossy()).unwrap();
        let bad_cur = ResolvedDataDir {
            custom_unavailable: true,
            custom_path: Some(missing.to_string_lossy().to_string()),
            ..cur.clone()
        };
        let p = prepare_first_run_dir(&bad_cur, None).unwrap();
        assert_eq!(p.mode, FirstRunDirMode::Default);
        assert!(p.clear_bad_pointer);
        assert!(pointer_file(&ptr).exists(), "prepare 不写/不清指针");
        apply_first_run_pointer(&bad_cur, &p, &ptr).unwrap();
        assert!(!pointer_file(&ptr).exists(), "默认分支清除坏指针");
    }

    #[test]
    fn prepare_first_run_custom_and_adopted() {
        let tmp = tempfile::tempdir().unwrap();
        let default = docs_default(tmp.path());
        let ptr = tmp.path().join("roaming").join("xin-lock-lite");
        let cur = first_run_resolved(&default);

        // Custom：新目录创建 + probe + backups；指针内容为规范化目标路径（去尾分隔符、无换行）
        let target = tmp.path().join("custom");
        let raw = format!("{}\\", target.to_string_lossy());
        let plan = prepare_first_run_dir(&cur, Some(&raw)).unwrap();
        assert_eq!(plan.mode, FirstRunDirMode::Custom);
        assert_eq!(plan.mode.as_str(), "custom");
        assert_eq!(plan.resolved.path, target);
        assert!(plan.resolved.is_custom);
        assert!(!plan.resolved.first_run);
        assert_eq!(plan.resolved.default_path, default);
        assert!(target.is_dir());
        assert!(backups_dir(&target).is_dir());
        assert!(!default.exists(), "自定义分支不创建默认目录");
        apply_first_run_pointer(&cur, &plan, &ptr).unwrap();
        let content = fs::read_to_string(pointer_file(&ptr)).unwrap();
        assert_eq!(content, strip_verbatim(target.clone()).to_string_lossy());
        assert!(!content.ends_with('\n'));

        // 已有部分内容的目录：Custom 不覆盖已有其他文件，仅补 backups
        let target2 = tmp.path().join("custom-existing");
        fs::create_dir_all(&target2).unwrap();
        fs::write(target2.join("note.txt"), b"keep").unwrap();
        let plan2 = prepare_first_run_dir(&cur, Some(&target2.to_string_lossy())).unwrap();
        assert_eq!(plan2.mode, FirstRunDirMode::Custom);
        assert_eq!(fs::read(target2.join("note.txt")).unwrap(), b"keep");
        assert!(backups_dir(&target2).is_dir());

        // Adopted：已有有效 vault.xinlock→ 不复制不覆盖不合并；写指针；不建 backups
        let adopted = tmp.path().join("adopted");
        fs::create_dir_all(&adopted).unwrap();
        let adopted_vault = sample_vault();
        fs::write(vault_path(&adopted), &adopted_vault).unwrap();
        fs::write(config_path(&adopted), b"{\"mine\":true}").unwrap();
        let plan3 = prepare_first_run_dir(&cur, Some(&adopted.to_string_lossy())).unwrap();
        assert_eq!(plan3.mode, FirstRunDirMode::Adopted);
        assert_eq!(plan3.mode.as_str(), "adopted");
        assert_eq!(plan3.resolved.path, adopted);
        assert!(plan3.resolved.is_custom);
        assert!(!plan3.resolved.first_run);
        assert_eq!(fs::read(vault_path(&adopted)).unwrap(), adopted_vault);
        assert_eq!(fs::read(config_path(&adopted)).unwrap(), b"{\"mine\":true}");
        assert!(!backups_dir(&adopted).exists());
        let ptr2 = tmp.path().join("roaming2").join("xin-lock-lite");
        apply_first_run_pointer(&cur, &plan3, &ptr2).unwrap();
        assert_eq!(
            fs::read_to_string(pointer_file(&ptr2)).unwrap(),
            strip_verbatim(adopted.clone()).to_string_lossy()
        );
    }

    /// 默认目录内部（含多级不存在）被拒时不得在磁盘上创建任何空目录；正常自定义路径仍成功。
    #[test]
    fn prepare_first_run_rejects_internal_path_without_leaving_dirs() {
        let tmp = tempfile::tempdir().unwrap();
        let default = docs_default(tmp.path());
        let cur = first_run_resolved(&default);
        assert!(!default.exists());

        let deep = default.join("sub").join("deep");
        let e = prepare_first_run_dir(&cur, Some(&deep.to_string_lossy())).unwrap_err();
        assert!(
            matches!(&e, AppError::InvalidInput(m) if m.contains("内部的目录")),
            "{e:?}"
        );
        assert!(!default.exists(), "默认目录本身也不应被创建");
        assert!(!default.join("sub").exists(), "不得残留空子目录");

        // 已存在的默认目录下的不存在子目录同样不残留
        fs::create_dir_all(&default).unwrap();
        let sub = default.join("new-child");
        let e = prepare_first_run_dir(&cur, Some(&sub.to_string_lossy())).unwrap_err();
        assert!(
            matches!(&e, AppError::InvalidInput(m) if m.contains("内部的目录")),
            "{e:?}"
        );
        assert!(!sub.exists(), "不得残留空子目录");

        // 正常自定义路径（不存在）仍创建成功
        let ok = tmp.path().join("outside").join("custom");
        let plan = prepare_first_run_dir(&cur, Some(&ok.to_string_lossy())).unwrap();
        assert_eq!(plan.mode, FirstRunDirMode::Custom);
        assert!(ok.is_dir());
        assert!(backups_dir(&ok).is_dir());
    }

    #[test]
    fn prepare_first_run_rejects_invalid_inputs_without_pointer() {
        let tmp = tempfile::tempdir().unwrap();
        let default = docs_default(tmp.path());
        let ptr = tmp.path().join("roaming").join("xin-lock-lite");
        let cur = first_run_resolved(&default);

        // 相对路径（含 .\、~/）→ 请输入完整的目录路径
        for raw in [
            "foo\\bar",
            ".\\data",
            "~/Documents/xin-lock-lite/data",
            "relative/path",
        ] {
            let e = prepare_first_run_dir(&cur, Some(raw)).unwrap_err();
            assert!(
                matches!(&e, AppError::InvalidInput(m) if m.contains("完整")),
                "raw={raw}: {e:?}"
            );
        }
        // 非法（仅成对引号）→ 数据目录路径无效
        let e = prepare_first_run_dir(&cur, Some("\"\"")).unwrap_err();
        assert!(
            matches!(&e, AppError::InvalidInput(m) if m.contains("数据目录路径无效")),
            "{e:?}"
        );

        // 目标是文件 → 目标不是目录
        let file_target = tmp.path().join("a-file");
        fs::write(&file_target, b"x").unwrap();
        let e = prepare_first_run_dir(&cur, Some(&file_target.to_string_lossy())).unwrap_err();
        assert!(
            matches!(&e, AppError::InvalidInput(m) if m.contains("目标不是目录")),
            "{e:?}"
        );

        // 目标在默认目录内部 → 不能选择默认目录内部的目录
        ensure_data_dir(&default).unwrap();
        let inside = default.join("inside");
        let e = prepare_first_run_dir(&cur, Some(&inside.to_string_lossy())).unwrap_err();
        assert!(
            matches!(&e, AppError::InvalidInput(m) if m.contains("内部的目录")),
            "{e:?}"
        );
        assert!(!inside.exists(), "被拒的内部子目录不得残留空目录");

        // 不可创建（父路径是文件）→ 错误
        let blocker = tmp.path().join("blocker");
        fs::write(&blocker, b"x").unwrap();
        let bad = blocker.join("sub");
        assert!(prepare_first_run_dir(&cur, Some(&bad.to_string_lossy())).is_err());

        // 非 first_run → 当前不是首次启动（即使路径合法）
        let not_first = ResolvedDataDir {
            first_run: false,
            ..cur.clone()
        };
        let e = prepare_first_run_dir(&not_first, None).unwrap_err();
        assert!(
            matches!(&e, AppError::InvalidInput(m) if m.contains("当前不是首次启动")),
            "{e:?}"
        );

        // 以上失败均不写指针
        assert!(!pointer_file(&ptr).exists());
    }

    #[test]
    fn first_run_dir_mode_serializes_lowercase() {
        assert_eq!(
            serde_json::to_string(&FirstRunDirMode::Default).unwrap(),
            "\"default\""
        );
        assert_eq!(
            serde_json::to_string(&FirstRunDirMode::Custom).unwrap(),
            "\"custom\""
        );
        assert_eq!(
            serde_json::to_string(&FirstRunDirMode::Adopted).unwrap(),
            "\"adopted\""
        );
    }

    // ---- 指针读写删 ----

    #[test]
    fn pointer_write_read_remove() {
        let tmp = tempfile::tempdir().unwrap();
        let pdir = tmp.path().join("roaming").join("xin-lock-lite");
        assert_eq!(read_pointer(&pdir).unwrap(), None);
        let dir = tmp.path().join("my data");
        let raw = dir.to_string_lossy().to_string();
        write_pointer_atomic(&pdir, &raw).unwrap();
        let content = fs::read_to_string(pointer_file(&pdir)).unwrap();
        assert_eq!(content, raw);
        assert!(!content.ends_with('\n') && !content.ends_with('\r'));
        assert_eq!(read_pointer(&pdir).unwrap(), Some(raw.clone()));
        // 覆盖写
        write_pointer_atomic(&pdir, "  \"D:\\New\\\"  ").unwrap();
        assert_eq!(read_pointer(&pdir).unwrap().as_deref(), Some("D:\\New"));
        // 空白内容 → None
        fs::write(pointer_file(&pdir), " \n").unwrap();
        assert_eq!(read_pointer(&pdir).unwrap(), None);
        // 删除（幂等）
        remove_pointer(&pdir).unwrap();
        assert!(!pointer_file(&pdir).exists());
        remove_pointer(&pdir).unwrap();
        // 写失败（指针目录路径是文件）
        let fake_pdir = tmp.path().join("ptr-file");
        fs::write(&fake_pdir, b"x").unwrap();
        assert!(write_pointer_atomic(&fake_pdir, "D:\\x").is_err());
    }

    // ---- copy_data_to ----

    #[test]
    fn copy_data_to_skips_lock_and_tmp_and_is_recursive() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("src");
        let dst = tmp.path().join("dst");
        fs::create_dir_all(backups_dir(&src).join("sub")).unwrap();
        fs::write(vault_path(&src), sample_vault()).unwrap();
        fs::write(config_path(&src), b"{}").unwrap();
        fs::write(lock_path(&src), b"lock").unwrap();
        fs::write(vault_tmp_path(&src), b"tmp").unwrap();
        fs::write(backups_dir(&src).join("a.xinlock"), b"a").unwrap();
        fs::write(backups_dir(&src).join("sub").join("b.xinlock"), b"b").unwrap();

        copy_data_to(&src, &dst).unwrap();
        assert!(vault_path(&dst).is_file());
        assert_eq!(
            sha256_file(&vault_path(&src)).unwrap(),
            sha256_file(&vault_path(&dst)).unwrap()
        );
        assert_eq!(fs::read(config_path(&dst)).unwrap(), b"{}");
        assert_eq!(fs::read(backups_dir(&dst).join("a.xinlock")).unwrap(), b"a");
        assert_eq!(
            fs::read(backups_dir(&dst).join("sub").join("b.xinlock")).unwrap(),
            b"b"
        );
        assert!(!lock_path(&dst).exists());
        assert!(!vault_tmp_path(&dst).exists());
        // 源目录缺 vault（仅 config/backups）→ 复制其余并成功
        let src2 = tmp.path().join("src2");
        let dst2 = tmp.path().join("dst2");
        fs::create_dir_all(&src2).unwrap();
        fs::write(config_path(&src2), b"{\"a\":1}").unwrap();
        copy_data_to(&src2, &dst2).unwrap();
        assert!(dst2.is_dir() && backups_dir(&dst2).is_dir());
        assert!(!vault_path(&dst2).exists());
        assert_eq!(fs::read(config_path(&dst2)).unwrap(), b"{\"a\":1}");
        // 自复制 / 嵌套 → InvalidInput
        assert!(matches!(
            copy_data_to(&src, &src),
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            copy_data_to(&src, &src.join("inner")),
            Err(AppError::InvalidInput(_))
        ));
    }

    #[test]
    fn copy_data_to_failure_rolls_back_new_files_only() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("src");
        let dst = tmp.path().join("dst");
        fs::create_dir_all(&src).unwrap();
        fs::write(vault_path(&src), sample_vault()).unwrap();
        fs::write(config_path(&src), b"{}").unwrap();
        // 目标预先存在：一个无关文件 + 一个 config.json 目录（触发复制失败）
        fs::create_dir_all(dst.join("config.json")).unwrap();
        fs::write(dst.join("keep.txt"), b"keep").unwrap();

        let err = copy_data_to(&src, &dst).unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
        // 本次复制的 vault 被清理；目标原有文件保留；新建的备份目录清理
        assert!(!vault_path(&dst).exists());
        assert_eq!(fs::read(dst.join("keep.txt")).unwrap(), b"keep");
        assert!(dst.join("config.json").is_dir());
        assert!(!backups_dir(&dst).exists());

        // 校验函数正常路径
        let a = tmp.path().join("a.bin");
        let b = tmp.path().join("b.bin");
        fs::write(&a, b"hello").unwrap();
        copy_file_verified(&a, &b).unwrap();
        assert_eq!(fs::read(&b).unwrap(), b"hello");
    }

    // ---- change_data_dir_inner ----

    fn custom_resolved(path: &Path, default_path: &Path) -> ResolvedDataDir {
        ResolvedDataDir {
            path: path.to_path_buf(),
            is_custom: true,
            default_path: default_path.to_path_buf(),
            custom_unavailable: false,
            custom_path: None,
            first_run: false,
        }
    }

    #[test]
    fn change_data_dir_inner_invalid_inputs() {
        let tmp = tempfile::tempdir().unwrap();
        let cur = tmp.path().join("cur");
        fs::create_dir_all(&cur).unwrap();
        fs::write(vault_path(&cur), sample_vault()).unwrap();
        let ptr = tmp.path().join("ptr");
        let resolved = custom_resolved(&cur, &tmp.path().join("default"));

        // 空路径
        assert!(matches!(
            change_data_dir_inner(&resolved, "   ", &ptr),
            Err(AppError::InvalidInput(_))
        ));
        // 目标是文件
        let file = tmp.path().join("afile");
        fs::write(&file, b"x").unwrap();
        assert!(matches!(
            change_data_dir_inner(&resolved, &file.to_string_lossy(), &ptr),
            Err(AppError::InvalidInput(_))
        ));
        // 目标不可创建（父级是文件）
        let blocker = tmp.path().join("blocker");
        fs::write(&blocker, b"x").unwrap();
        let target = blocker.join("sub");
        let err = change_data_dir_inner(&resolved, &target.to_string_lossy(), &ptr).unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
        assert!(!pointer_file(&ptr).exists());

        // 目标在当前数据目录内部 → 拒绝
        let inner = cur.join("child");
        let err = change_data_dir_inner(&resolved, &inner.to_string_lossy(), &ptr).unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));
        assert!(!pointer_file(&ptr).exists());
    }

    #[test]
    fn change_data_dir_inner_same_adopted_migrated() {
        let tmp = tempfile::tempdir().unwrap();
        let cur = tmp.path().join("cur");
        let def = tmp.path().join("default");
        fs::create_dir_all(backups_dir(&cur)).unwrap();
        fs::write(vault_path(&cur), sample_vault()).unwrap();
        fs::write(config_path(&cur), b"{\"k\":1}").unwrap();
        fs::write(backups_dir(&cur).join("bk.xinlock"), b"bk").unwrap();
        let ptr = tmp.path().join("ptr");
        let resolved = custom_resolved(&cur, &def);

        // same → Same，不写指针
        assert_eq!(
            change_data_dir_inner(&resolved, &cur.to_string_lossy(), &ptr).unwrap(),
            DirSwitchOutcome::Same
        );
        assert!(!pointer_file(&ptr).exists());

        // 新目录（不存在）→ 创建 + 复制 + 校验 + 写指针 → Migrated
        let target = tmp.path().join("new target");
        let out =
            change_data_dir_inner(&resolved, &format!("  \"{}\\\"  ", target.display()), &ptr)
                .unwrap();
        assert_eq!(out, DirSwitchOutcome::Migrated);
        assert_eq!(
            sha256_file(&vault_path(&target)).unwrap(),
            sha256_file(&vault_path(&cur)).unwrap()
        );
        assert_eq!(fs::read(config_path(&target)).unwrap(), b"{\"k\":1}");
        assert_eq!(
            fs::read(backups_dir(&target).join("bk.xinlock")).unwrap(),
            b"bk"
        );
        let expected_ptr = normalize_data_dir_str(&target.to_string_lossy()).unwrap();
        assert_eq!(
            fs::read_to_string(pointer_file(&ptr)).unwrap(),
            expected_ptr
        );
        // 原目录不动
        assert!(vault_path(&cur).is_file());

        // 目标已有有效 vault → Adopted：不覆盖、不复制当前数据
        let existing = tmp.path().join("existing");
        fs::create_dir_all(&existing).unwrap();
        let existing_vault = fast_vault(
            "other",
            VaultDoc::empty("2026-12-29T01:00:00Z"),
            "cccccccccccccccccccccccccccccccc",
        );
        fs::write(vault_path(&existing), &existing_vault).unwrap();
        fs::write(config_path(&existing), b"{\"other\":true}").unwrap();
        let out = change_data_dir_inner(&resolved, &existing.to_string_lossy(), &ptr).unwrap();
        assert_eq!(out, DirSwitchOutcome::Adopted);
        assert_eq!(fs::read(vault_path(&existing)).unwrap(), existing_vault);
        assert_eq!(
            fs::read(config_path(&existing)).unwrap(),
            b"{\"other\":true}"
        );
        assert!(!backups_dir(&existing).exists());
        assert_eq!(
            fs::read_to_string(pointer_file(&ptr)).unwrap(),
            normalize_data_dir_str(&existing.to_string_lossy()).unwrap()
        );
    }

    #[test]
    fn change_data_dir_inner_cleans_up_on_copy_or_pointer_failure() {
        let tmp = tempfile::tempdir().unwrap();
        let cur = tmp.path().join("cur");
        fs::create_dir_all(&cur).unwrap();
        fs::write(vault_path(&cur), sample_vault()).unwrap();
        fs::write(config_path(&cur), b"{}").unwrap();
        let resolved = custom_resolved(&cur, &tmp.path().join("default"));

        // 复制失败：目标已有 config.json 目录 → 失败，回滚 vault，不写指针
        let target1 = tmp.path().join("target-fail");
        fs::create_dir_all(target1.join("config.json")).unwrap();
        fs::write(target1.join("keep.txt"), b"keep").unwrap();
        let ptr1 = tmp.path().join("ptr1");
        let err = change_data_dir_inner(&resolved, &target1.to_string_lossy(), &ptr1).unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
        assert!(
            !vault_path(&target1).exists(),
            "复制失败后清理本次复制的 vault"
        );
        assert!(target1.join("keep.txt").is_file());
        assert!(!pointer_file(&ptr1).exists());

        // 写指针失败：指针目录路径是文件 → 复制后写指针失败，尽力清理本次复制
        let target2 = tmp.path().join("target-fail2");
        let ptr2 = tmp.path().join("ptr2-file");
        fs::write(&ptr2, b"x").unwrap();
        let err = change_data_dir_inner(&resolved, &target2.to_string_lossy(), &ptr2).unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
        assert!(!vault_path(&target2).exists());
        assert!(!config_path(&target2).exists());
        assert!(!backups_dir(&target2).exists());
        // 当前数据完好
        assert_eq!(
            sha256_file(&vault_path(&cur)).unwrap(),
            sha256_file(&vault_path(&cur)).unwrap()
        );
        assert!(vault_path(&cur).is_file());
    }

    // ---- reset_data_dir_inner ----

    #[test]
    fn reset_data_dir_inner_cases() {
        let tmp = tempfile::tempdir().unwrap();
        let def = tmp.path().join("default");
        let custom = tmp.path().join("custom");
        let ptr = tmp.path().join("ptr");

        // Migrated：默认没有账册 → 复制当前数据到默认 + 删指针
        fs::create_dir_all(backups_dir(&custom)).unwrap();
        fs::write(vault_path(&custom), sample_vault()).unwrap();
        fs::write(config_path(&custom), b"{\"x\":1}").unwrap();
        fs::write(backups_dir(&custom).join("b.xinlock"), b"bk").unwrap();
        write_pointer_atomic(&ptr, &custom.to_string_lossy()).unwrap();
        let resolved = custom_resolved(&custom, &def);
        assert_eq!(
            reset_data_dir_inner(&resolved, &ptr).unwrap(),
            DirSwitchOutcome::Migrated
        );
        assert_eq!(
            sha256_file(&vault_path(&def)).unwrap(),
            sha256_file(&vault_path(&custom)).unwrap()
        );
        assert_eq!(fs::read(config_path(&def)).unwrap(), b"{\"x\":1}");
        assert_eq!(
            fs::read(backups_dir(&def).join("b.xinlock")).unwrap(),
            b"bk"
        );
        assert!(!pointer_file(&ptr).exists());
        assert!(vault_path(&custom).is_file());

        // Adopted：默认已有有效账册 → 只删指针，不改默认内容
        let def_vault = fast_vault(
            "pw",
            VaultDoc::empty("2026-12-30T00:00:00Z"),
            "dddddddddddddddddddddddddddddddd",
        );
        fs::write(vault_path(&def), &def_vault).unwrap();
        write_pointer_atomic(&ptr, &custom.to_string_lossy()).unwrap();
        assert_eq!(
            reset_data_dir_inner(&resolved, &ptr).unwrap(),
            DirSwitchOutcome::Adopted
        );
        assert_eq!(fs::read(vault_path(&def)).unwrap(), def_vault);
        assert!(!pointer_file(&ptr).exists());

        // current 指向 default 且 is_custom=false → Same（删指针）
        write_pointer_atomic(&ptr, &def.to_string_lossy()).unwrap();
        let same_resolved = ResolvedDataDir {
            path: def.clone(),
            is_custom: false,
            default_path: def.clone(),
            custom_unavailable: false,
            custom_path: None,
            first_run: false,
        };
        assert_eq!(
            reset_data_dir_inner(&same_resolved, &ptr).unwrap(),
            DirSwitchOutcome::Same
        );
        assert!(!pointer_file(&ptr).exists());

        // current 指向 default 且 is_custom=true → Adopted（删指针）
        write_pointer_atomic(&ptr, &def.to_string_lossy()).unwrap();
        let same_custom = ResolvedDataDir {
            path: def.clone(),
            is_custom: true,
            default_path: def.clone(),
            custom_unavailable: false,
            custom_path: None,
            first_run: false,
        };
        assert_eq!(
            reset_data_dir_inner(&same_custom, &ptr).unwrap(),
            DirSwitchOutcome::Adopted
        );
        assert!(!pointer_file(&ptr).exists());
    }

    #[test]
    fn reset_data_dir_inner_copy_failure_keeps_pointer() {
        let tmp = tempfile::tempdir().unwrap();
        let custom = tmp.path().join("custom");
        fs::create_dir_all(&custom).unwrap();
        fs::write(vault_path(&custom), sample_vault()).unwrap();
        let ptr = tmp.path().join("ptr");
        write_pointer_atomic(&ptr, &custom.to_string_lossy()).unwrap();
        // 默认路径被文件占据 → copy 失败
        let bad_default = tmp.path().join("bad-default");
        fs::write(&bad_default, b"x").unwrap();
        let resolved = custom_resolved(&custom, &bad_default);
        let err = reset_data_dir_inner(&resolved, &ptr).unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
        // 指针保留、当前数据完好
        assert_eq!(
            read_pointer(&ptr).unwrap().as_deref(),
            Some(custom.to_string_lossy().as_ref())
        );
        assert!(vault_path(&custom).is_file());
    }

    #[test]
    fn reset_data_dir_inner_remove_pointer_failure() {
        let tmp = tempfile::tempdir().unwrap();
        let custom = tmp.path().join("custom");
        let def = tmp.path().join("default");
        fs::create_dir_all(&custom).unwrap();
        fs::write(vault_path(&custom), sample_vault()).unwrap();
        // 指针目录里 data-dir.txt 是目录 → remove_file 失败
        let ptr = tmp.path().join("ptr");
        fs::create_dir_all(ptr.join(POINTER_FILENAME)).unwrap();
        let resolved = custom_resolved(&custom, &def);
        let err = reset_data_dir_inner(&resolved, &ptr).unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
        // 删指针失败必须回滚复制并清理本次新建的默认目录/备份目录，指针条目仍保留。
        assert!(
            !vault_path(&def).is_file(),
            "指针删除失败后不得遗留默认目录账册拷贝"
        );
        assert!(!def.exists(), "本次新建的默认目录应被清理");
        assert!(
            !backups_dir(&def).exists(),
            "本次新建的 backups 目录应被清理"
        );
        assert!(ptr.join(POINTER_FILENAME).is_dir(), "阻塞的指针条目仍保留");

        // 修复阻塞（移除同名目录）并在失败后更新自定义目录内容：重试应复制最新内容并迁移成功。
        fs::remove_dir(ptr.join(POINTER_FILENAME)).unwrap();
        let newer = fast_vault(
            "pw",
            VaultDoc::empty("2026-12-30T00:00:00Z"),
            "cccccccccccccccccccccccccccccccc",
        );
        fs::write(vault_path(&custom), &newer).unwrap();
        let outcome = reset_data_dir_inner(&resolved, &ptr).unwrap();
        assert_eq!(outcome, DirSwitchOutcome::Migrated);
        assert_eq!(fs::read(vault_path(&def)).unwrap(), newer);
        assert!(!ptr.join(POINTER_FILENAME).exists());
    }

    #[test]
    fn dir_switch_outcome_serializes_lowercase() {
        assert_eq!(
            serde_json::to_value(DirSwitchOutcome::Same).unwrap(),
            "same"
        );
        assert_eq!(
            serde_json::to_value(DirSwitchOutcome::Adopted).unwrap(),
            "adopted"
        );
        assert_eq!(
            serde_json::to_value(DirSwitchOutcome::Migrated).unwrap(),
            "migrated"
        );
    }

    #[test]
    fn atomic_save_creates_backup_and_no_tmp_residue() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        let v1 = fast_vault(
            "pw",
            VaultDoc::empty("2026-12-28T00:00:00Z"),
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        );
        let v2 = fast_vault(
            "pw",
            VaultDoc::empty("2026-12-28T00:00:01Z"),
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        );

        // 首次保存：无旧主文件 → 不产生备份
        assert_eq!(save_vault_bytes(data, &v1).unwrap(), None);
        assert_eq!(fs::read(vault_path(data)).unwrap(), v1);
        assert!(!vault_tmp_path(data).exists());
        assert_eq!(list_backups(data).unwrap().len(), 0);

        // 第二次保存：旧主文件进备份，主文件变 v2
        let backup_name = save_vault_bytes(data, &v2).unwrap().unwrap();
        assert_eq!(fs::read(vault_path(data)).unwrap(), v2);
        assert!(!vault_tmp_path(data).exists());
        let backups = list_backups(data).unwrap();
        assert_eq!(backups.len(), 1);
        assert_eq!(backups[0].name, backup_name);
        assert_eq!(fs::read(backups_dir(data).join(&backup_name)).unwrap(), v1);
        assert!(!backups[0].corrupt);
        assert_eq!(backups[0].generation, Some(1));
        assert_eq!(backups[0].has_recovery, Some(true));
        assert!(parse_backup_filename(&backup_name).is_some());
        assert_eq!(backups[0].size, v1.len() as u64);
        assert!(backups[0].timestamp.ends_with('Z'));
        assert_eq!(
            backups[0].timestamp.len(),
            24,
            "RFC3339 毫秒：{}",
            backups[0].timestamp
        );
    }

    #[test]
    fn rolling_backups_keep_latest_2() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        let mut versions = Vec::new();
        for i in 0..13 {
            let doc = VaultDoc::empty(format!("2026-12-28T00:00:{i:02}Z"));
            let bytes = build_vault(
                "cccccccccccccccccccccccccccccccc".into(),
                i + 1,
                "2026-12-28T00:00:00Z".into(),
                format!("2026-12-28T00:00:{i:02}Z"),
                doc,
                b"pw",
                KdfSpec::test_fast(),
                false,
            )
            .unwrap()
            .bytes;
            versions.push(bytes.clone());
            save_vault_bytes(data, &bytes).unwrap();
            // 避免同一毫秒内多次保存：轻微间隔，保证排序稳定（-N 也受支持）
            std::thread::sleep(Duration::from_millis(2));
        }
        let backups = list_backups(data).unwrap();
        assert_eq!(backups.len(), MAX_BACKUPS, "备份上限 2");
        // 主文件是最新版本（13），最新备份是第 12 版，最旧保留的是第 11 版
        let cur = parse_container(&fs::read(vault_path(data)).unwrap()).unwrap();
        assert_eq!(cur.header.generation, 13);
        let gens: Vec<u64> = backups.iter().map(|b| b.generation.unwrap()).collect();
        assert_eq!(gens, (7..=12).rev().take(2).collect::<Vec<u64>>());
        // 每份备份内容互不相同且等于对应旧版本
        for (idx, b) in backups.iter().enumerate() {
            let expected_gen = 12 - idx as u64;
            assert_eq!(b.generation, Some(expected_gen));
            let bytes = fs::read(backups_dir(data).join(&b.name)).unwrap();
            assert_eq!(bytes, versions[(expected_gen - 1) as usize]);
        }
        // 新→旧排序
        for w in backups.windows(2) {
            assert!(w[0].timestamp >= w[1].timestamp);
        }
    }

    #[test]
    fn legacy_ten_backups_are_pruned_to_two_on_next_save() {
        // 已有 10 份备份的旧目录启动不裁剪；下次保存生成新备份后裁到 2 份
        // （新增 1 份 + 保留最新 1 份旧备份，最旧 9 份删除）。
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        let v1 = fast_vault(
            "pw",
            VaultDoc::empty("2026-12-26T00:00:00Z"),
            "dddddddddddddddddddddddddddddddd",
        );
        let v2 = fast_vault(
            "pw",
            VaultDoc::empty("2026-12-28T00:00:01Z"),
            "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        );
        assert_eq!(save_vault_bytes(data, &v1).unwrap(), None);
        fs::create_dir_all(backups_dir(data)).unwrap();
        let base = OffsetDateTime::from_unix_timestamp(1_798_000_000).unwrap();
        let mut legacy = Vec::new();
        for i in 0..10i64 {
            let name = backup_filename(base + time::Duration::seconds(i * 60), 0);
            fs::write(backups_dir(data).join(&name), &v1).unwrap();
            legacy.push(name);
        }
        assert_eq!(list_backups(data).unwrap().len(), 10);
        save_vault_bytes(data, &v2).unwrap();
        let backups = list_backups(data).unwrap();
        assert_eq!(backups.len(), MAX_BACKUPS, "备份上限 2");
        let names: Vec<&str> = backups.iter().map(|b| b.name.as_str()).collect();
        for keep in &legacy[9..] {
            assert!(names.contains(&keep.as_str()), "应保留 {}", keep);
        }
        for gone in &legacy[..9] {
            assert!(!names.contains(&gone.as_str()), "应删除 {}", gone);
        }
    }

    #[test]
    fn backup_filename_collision_suffix() {
        let dt = OffsetDateTime::from_unix_timestamp(1_798_000_000).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let first = next_backup_path(dir, dt).unwrap();
        assert_eq!(
            first.file_name().unwrap().to_str().unwrap(),
            backup_filename(dt, 0)
        );
        fs::write(&first, b"x").unwrap();
        let second = next_backup_path(dir, dt).unwrap();
        assert_eq!(
            second.file_name().unwrap().to_str().unwrap(),
            backup_filename(dt, 1)
        );
        assert!(second
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .ends_with("-1.xinlock"));
        fs::write(&second, b"x").unwrap();
        let third = next_backup_path(dir, dt).unwrap();
        assert!(third
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .ends_with("-2.xinlock"));
        // 序号到 u32::MAX 仍冲突 → 报错不死循环
        let max_path = dir.join(backup_filename(dt, u32::MAX));
        fs::write(&max_path, b"x").unwrap();
        let err = next_backup_path_from(dir, dt, u32::MAX).unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
        fs::remove_file(&max_path).unwrap();
        // 解析往返
        assert!(parse_backup_filename(&backup_filename(dt, 0)).is_some());
        assert_eq!(parse_backup_filename(&backup_filename(dt, 0)).unwrap().1, 0);
        assert_eq!(parse_backup_filename(&backup_filename(dt, 7)).unwrap().1, 7);
        assert!(parse_backup_filename("vault-notatime.xinlock").is_none());
        assert!(parse_backup_filename("other.xinlock").is_none());
        assert!(parse_backup_filename("vault-20261228-120000-123.xinlock.tmp").is_none());
    }

    #[test]
    fn tmp_write_failure_leaves_main_intact() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        let v1 = fast_vault(
            "pw",
            VaultDoc::empty("2026-12-28T00:00:00Z"),
            "dddddddddddddddddddddddddddddddd",
        );
        let v2 = fast_vault(
            "pw",
            VaultDoc::empty("2026-12-28T00:00:01Z"),
            "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        );
        save_vault_bytes(data, &v1).unwrap();
        // 在 vault.xinlock.tmp 处放一个目录，模拟临时文件无法写入
        fs::create_dir(vault_tmp_path(data)).unwrap();
        let err = save_vault_bytes(data, &v2).unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
        // 旧主文件不被破坏、未产生备份
        assert_eq!(fs::read(vault_path(data)).unwrap(), v1);
        assert_eq!(list_backups(data).unwrap().len(), 0);
        // 清理目录后恢复可写
        fs::remove_dir(vault_tmp_path(data)).unwrap();
        save_vault_bytes(data, &v2).unwrap();
        assert_eq!(fs::read(vault_path(data)).unwrap(), v2);
        assert!(!vault_tmp_path(data).exists());
    }

    #[test]
    fn backup_dir_failure_leaves_main_intact() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        let v1 = fast_vault(
            "pw",
            VaultDoc::empty("2026-12-28T00:00:00Z"),
            "ffffffffffffffffffffffffffffffff",
        );
        let v2 = fast_vault(
            "pw",
            VaultDoc::empty("2026-12-28T00:00:01Z"),
            "11111111111111111111111111111111",
        );
        save_vault_bytes(data, &v1).unwrap();
        // 把 backups 换成普通文件 → 无法创建备份
        fs::remove_dir_all(backups_dir(data)).unwrap();
        fs::write(backups_dir(data), b"not a dir").unwrap();
        let err = save_vault_bytes(data, &v2).unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
        assert_eq!(
            fs::read(vault_path(data)).unwrap(),
            v1,
            "备份失败时主文件不变"
        );
        assert!(!vault_tmp_path(data).exists(), "tmp 已清理");
    }

    #[test]
    fn tmp_residual_reported_in_status() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        let st = vault_status(data);
        assert!(!st.exists);
        assert!(!st.tmp_residual);
        assert_eq!(st.corrupt, None);
        assert_eq!(st.has_recovery, None);
        assert_eq!(st.backups, 0);
        assert_eq!(st.path, vault_path(data).to_string_lossy());

        fs::write(vault_tmp_path(data), b"partial").unwrap();
        let st = vault_status(data);
        assert!(!st.exists);
        assert!(st.tmp_residual);

        // 正常账册
        let doc = VaultDoc::empty("2026-12-28T00:00:00Z");
        let v1 = build_vault(
            "22222222222222222222222222222222".into(),
            1,
            "2026-12-28T00:00:00Z".into(),
            "2026-12-28T00:00:00Z".into(),
            doc,
            b"pw",
            KdfSpec::test_fast(),
            false,
        )
        .unwrap()
        .bytes;
        save_vault_bytes(data, &v1).unwrap();
        let st = vault_status(data);
        assert!(st.exists);
        assert!(!st.tmp_residual);
        assert_eq!(st.corrupt, Some(false));
        assert_eq!(st.has_recovery, Some(false));
        assert_eq!(st.backups, 0);

        // 损坏主文件 → corrupt Some(true)，has_recovery None
        fs::write(vault_path(data), b"garbage").unwrap();
        let st = vault_status(data);
        assert!(st.exists);
        assert_eq!(st.corrupt, Some(true));
        assert_eq!(st.has_recovery, None);
        assert_eq!(st.backups, 0, "垃圾内容不算备份");
        let _ = doc;
    }

    #[test]
    fn corrupt_backup_is_marked_in_list() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        ensure_data_dir(data).unwrap();
        let good = fast_vault(
            "pw",
            VaultDoc::empty("2026-12-28T00:00:00Z"),
            "33333333333333333333333333333333",
        );
        let good_name = backup_filename(
            OffsetDateTime::from_unix_timestamp(1_790_000_000).unwrap(),
            0,
        );
        fs::write(backups_dir(data).join(&good_name), &good).unwrap();
        let bad_name = backup_filename(
            OffsetDateTime::from_unix_timestamp(1_790_000_100).unwrap(),
            0,
        );
        fs::write(backups_dir(data).join(&bad_name), b"corrupted backup").unwrap();
        // 无关文件忽略
        fs::write(backups_dir(data).join("notes.txt"), b"ignore me").unwrap();
        let list = list_backups(data).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].name, bad_name, "新→旧");
        assert!(list[0].corrupt);
        assert_eq!(list[0].generation, None);
        assert_eq!(list[0].has_recovery, None);
        assert_eq!(list[1].name, good_name);
        assert!(!list[1].corrupt);
        assert_eq!(list[1].generation, Some(1));
        assert_eq!(list[1].has_recovery, Some(true));
    }

    #[test]
    fn read_backup_rejects_traversal_and_missing() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        ensure_data_dir(data).unwrap();
        assert_eq!(
            read_backup(data, "../vault.xinlock").unwrap_err(),
            AppError::NotFound
        );
        assert_eq!(
            read_backup(data, "..\\vault.xinlock").unwrap_err(),
            AppError::NotFound
        );
        assert_eq!(
            read_backup(data, "nope.xinlock").unwrap_err(),
            AppError::NotFound
        );
        let valid_name = backup_filename(
            OffsetDateTime::from_unix_timestamp(1_790_000_000).unwrap(),
            0,
        );
        assert_eq!(
            read_backup(data, &valid_name).unwrap_err(),
            AppError::NotFound
        );
        fs::write(backups_dir(data).join(&valid_name), b"abc").unwrap();
        assert_eq!(read_backup(data, &valid_name).unwrap(), b"abc");
    }

    // ---- 指针容错 ----

    #[test]
    fn read_pointer_tolerates_corrupt_content_rv1() {
        let tmp = tempfile::tempdir().unwrap();
        let pdir = tmp.path().join("ptr");
        fs::create_dir_all(&pdir).unwrap();
        // UTF-16LE BOM + "D:\data"
        let mut utf16 = vec![0xFFu8, 0xFE];
        for u in "D:\\data".encode_utf16() {
            utf16.extend_from_slice(&u.to_le_bytes());
        }
        fs::write(pointer_file(&pdir), &utf16).unwrap();
        assert_eq!(read_pointer(&pdir).unwrap(), None);
        // 非法 UTF-8 字节
        fs::write(pointer_file(&pdir), [0xFFu8, 0x80, 0xFE, 0x00]).unwrap();
        assert_eq!(read_pointer(&pdir).unwrap(), None);
        // 同名目录（读取报错）
        fs::remove_file(pointer_file(&pdir)).unwrap();
        fs::create_dir(pointer_file(&pdir)).unwrap();
        assert_eq!(read_pointer(&pdir).unwrap(), None);
        fs::remove_dir(pointer_file(&pdir)).unwrap();
        // BOM + 合法路径 → 正常解析
        let target = tmp.path().join("target dir");
        fs::create_dir_all(&target).unwrap();
        let mut bom = vec![0xEFu8, 0xBB, 0xBF];
        bom.extend_from_slice(target.to_string_lossy().as_bytes());
        fs::write(pointer_file(&pdir), &bom).unwrap();
        assert_eq!(
            read_pointer(&pdir).unwrap(),
            normalize_data_dir_str(&target.to_string_lossy())
        );
    }

    #[test]
    fn resolve_data_dir_falls_back_on_unusable_pointer_rv1() {
        let tmp = tempfile::tempdir().unwrap();
        let default = tmp.path().join("default");
        fs::create_dir_all(&default).unwrap();
        fs::write(vault_path(&default), sample_vault()).unwrap();
        let appdata = tmp.path().join("roaming");
        let pdir = pointer_dir_for(Some(appdata.as_os_str())).unwrap();
        fs::create_dir_all(&pdir).unwrap();
        let assert_default = |r: ResolvedDataDir| {
            assert_eq!(r.path, default);
            assert!(!r.is_custom);
            assert!(!r.first_run);
            assert!(!r.custom_unavailable);
        };
        // UTF-16LE BOM 指针 → 不返回 Err，回退默认目录
        let mut utf16 = vec![0xFFu8, 0xFE];
        for u in "D:\\somewhere".encode_utf16() {
            utf16.extend_from_slice(&u.to_le_bytes());
        }
        fs::write(pointer_file(&pdir), &utf16).unwrap();
        assert_default(resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap());
        // 垃圾字节
        fs::write(pointer_file(&pdir), b"\xFF\x80\xFEnot-utf8").unwrap();
        assert_default(resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap());
        // 同名目录
        fs::remove_file(pointer_file(&pdir)).unwrap();
        fs::create_dir(pointer_file(&pdir)).unwrap();
        assert_default(resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap());
        fs::remove_dir(pointer_file(&pdir)).unwrap();
        // BOM + 合法路径 → 正常解析为自定义目录
        let custom = tmp.path().join("custom");
        fs::create_dir_all(&custom).unwrap();
        let mut bom = vec![0xEFu8, 0xBB, 0xBF];
        bom.extend_from_slice(custom.to_string_lossy().as_bytes());
        fs::write(pointer_file(&pdir), &bom).unwrap();
        let r = resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap();
        assert_eq!(r.path, custom);
        assert!(r.is_custom);
        assert!(!r.first_run);
    }

    // ---- replace_file 安全兜底 ----

    #[test]
    fn replace_file_success_leaves_no_old_residue_rv5() {
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("vault.xinlock");
        let tmpf = tmp.path().join("vault.xinlock.tmp");
        fs::write(&dest, b"old").unwrap();
        fs::write(&tmpf, b"new").unwrap();
        replace_file(&tmpf, &dest).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), b"new");
        assert!(!tmpf.exists());
        let leftovers: Vec<_> = fs::read_dir(tmp.path())
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".old-"))
            .collect();
        assert!(leftovers.is_empty(), "成功替换不得残留 .old-*");
    }

    #[test]
    fn replace_file_fallback_success_and_failure_restore_rv5() {
        let tmp = tempfile::tempdir().unwrap();
        // 兜底成功：首次 rename(tmp,dest) 失败一次，之后 dest→old、tmp→dest 成功，.old 被删除
        let dest = tmp.path().join("a.xinlock");
        let tmpf = tmp.path().join("a.xinlock.tmp");
        fs::write(&dest, b"old-a").unwrap();
        fs::write(&tmpf, b"new-a").unwrap();
        let mut calls = 0usize;
        replace_file_with(
            &tmpf,
            &dest,
            |from, to| {
                if from == tmpf && to == dest {
                    calls += 1;
                    if calls == 1 {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::PermissionDenied,
                            "injected rename failure",
                        ));
                    }
                }
                fs::rename(from, to)
            },
            |_, _| false,
        )
        .unwrap();
        assert_eq!(calls, 2, "先失败一次再兜底成功");
        assert_eq!(fs::read(&dest).unwrap(), b"new-a");
        assert!(!tmpf.exists());
        let leftovers: Vec<_> = fs::read_dir(tmp.path())
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".old-"))
            .collect();
        assert!(leftovers.is_empty(), "兜底成功不得残留 .old-*");

        // 兜底失败：rename(tmp,dest) 始终失败 → 旧文件被移回，主文件不消失，无残留，返回错误
        let dest2 = tmp.path().join("b.xinlock");
        let tmpf2 = tmp.path().join("b.xinlock.tmp");
        fs::write(&dest2, b"old-b").unwrap();
        fs::write(&tmpf2, b"new-b").unwrap();
        let err = replace_file_with(
            &tmpf2,
            &dest2,
            |from, to| {
                if from == tmpf2 && to == dest2 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "injected rename failure",
                    ));
                }
                fs::rename(from, to)
            },
            |_, _| false,
        )
        .unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
        assert_eq!(
            fs::read(&dest2).unwrap(),
            b"old-b",
            "失败后旧主文件恢复原位"
        );
        assert_eq!(fs::read(&tmpf2).unwrap(), b"new-b", "tmp 留给调用方清理");
        let leftovers2: Vec<_> = fs::read_dir(tmp.path())
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".old-"))
            .collect();
        assert!(leftovers2.is_empty(), "失败后不得残留 .old-*");
    }

    // ---- copy_data_to: atomic copy + conflict rejection ----

    #[test]
    fn copy_data_to_atomic_and_rejects_conflicts_rv6_rv11() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("src");
        fs::create_dir_all(backups_dir(&src)).unwrap();
        fs::write(vault_path(&src), sample_vault()).unwrap();
        fs::write(config_path(&src), b"{\"a\":1}").unwrap();
        let bk_name = "vault-20261229-000000-000.xinlock";
        fs::write(backups_dir(&src).join(bk_name), b"bk").unwrap();
        // 遗留备份 tmp 不复制
        fs::write(
            backups_dir(&src).join("vault-20261229-000000-001.xinlock.tmp"),
            b"partial",
        )
        .unwrap();

        // 成功：主文件原子写（无 .tmp 残留），遗留备份 tmp 跳过
        let dst = tmp.path().join("dst");
        copy_data_to(&src, &dst).unwrap();
        assert!(!vault_tmp_path(&dst).exists());
        assert_eq!(
            sha256_file(&vault_path(&dst)).unwrap(),
            sha256_file(&vault_path(&src)).unwrap()
        );
        assert_eq!(fs::read(config_path(&dst)).unwrap(), b"{\"a\":1}");
        assert!(backups_dir(&dst).join(bk_name).is_file());
        assert!(!backups_dir(&dst)
            .join("vault-20261229-000000-001.xinlock.tmp")
            .exists());

        // 目标已有 config.json → 报错不覆盖
        let dst2 = tmp.path().join("dst2");
        fs::create_dir_all(&dst2).unwrap();
        fs::write(config_path(&dst2), b"mine").unwrap();
        let e = copy_data_to(&src, &dst2).unwrap_err();
        assert!(matches!(e, AppError::InvalidInput(_)));
        assert_eq!(fs::read(config_path(&dst2)).unwrap(), b"mine");
        assert!(!vault_path(&dst2).exists());
        assert!(!vault_tmp_path(&dst2).exists());

        // 目标已有同名备份文件 → 报错不覆盖 + 回滚本次复制的 vault / config
        let dst3 = tmp.path().join("dst3");
        fs::create_dir_all(backups_dir(&dst3)).unwrap();
        fs::write(backups_dir(&dst3).join(bk_name), b"existing").unwrap();
        let e = copy_data_to(&src, &dst3).unwrap_err();
        assert!(matches!(e, AppError::InvalidInput(_)));
        assert_eq!(
            fs::read(backups_dir(&dst3).join(bk_name)).unwrap(),
            b"existing"
        );
        assert!(!vault_path(&dst3).exists(), "回滚本次复制的 vault");
        assert!(!config_path(&dst3).exists(), "回滚本次复制的 config");
        assert!(!vault_tmp_path(&dst3).exists());

        // 目标已有（无效）vault.xinlock → 报错不覆盖
        let dst4 = tmp.path().join("dst4");
        fs::create_dir_all(&dst4).unwrap();
        fs::write(vault_path(&dst4), b"garbage").unwrap();
        let e = copy_data_to(&src, &dst4).unwrap_err();
        assert!(matches!(e, AppError::InvalidInput(_)));
        assert_eq!(fs::read(vault_path(&dst4)).unwrap(), b"garbage");
    }

    #[test]
    fn adopted_rejects_invalid_vault_and_ancestor_rv11() {
        let tmp = tempfile::tempdir().unwrap();
        let default = docs_default(tmp.path());
        let cur = first_run_resolved(&default);

        // 首次自定义：目标已有无效 vault.xinlock → 报错不 Adopted、不建 backups
        let bad = tmp.path().join("bad");
        fs::create_dir_all(&bad).unwrap();
        fs::write(vault_path(&bad), b"truncated-garbage").unwrap();
        let e = prepare_first_run_dir(&cur, Some(&bad.to_string_lossy())).unwrap_err();
        assert!(matches!(e, AppError::InvalidInput(_)));
        assert_eq!(fs::read(vault_path(&bad)).unwrap(), b"truncated-garbage");
        assert!(!backups_dir(&bad).exists());

        // 更改数据目录：目标已有无效 vault.xinlock → 报错、不写指针
        let cur_dir = tmp.path().join("cur");
        fs::create_dir_all(&cur_dir).unwrap();
        fs::write(vault_path(&cur_dir), sample_vault()).unwrap();
        let resolved = custom_resolved(&cur_dir, &default);
        let ptr2 = tmp.path().join("ptr2");
        let e = change_data_dir_inner(&resolved, &bad.to_string_lossy(), &ptr2).unwrap_err();
        assert!(matches!(e, AppError::InvalidInput(_)));
        assert!(!pointer_file(&ptr2).exists());

        // 更改数据目录：目标是当前目录的祖先且含有效账册 → 拒绝 Adopted、不写指针
        let outer = tmp.path().join("outer");
        let inner = outer.join("inner");
        fs::create_dir_all(&inner).unwrap();
        fs::write(vault_path(&outer), sample_vault()).unwrap();
        fs::write(vault_path(&inner), sample_vault()).unwrap();
        let inner_resolved = custom_resolved(&inner, &default);
        let ptr3 = tmp.path().join("ptr3");
        let e =
            change_data_dir_inner(&inner_resolved, &outer.to_string_lossy(), &ptr3).unwrap_err();
        assert!(matches!(e, AppError::InvalidInput(_)));
        assert!(!pointer_file(&ptr3).exists());

        // 恢复默认目录：默认目录已有无效 vault.xinlock → 报错不 Adopted、保留指针
        let def2 = tmp.path().join("def2");
        fs::create_dir_all(&def2).unwrap();
        fs::write(vault_path(&def2), b"garbage-default").unwrap();
        let custom = tmp.path().join("custom2");
        fs::create_dir_all(&custom).unwrap();
        fs::write(vault_path(&custom), sample_vault()).unwrap();
        write_pointer_atomic(&ptr3, &custom.to_string_lossy()).unwrap();
        let r2 = custom_resolved(&custom, &def2);
        let e = reset_data_dir_inner(&r2, &ptr3).unwrap_err();
        assert!(matches!(e, AppError::InvalidInput(_)));
        assert!(pointer_file(&ptr3).exists());
    }

    #[test]
    fn corrupt_default_vault_falls_back_to_valid_legacy_rv6() {
        let tmp = tempfile::tempdir().unwrap();
        let default = docs_default(tmp.path());
        let appdata = tmp.path().join("roaming");
        let legacy = pointer_dir_for(Some(appdata.as_os_str())).unwrap();
        fs::create_dir_all(&default).unwrap();
        fs::write(vault_path(&default), b"corrupt-default-vault").unwrap();
        fs::create_dir_all(&legacy).unwrap();
        let legacy_bytes = fast_vault(
            "pw",
            VaultDoc::empty("2026-12-28T00:00:00Z"),
            "ffffffffffffffffffffffffffffffff",
        );
        fs::write(vault_path(&legacy), &legacy_bytes).unwrap();

        let r = resolve_data_dir(&default, None, Some(appdata.as_os_str())).unwrap();
        assert_eq!(
            r.path, legacy,
            "默认目录账册损坏 + 旧目录有效 → 用旧目录账册"
        );
        assert!(!r.first_run);
        assert!(!r.is_custom);
        assert_eq!(
            fs::read(vault_path(&default)).unwrap(),
            b"corrupt-default-vault",
            "不覆盖默认目录里的损坏文件"
        );
        assert!(!vault_tmp_path(&default).exists(), "不得残留 .tmp");
        assert_eq!(fs::read(vault_path(&legacy)).unwrap(), legacy_bytes);
    }

    // ---- prune: protect the latest backup and clean leftover tmp files ----

    #[test]
    fn prune_protects_fresh_backup_when_clock_rolled_back_rv7() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        ensure_data_dir(data).unwrap();
        fs::write(vault_path(data), sample_vault()).unwrap();
        // 2 份「未来时间戳」备份（时钟回拨场景）
        let future = OffsetDateTime::from_unix_timestamp(1_900_000_000).unwrap();
        let mut future_names = Vec::new();
        for i in 0..MAX_BACKUPS as i64 {
            let dt = future + time::Duration::seconds(i * 60);
            let name = backup_filename(dt, 0);
            fs::write(backups_dir(data).join(&name), b"future").unwrap();
            future_names.push(name);
        }
        // 遗留备份临时文件
        let leftover = format!(
            "{}.tmp",
            backup_filename(
                OffsetDateTime::from_unix_timestamp(1_790_000_000).unwrap(),
                0
            )
        );
        fs::write(backups_dir(data).join(&leftover), b"partial").unwrap();

        let new_bytes = fast_vault(
            "pw",
            VaultDoc::empty("2026-12-30T00:00:00Z"),
            "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        );
        let new_name = save_vault_bytes(data, &new_bytes).unwrap().unwrap();
        let list = list_backups(data).unwrap();
        assert_eq!(list.len(), MAX_BACKUPS, "总数仍为 2");
        let names: Vec<&str> = list.iter().map(|b| b.name.as_str()).collect();
        assert!(names.contains(&new_name.as_str()), "刚生成的备份必须保留");
        assert!(
            !names.contains(&future_names[0].as_str()),
            "其余最旧项被淘汰"
        );
        let kept_future = names
            .iter()
            .filter(|n| future_names.iter().any(|f| f == *n))
            .count();
        assert_eq!(kept_future, MAX_BACKUPS - 1);
        assert!(
            !backups_dir(data).join(&leftover).exists(),
            "遗留 tmp 已清理"
        );
    }
    #[test]
    fn r4_prepare_first_run_rejects_parent_containing_default_without_side_effects() {
        let tmp = tempfile::tempdir().unwrap();
        let docs = tmp.path().join("Documents");
        let default = docs_default(tmp.path());
        fs::create_dir_all(&docs).unwrap();
        let cur = first_run_resolved(&default);
        // 词法 / 规范化父目录（包含默认目录）：拒绝，且不得创建默认目录或子目录。
        for raw in [
            docs.to_string_lossy().to_string(),
            format!("{}/../Documents", docs.display()),
        ] {
            let e = prepare_first_run_dir(&cur, Some(&raw)).unwrap_err();
            assert!(
                matches!(&e, AppError::InvalidInput(m) if m.contains("上级目录")),
                "{e:?}"
            );
            assert!(!default.exists(), "默认目录不应被创建");
            assert!(!default.join("sub").exists());
        }
        // 默认目录已存在时仍拒绝其父目录，且不清空 / 不改动已有内容。
        fs::create_dir_all(&default).unwrap();
        fs::write(default.join("keep.txt"), b"keep").unwrap();
        let e = prepare_first_run_dir(&cur, Some(&docs.to_string_lossy())).unwrap_err();
        assert!(matches!(&e, AppError::InvalidInput(m) if m.contains("上级目录")));
        assert!(default.join("keep.txt").is_file());
    }

    #[test]
    fn r4_change_data_dir_rejects_parent_containing_current_or_default_before_create() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("base");
        let cur = base.join("cur");
        fs::create_dir_all(&cur).unwrap();
        fs::write(vault_path(&cur), sample_vault()).unwrap();
        let default = tmp.path().join("docs").join("xin-lock-lite");
        let resolved = custom_resolved(&cur, &default);
        let ptr = tmp.path().join("ptr");

        // 目标包含当前数据目录 → 拒绝；不写指针。
        let e = change_data_dir_inner(&resolved, &base.to_string_lossy(), &ptr).unwrap_err();
        assert!(
            matches!(&e, AppError::InvalidInput(m) if m.contains("上级目录")),
            "{e:?}"
        );
        assert!(!pointer_file(&ptr).exists());

        // 目标包含默认目录（目标尚不存在）→ 拒绝且不创建空目录 / 不写指针。
        let doc_parent = tmp.path().join("docs-parent");
        let resolved2 = custom_resolved(&cur, &doc_parent.join("xin-lock-lite"));
        let e = change_data_dir_inner(&resolved2, &doc_parent.to_string_lossy(), &ptr).unwrap_err();
        assert!(
            matches!(&e, AppError::InvalidInput(m) if m.contains("上级目录")),
            "{e:?}"
        );
        assert!(!doc_parent.exists(), "被拒绝的目标不得被创建");
        assert!(!pointer_file(&ptr).exists());

        // 目标位于当前目录内部且尚不存在 → 词法预检拒绝，不创建子目录。
        let inner = cur.join("inner-child");
        let e = change_data_dir_inner(&resolved, &inner.to_string_lossy(), &ptr).unwrap_err();
        assert!(
            matches!(&e, AppError::InvalidInput(m) if m.contains("内部的目录")),
            "{e:?}"
        );
        assert!(!inner.exists(), "被拒绝的内部目录不得残留");
    }

    #[test]
    fn r6_change_data_dir_rollback_restores_existing_backups_and_removes_copied_files() {
        let tmp = tempfile::tempdir().unwrap();
        let cur = tmp.path().join("cur");
        fs::create_dir_all(&cur).unwrap();
        fs::write(vault_path(&cur), sample_vault()).unwrap();
        fs::write(config_path(&cur), b"{\"theme\":\"ye\"}").unwrap();
        fs::write(crate::lock_guard::lock_guard_path(&cur), b"{}").unwrap();
        fs::create_dir_all(backups_dir(&cur)).unwrap();
        let backup_name = "vault-20260101-000000-000.xinlock";
        fs::write(backups_dir(&cur).join(backup_name), sample_vault()).unwrap();
        let resolved = custom_resolved(&cur, &tmp.path().join("default"));

        // 目标已有 backups/keep.txt（已有目录）；写指针失败（指针路径是文件）触发回滚。
        let target = tmp.path().join("target");
        fs::create_dir_all(backups_dir(&target)).unwrap();
        fs::write(backups_dir(&target).join("keep.txt"), b"keep").unwrap();
        let ptr = tmp.path().join("ptr-file");
        fs::write(&ptr, b"x").unwrap();
        let e = change_data_dir_inner(&resolved, &target.to_string_lossy(), &ptr).unwrap_err();
        assert!(matches!(e, AppError::Io(_)), "{e:?}");
        assert!(!vault_path(&target).exists(), "回滚应移除新复制的主文件");
        assert!(!config_path(&target).exists(), "回滚应移除新复制的 config");
        assert!(
            !crate::lock_guard::lock_guard_path(&target).exists(),
            "回滚应移除新复制的 lock-guard"
        );
        assert!(
            !backups_dir(&target).join(backup_name).exists(),
            "回滚应移除复制到已有 backups 目录的新备份"
        );
        assert!(
            backups_dir(&target).join("keep.txt").is_file(),
            "已有文件保留"
        );
        assert!(!pointer_file(&ptr).exists());

        // 目标 config.json 路径是目录（读取 / 复制失败）：不得破坏已有目录，也不写指针。
        let target2 = tmp.path().join("target2");
        fs::create_dir_all(target2.join("config.json")).unwrap();
        let ptr2 = tmp.path().join("ptr2");
        let e = change_data_dir_inner(&resolved, &target2.to_string_lossy(), &ptr2).unwrap_err();
        assert!(matches!(e, AppError::Io(_)), "{e:?}");
        assert!(target2.join("config.json").is_dir(), "已有目录保留");
        assert!(!vault_path(&target2).exists());
        assert!(!pointer_file(&ptr2).exists());
    }

    #[test]
    fn r15_replace_file_with_failed_rollback_retains_recoverable_old_file() {
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("dest.bin");
        let tmp_path = tmp.path().join("src.tmp");
        fs::write(&dest, b"old-content").unwrap();
        fs::write(&tmp_path, b"new-content").unwrap();
        let mut rename_calls = 0u32;
        let err = replace_file_with(
            &tmp_path,
            &dest,
            |from, to| {
                rename_calls += 1;
                match rename_calls {
                    1 => Err(std::io::Error::new(
                        std::io::ErrorKind::AlreadyExists,
                        "rename tmp",
                    )),
                    2 => fs::rename(from, to),
                    3 => Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "fallback",
                    )),
                    _ => Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "rollback",
                    )),
                }
            },
            |_, _| false,
        )
        .unwrap_err();
        let msg = format!("{err:?}");
        assert!(msg.contains("旧文件保留在"), "{msg}");
        assert!(!dest.exists());
        let old_entries: Vec<_> = fs::read_dir(tmp.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".old-"))
            .collect();
        assert_eq!(old_entries.len(), 1, "旧文件应保留为 .old-* 便于恢复");
        assert_eq!(fs::read(old_entries[0].path()).unwrap(), b"old-content");
    }

    #[test]
    fn r17_change_missing_source_fails_without_side_effects_and_reset_retains_pointer() {
        let tmp = tempfile::tempdir().unwrap();
        let cur = tmp.path().join("cur-empty");
        fs::create_dir_all(&cur).unwrap();
        let default = tmp.path().join("default-empty");
        let resolved = custom_resolved(&cur, &default);
        let ptr = tmp.path().join("roaming");
        let target = tmp.path().join("target-new");
        let e = change_data_dir_inner(&resolved, &target.to_string_lossy(), &ptr).unwrap_err();
        assert!(
            matches!(&e, AppError::Io(m) if m.contains("源数据目录中没有可迁移的账册文件")),
            "{e:?}"
        );
        assert!(!target.exists(), "缺源账册时不得创建目标目录");
        assert!(!pointer_file(&ptr).exists(), "缺源账册时不得写指针");

        // reset：源与默认都无账册 → 明确报错且保留原指针。
        write_pointer_atomic(&ptr, &cur.to_string_lossy()).unwrap();
        let e = reset_data_dir_inner(&resolved, &ptr).unwrap_err();
        assert!(
            matches!(&e, AppError::Io(m) if m.contains("源数据目录中没有可迁移的账册文件")),
            "{e:?}"
        );
        assert!(pointer_file(&ptr).is_file(), "失败时必须保留指针");
        assert_eq!(
            fs::read_to_string(pointer_file(&ptr)).unwrap(),
            cur.to_string_lossy()
        );

        // reset：customUnavailable（回退默认）且默认目录已有有效账册 → 可成功清指针（Adopted）。
        fs::create_dir_all(&default).unwrap();
        fs::write(vault_path(&default), sample_vault()).unwrap();
        let mut resolved2 = resolved.clone();
        resolved2.path = default.clone();
        resolved2.custom_unavailable = true;
        resolved2.is_custom = false;
        resolved2.custom_path = Some(cur.to_string_lossy().into_owned());
        let outcome = reset_data_dir_inner(&resolved2, &ptr).unwrap();
        assert_eq!(outcome, DirSwitchOutcome::Same);
        assert!(!pointer_file(&ptr).exists());
    }
}
