//! 应用状态（`AppState`）+ Tauri commands 薄封装。
//!
//! 所有核心逻辑在 `AppState` 方法内以纯 Rust 实现，单测直接调用方法（可注入低 Argon2 参数）；
//! `#[tauri::command]` 只负责参数解包（密码 / 恢复密钥立即包进 `Zeroizing`）与状态注入。
//! 命令名、参数名（JS 侧 camelCase）、返回 JSON 与错误码见 bridge 模块。

use crate::config::{self, Config, ConfigLoadResult};
use crate::crypto::{self, KdfSpec};
use crate::error::AppError;
use crate::lock::DataDirLock;
use crate::lock_guard;
use crate::session::Session;
use crate::storage::{self, BackupInfo, DirSwitchOutcome, ResolvedDataDir, VaultStatus};
use crate::vault::{self, BuiltVault, Unlocked, VaultDoc};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use tauri::State;
use zeroize::Zeroizing;

// ---------------------------------------------------------------------------
// 返回 / 入参数据结构（JSON 契约）
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KdfInfo {
    pub alg: String,
    pub m_kib: u32,
    pub t: u32,
    pub p: u32,
    /// 仅当本次参数来自本机实时校准时有值：是否落在 0.3–0.8 s 目标区间
    /// （`false` = 已回退并在校准结果中标记）；测试 / 显式注入参数时为 `null`。
    pub in_range: Option<bool>,
}

impl KdfInfo {
    pub fn from_spec(spec: KdfSpec, in_range: Option<bool>) -> Self {
        Self {
            alg: vault::PASSWORD_KDF.to_string(),
            m_kib: spec.m_kib,
            t: spec.t,
            p: spec.p,
            in_range,
        }
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CreateResult {
    pub doc: VaultDoc,
    /// 仅当 `withRecovery == true` 时返回（一次性展示，后端不保存明文）。
    pub recovery_key: Option<String>,
    pub kdf: KdfInfo,
}

// Debug 不暴露明文 doc / 恢复密钥。
impl fmt::Debug for CreateResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateResult")
            .field("doc", &"<redacted>")
            .field(
                "recovery_key",
                &self.recovery_key.as_ref().map(|_| "<redacted>"),
            )
            .field("kdf", &self.kdf)
            .finish()
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UnlockResult {
    pub doc: VaultDoc,
    pub has_recovery: bool,
    pub generation: u64,
    pub vault_id: String,
}

impl fmt::Debug for UnlockResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UnlockResult")
            .field("doc", &"<redacted>")
            .field("has_recovery", &self.has_recovery)
            .field("generation", &self.generation)
            .field("vault_id", &self.vault_id)
            .finish()
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryStepResult {
    pub doc: VaultDoc,
    pub has_recovery: bool,
    pub generation: u64,
}

impl fmt::Debug for RecoveryStepResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RecoveryStepResult")
            .field("doc", &"<redacted>")
            .field("has_recovery", &self.has_recovery)
            .field("generation", &self.generation)
            .finish()
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RotationResult {
    pub doc: VaultDoc,
    /// 新恢复密钥（一次性；旧恢复密钥对当前文件立即失效）。
    pub new_recovery_key: String,
    pub generation: u64,
    pub kdf: KdfInfo,
}

impl fmt::Debug for RotationResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RotationResult")
            .field("doc", &"<redacted>")
            .field("new_recovery_key", &"<redacted>")
            .field("generation", &self.generation)
            .field("kdf", &self.kdf)
            .finish()
    }
}

/// 恢复密钥轮换 prepare 返回（`generate_recovery_key` / `regenerate_recovery_key`）。
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryPrepareResult {
    /// 传给 `commit_recovery_rotation` / `cancel_recovery_rotation` 的一次性轮换 id（32 位 hex）。
    pub rotation_id: String,
    /// 新恢复密钥（尚未生效；仅 commit 成功后替换旧密钥，取消 / 过期 / 失效后旧密钥仍有效）。
    pub new_recovery_key: String,
    pub has_recovery: bool,
    pub kdf: KdfInfo,
}

impl fmt::Debug for RecoveryPrepareResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RecoveryPrepareResult")
            .field("rotation_id", &self.rotation_id)
            .field("new_recovery_key", &"<redacted>")
            .field("has_recovery", &self.has_recovery)
            .field("kdf", &self.kdf)
            .finish()
    }
}

/// 恢复密钥轮换 commit 返回。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommitRecoveryResult {
    pub generation: u64,
    pub has_recovery: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SaveResult {
    pub updated_at: String,
    pub generation: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DataDirInfo {
    pub path: String,
    pub is_custom: bool,
    pub default_path: String,
    pub custom_unavailable: bool,
    pub custom_path: Option<String>,
    /// 全新环境首次启动（前端据此弹出「选择数据目录」模态）。
    pub first_run: bool,
}

/// `confirm_first_run_data_dir` 返回：`{ "mode": "default" | "custom" | "adopted" }`。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct FirstRunDirResult {
    pub mode: String,
}

/// `change_data_dir` / `reset_data_dir` 返回：`{ "mode": "same" | "adopted" | "migrated" }`。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct DirSwitchResult {
    pub mode: String,
}

/// `restore_backup` 凭据：`{ "kind": "password" | "recovery", "value": "..." }`。
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Credential {
    Password { value: String },
    Recovery { value: String },
}

impl fmt::Debug for Credential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Credential::Password { .. } => f.write_str("Credential::Password(<redacted>)"),
            Credential::Recovery { .. } => f.write_str("Credential::Recovery(<redacted>)"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CredentialKind {
    Password,
    Recovery,
}

// ---------------------------------------------------------------------------
// AppState
// ---------------------------------------------------------------------------

/// 恢复密钥轮换 pending 有效期（prepare 到 commit 之间）。
const RECOVERY_ROTATION_TTL: time::Duration = time::Duration::minutes(10);

/// prepare 后待 commit 的轮换状态（仅内存；敏感字段随 `Zeroizing` 在 drop 时清零）。
struct PendingRotation {
    rotation_id: String,
    /// 仅用于在取消 / 过期 / 失效 / 进程退出时清零明文密钥。
    #[allow(dead_code)]
    new_recovery_key: Zeroizing<String>,
    /// commit 时要原子写入主文件的新容器字节（由 prepare 计算，未落盘）。
    file_bytes: Vec<u8>,
    new_dek: Zeroizing<[u8; 32]>,
    new_doc: VaultDoc,
    base_generation: u64,
    base_vault_id: String,
    base_file_sha256: [u8; 32],
    base_doc_fingerprint: [u8; 32],
    created_at: time::OffsetDateTime,
}

/// 锁屏 guard 状态（`get_lock_state` 返回；不跑 KDF）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct LockGuardState {
    pub fails: u64,
    /// 已设恢复密钥且 fails >= 10 → 停用主密码解锁（无期限，只能恢复密钥重置）。
    pub locked: bool,
    /// 冷却剩余秒数（向上取整；停用 / 到期 / 无冷却为 0）。
    pub retry_after_sec: u64,
    pub has_recovery: bool,
    /// 本次失败档位设定的冷却秒数（0 / 15 / 30 / 60 / 120 / 300）；用于展示 / 测试。
    pub cooldown_sec: u64,
    /// 冷却绝对截止时间（epoch ms）；无冷却为 0。
    pub cooldown_until_ms: u64,
}

fn path_string(path: &Path) -> String {
    storage::strip_verbatim(path.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

pub struct AppState {
    /// `Mutex` 以支持首次选择时原地切换（不重启）。
    dir: Mutex<ResolvedDataDir>,
    session: Mutex<Option<Session>>,
    pending_rotation: Mutex<Option<PendingRotation>>,
    /// 数据目录锁句柄：随 AppState 存活，进程退出 / drop 时释放。
    _lock: Mutex<Option<DataDirLock>>,
    /// 串行化 `unlock_password` 的「读 header/guard → 判停用/冷却 → KDF → 写 guard」，
    /// 避免并发错误尝试丢失计数。持有期间不获取 `session` 锁（避免与 reset/restore 死锁）。
    lock_guard_mutex: Mutex<()>,
    /// 串行化整次主密码解锁（预检 → KDF → 记账），避免并发错误尝试在冷却产生前都跑 KDF；
    /// 独立于 session/guard 锁，且始终最先获取，不与 session → lock_guard_mutex 顺序成环。
    unlock_gate: Mutex<()>,
    /// 可注入时钟（epoch ms；测试控制回拨 / 前拨）。
    clock: Mutex<Box<dyn Fn() -> u64 + Send + Sync>>,
    /// `unlock_password` 实际进入 Argon2id 校验的次数（停用 / 冷却 / 空密码不增加）。
    kdf_calls: AtomicU64,
}

impl AppState {
    /// 测试 / 无锁构造（不获取 `data.lock`）。
    pub fn new(data_dir: PathBuf) -> Self {
        let dir = ResolvedDataDir {
            path: data_dir.clone(),
            is_custom: false,
            default_path: data_dir,
            custom_unavailable: false,
            custom_path: None,
            first_run: false,
        };
        Self {
            dir: Mutex::new(dir),
            session: Mutex::new(None),
            pending_rotation: Mutex::new(None),
            _lock: Mutex::new(None),
            lock_guard_mutex: Mutex::new(()),
            unlock_gate: Mutex::new(()),
            clock: Mutex::new(Box::new(lock_guard::now_epoch_ms)),
            kdf_calls: AtomicU64::new(0),
        }
    }

    /// 生产构造：非 first_run 时确保目录存在并获取独占 `data.lock`（第二实例 → `AlreadyLocked`）；
    /// first_run 时**不创建默认目录、不拿锁**（等 `confirm_first_run_data_dir` 再建 / 拿锁）。
    pub fn init(resolved: ResolvedDataDir) -> Result<Self, AppError> {
        let lock = if resolved.first_run {
            None
        } else {
            storage::ensure_data_dir(&resolved.path)?;
            Some(DataDirLock::acquire(&resolved.path)?)
        };
        Ok(Self {
            dir: Mutex::new(resolved),
            session: Mutex::new(None),
            pending_rotation: Mutex::new(None),
            _lock: Mutex::new(lock),
            lock_guard_mutex: Mutex::new(()),
            unlock_gate: Mutex::new(()),
            clock: Mutex::new(Box::new(lock_guard::now_epoch_ms)),
            kdf_calls: AtomicU64::new(0),
        })
    }

    fn dir_snapshot(&self) -> ResolvedDataDir {
        self.dir
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    pub fn data_dir(&self) -> PathBuf {
        self.dir_snapshot().path
    }

    /// 首次启动尚未确认数据目录前，禁止创建 / 解锁账册（仅防御；正常流程先走
    /// `confirm_first_run_data_dir`）。返回明确错误而不是在未建目录上误判。
    fn ensure_dir_ready(&self) -> Result<(), AppError> {
        if self.dir_snapshot().first_run {
            return Err(AppError::InvalidInput(
                "尚未确认数据目录，请先选择数据目录".to_string(),
            ));
        }
        Ok(())
    }

    fn lock_session(&self) -> MutexGuard<'_, Option<Session>> {
        self.session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_pending_rotation(&self) -> MutexGuard<'_, Option<PendingRotation>> {
        self.pending_rotation
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 丢弃待确认的恢复密钥轮换（pending 内敏感字段随 `Zeroizing` 清零）。
    fn clear_pending_rotation(&self) {
        let mut guard = self.lock_pending_rotation();
        drop(guard.take());
    }

    fn lock_guard_mutex(&self) -> MutexGuard<'_, ()> {
        self.lock_guard_mutex
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 共用 guard 判定：停用（已设恢复密钥且 ≥10 次）优先，其次冷却。
    fn guard_reject(
        prev: &lock_guard::LockGuard,
        has_recovery: bool,
        now_ms: u64,
    ) -> Result<(), AppError> {
        if prev.is_locked(has_recovery) {
            return Err(AppError::PasswordLocked);
        }
        let retry = prev.retry_after_sec(now_ms);
        if retry > 0 {
            return Err(AppError::TooManyAttempts {
                retry_after_sec: retry,
            });
        }
        Ok(())
    }

    /// 共用失败记账：`prev` 为持 `lock_guard_mutex` 时读到的最新 guard。
    /// 写 guard 失败只记 stderr，不阻断按原规则返回错误。
    fn record_guard_failure(
        &self,
        data_dir: &Path,
        prev: &lock_guard::LockGuard,
        guard_vault_id: &str,
        has_recovery: bool,
        now_ms: u64,
    ) -> AppError {
        let next = lock_guard::next_failure(prev, guard_vault_id, now_ms);
        if let Err(e) = lock_guard::save(data_dir, &next) {
            eprintln!("lock-guard write failed: {e}");
        }
        if next.is_locked(has_recovery) {
            AppError::PasswordLocked
        } else {
            let retry = next.retry_after_sec(now_ms);
            if retry > 0 {
                AppError::TooManyAttempts {
                    retry_after_sec: retry,
                }
            } else {
                AppError::WrongPassword
            }
        }
    }

    /// restore_backup 密码分支的 guard 归属：优先当前主账册 header 的 vault_id
    /// （同 vault 即正常情况；跨 vault 备份时保留当前主账册的失败计数/冷却，避免被覆盖清零），
    /// 当前主账册 header 不可读（损坏）时退回备份 header 的 vault_id。
    fn restore_guard_owner(&self, dir: &ResolvedDataDir, backup_vault_id: &str) -> String {
        storage::read_header_from_file(&storage::vault_path(&dir.path))
            .map(|h| h.vault_id)
            .unwrap_or_else(|_| backup_vault_id.to_string())
    }

    /// 注入测试时钟（返回 epoch 毫秒的闭包）。
    pub fn set_clock_for_tests<F>(&self, clock: F)
    where
        F: Fn() -> u64 + Send + Sync + 'static,
    {
        *self
            .clock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Box::new(clock);
    }

    fn clock_now_ms(&self) -> u64 {
        (self
            .clock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()))()
    }

    /// unlock_password 实际进入 KDF 校验的次数（测试断言停用 / 冷却不跑 KDF）。
    pub fn kdf_call_count(&self) -> u64 {
        self.kdf_calls.load(Ordering::SeqCst)
    }

    /// 清除 guard（删除文件，忽略 NotFound）；失败只在 stderr 记一行，不阻断调用方。
    fn clear_lock_guard_best_effort(&self) {
        let dir = self.dir_snapshot();
        let _serial = self.lock_guard_mutex();
        if let Err(e) = lock_guard::clear(&dir.path) {
            eprintln!("lock-guard clear failed: {e}");
        }
    }

    /// 读取当前账册的锁屏 guard 状态（不跑 KDF；无账册 / 首次未确认目录 / header 损坏 → 全 0）。
    pub fn get_lock_state(&self) -> LockGuardState {
        let dir = self.dir_snapshot();
        if dir.first_run {
            return LockGuardState::default();
        }
        let _serial = self.lock_guard_mutex();
        let path = storage::vault_path(&dir.path);
        let header = match storage::read_header_from_file(&path) {
            Ok(header) => header,
            Err(_) => return LockGuardState::default(),
        };
        let has_recovery = header.has_recovery();
        let guard = lock_guard::load(&dir.path, &header.vault_id);
        let now_ms = self.clock_now_ms();
        let locked = guard.is_locked(has_recovery);
        LockGuardState {
            fails: guard.fails,
            locked,
            retry_after_sec: if locked {
                0
            } else {
                guard.retry_after_sec(now_ms)
            },
            has_recovery,
            cooldown_sec: guard.cooldown_sec,
            cooldown_until_ms: guard.cooldown_until_ms,
        }
    }

    fn read_vault_bytes(&self) -> Result<Vec<u8>, AppError> {
        let path = storage::vault_path(&self.dir_snapshot().path);
        match std::fs::read(&path) {
            Ok(bytes) => Ok(bytes),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Err(AppError::NotFound),
            Err(e) => Err(storage::io_err(e)),
        }
    }

    /// 返回 `(参数, 是否来自实时校准且在目标区间)`；测试注入低参数时不重新校准。
    fn resolve_kdf(
        &self,
        kdf_override: Option<KdfSpec>,
    ) -> Result<(KdfSpec, Option<bool>), AppError> {
        match kdf_override {
            Some(spec) => {
                crypto::validate_kdf_spec(spec)?;
                Ok((spec, None))
            }
            None => {
                let result = crypto::calibrate_argon2id()?;
                Ok((result.selected, Some(result.in_range)))
            }
        }
    }

    fn install_session_into(
        session_guard: &mut Option<Session>,
        unlocked: Unlocked,
    ) -> UnlockResult {
        let has_recovery = unlocked.header.has_recovery();
        let generation = unlocked.header.generation;
        let vault_id = unlocked.header.vault_id.clone();
        let Unlocked {
            header: _,
            doc,
            dek,
        } = unlocked;
        let result = UnlockResult {
            doc: doc.clone(),
            has_recovery,
            generation,
            vault_id: vault_id.clone(),
        };
        *session_guard = Some(Session::new(dek, vault_id, generation, has_recovery, doc));
        result
    }

    // ---- 状态 / 数据目录 ----

    pub fn vault_status(&self) -> Result<VaultStatus, AppError> {
        let dir = self.dir_snapshot();
        Ok(storage::vault_status(&dir.path))
    }

    pub fn get_data_dir_info(&self) -> DataDirInfo {
        let dir = self.dir_snapshot();
        DataDirInfo {
            path: path_string(&dir.path),
            is_custom: dir.is_custom,
            default_path: path_string(&dir.default_path),
            custom_unavailable: dir.custom_unavailable,
            custom_path: dir.custom_path.clone(),
            first_run: dir.first_run,
        }
    }

    // ---- 账册生命周期 ----

    /// 创建账册（generation 初始 1）。目标文件已存在 → `VaultExists`。
    /// KDF 校准与构建在锁外；持 session 锁复核 `exists` 后写盘并安装会话，
    /// 并发创建最多一个成功，另一个返回 `VaultExists`。
    pub fn create_vault(
        &self,
        password: &str,
        with_recovery: bool,
        kdf_override: Option<KdfSpec>,
    ) -> Result<CreateResult, AppError> {
        self.ensure_dir_ready()?;
        let dir = self.dir_snapshot();
        if storage::vault_path(&dir.path).exists() {
            return Err(AppError::VaultExists);
        }
        if password.is_empty() {
            return Err(AppError::InvalidInput("主密码不能为空".to_string()));
        }
        let (spec, in_range) = self.resolve_kdf(kdf_override)?;
        let now = vault::now_rfc3339();
        let built = vault::build_vault(
            vault::new_vault_id(),
            1,
            now.clone(),
            now,
            VaultDoc::empty(""),
            password.as_bytes(),
            spec,
            with_recovery,
        )?;
        let BuiltVault {
            bytes,
            header,
            doc,
            dek,
            recovery_key,
        } = built;
        // 锁顺序 session → lock_guard_mutex；重入复核目标文件防止并发创建覆盖。
        {
            let mut session_guard = self.lock_session();
            if storage::vault_path(&dir.path).exists() {
                return Err(AppError::VaultExists);
            }
            storage::save_vault_bytes(&dir.path, &bytes)?;
            let generation = header.generation;
            let has_recovery = header.has_recovery();
            let vault_id = header.vault_id.clone();
            *session_guard = Some(Session::new(
                dek,
                vault_id,
                generation,
                has_recovery,
                doc.clone(),
            ));
        }
        self.clear_pending_rotation();
        // 新账册创建成功 → 清除 guard（新 vault_id 从 0 开始）。
        self.clear_lock_guard_best_effort();
        Ok(CreateResult {
            doc,
            recovery_key,
            kdf: KdfInfo::from_spec(spec, in_range),
        })
    }

    /// 主密码解锁（锁屏防爆破）。
    /// 先在 `lock_guard_mutex` 内预检停用 / 冷却 / 空密码（不跑 KDF），随后在锁外执行 Argon2id，
    /// 最后按 session → lock_guard_mutex 的固定顺序复核 guard / 文件版本、记账或安装会话。
    /// 第 10 次（已设恢复密钥）起 `PASSWORD_LOCKED`；冷却中 `TOO_MANY_ATTEMPTS{retryAfterSec}`。
    pub fn unlock_password(&self, password: &str) -> Result<UnlockResult, AppError> {
        self.ensure_dir_ready()?;
        let _gate = self
            .unlock_gate
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let dir = self.dir_snapshot();
        let path = storage::vault_path(&dir.path);
        if !path.exists() {
            return Err(AppError::NotFound);
        }
        // 预检只持 guard 锁（不会再取 session 锁，不违反锁顺序）：停用 / 冷却 / 空密码不跑 KDF。
        let (vault_id, generation, has_recovery) = {
            let _serial = self.lock_guard_mutex();
            let header = storage::read_header_from_file(&path)?;
            let vault_id = header.vault_id.clone();
            let has_recovery = header.has_recovery();
            let prev = lock_guard::load(&dir.path, &vault_id);
            let now_ms = self.clock_now_ms();
            Self::guard_reject(&prev, has_recovery, now_ms)?;
            // 空密码提交：不计数、不跑 KDF（前端同时拦截，不发请求）。
            if password.is_empty() {
                return Err(AppError::WrongPassword);
            }
            (vault_id, header.generation, has_recovery)
        };
        // Argon2id 在锁外执行；期间若文件被其它操作替换，在下方持 session 锁复核。
        let parsed = vault::parse_container_owned(self.read_vault_bytes()?)?;

        if parsed.header.vault_id != vault_id || parsed.header.generation != generation {
            return Err(AppError::Io("账册文件已变化，请重新解锁".to_string()));
        }
        self.kdf_calls.fetch_add(1, Ordering::SeqCst);
        let outcome = parsed.unlock_password(password.as_bytes());
        // 锁顺序统一为 session → lock_guard_mutex（与 reset_with_recovery / restore_backup / create_vault 一致）。
        let mut session_guard = self.lock_session();
        let result = {
            let _serial = self.lock_guard_mutex();
            let current = storage::read_header_from_file(&path)?;
            if current.vault_id != vault_id || current.generation != generation {
                return Err(AppError::Io("账册文件已变化，请重新解锁".to_string()));
            }
            let prev = lock_guard::load(&dir.path, &vault_id);
            let now_ms = self.clock_now_ms();
            Self::guard_reject(&prev, has_recovery, now_ms)?;
            match outcome {
                Ok(unlocked) => {
                    if let Err(e) = lock_guard::clear(&dir.path) {
                        eprintln!("lock-guard clear failed: {e}");
                    }
                    Some(Self::install_session_into(&mut session_guard, unlocked))
                }
                Err(AppError::WrongPassword) => {
                    return Err(self.record_guard_failure(
                        &dir.path,
                        &prev,
                        &vault_id,
                        has_recovery,
                        now_ms,
                    ));
                }
                Err(e) => return Err(e),
            }
        };
        result.ok_or_else(|| AppError::Io("内部错误：解锁结果缺失".to_string()))
    }

    /// 恢复流程 step1：验证恢复密钥并解出文档，**不改文件、不建立会话**（前端随后调 `reset_with_recovery`）。
    pub fn unlock_recovery(&self, recovery_key: &str) -> Result<RecoveryStepResult, AppError> {
        self.ensure_dir_ready()?;
        let parsed = vault::parse_container_owned(self.read_vault_bytes()?)?;

        let unlocked = parsed.unlock_recovery(recovery_key)?;
        let has_recovery = unlocked.header.has_recovery();
        let generation = unlocked.header.generation;
        Ok(RecoveryStepResult {
            doc: unlocked.doc,
            has_recovery,
            generation,
        })
    }

    /// 调用方持有会话锁（`&mut MutexGuard`）穿过整个「生成 → 写盘 → 切换会话」，
    /// 与 `save_vault` / `restore_backup` / `commit_recovery_rotation` 串行。
    /// KDF 校准参数由调用方在会话锁外解析后传入，本函数只做提交阶段（写盘 / 切换会话）。
    fn commit_rotation_locked(
        &self,
        session_guard: &mut MutexGuard<'_, Option<Session>>,
        unlocked: Unlocked,
        new_password: &str,
        spec: KdfSpec,
        in_range: Option<bool>,
    ) -> Result<RotationResult, AppError> {
        if new_password.is_empty() {
            return Err(AppError::InvalidInput("主密码不能为空".to_string()));
        }
        let now = vault::now_rfc3339();
        let Unlocked {
            header: old_header,
            doc: old_doc,
            dek: _old_dek,
        } = unlocked;
        let new_generation = old_header
            .generation
            .checked_add(1)
            .ok_or(AppError::CorruptFile)?;
        let built = vault::build_vault(
            old_header.vault_id.clone(),
            new_generation,
            old_header.created_at.clone(),
            now,
            old_doc,
            new_password.as_bytes(),
            spec,
            true,
        )?;
        // 写入是原子的：中途失败，旧文件仍可用旧凭据打开。
        storage::save_vault_bytes(&self.dir_snapshot().path, &built.bytes)?;
        let BuiltVault {
            bytes: _,
            header,
            doc,
            dek,
            recovery_key,
        } = built;
        let new_recovery_key =
            recovery_key.ok_or_else(|| AppError::Io("内部错误：未生成恢复密钥".to_string()))?;
        let generation = header.generation;
        let has_recovery = header.has_recovery();
        let vault_id = header.vault_id.clone();
        **session_guard = Some(Session::new(
            dek,
            vault_id,
            generation,
            has_recovery,
            doc.clone(),
        ));
        self.clear_pending_rotation();
        Ok(RotationResult {
            doc,
            new_recovery_key,
            generation,
            kdf: KdfInfo::from_spec(spec, in_range),
        })
    }

    /// 恢复重置：旧恢复密钥解锁 → 新主密码 + 新恢复密钥 → 轮换 DEK → generation+1。
    pub fn reset_with_recovery(
        &self,
        recovery_key: &str,
        new_password: &str,
        kdf_override: Option<KdfSpec>,
    ) -> Result<RotationResult, AppError> {
        self.clear_pending_rotation();
        if new_password.is_empty() {
            return Err(AppError::InvalidInput("主密码不能为空".to_string()));
        }
        // KDF 校准在会话锁外执行；随后持锁完成校验 / 提交。
        let (spec, in_range) = self.resolve_kdf(kdf_override)?;
        // 整个轮换持有会话锁，与保存 / 恢复串行。
        let mut guard = self.lock_session();
        let parsed = vault::parse_container_owned(self.read_vault_bytes()?)?;

        let unlocked = parsed.unlock_recovery(recovery_key)?;
        let result =
            self.commit_rotation_locked(&mut guard, unlocked, new_password, spec, in_range)?;
        // 恢复重置成功 → 清除 guard（新主密码 / 计数从 0 开始）。
        self.clear_lock_guard_best_effort();
        Ok(result)
    }

    /// 重新生成恢复密钥 · 两阶段 Step 1（prepare）。
    /// 需已解锁会话（否则 `LOCKED`），验证当前主密码后计算新文件字节 / 新恢复密钥，
    /// **不落盘、不建备份、不改 generation、不切换会话 DEK**；待确认状态存内存（TTL 10 分钟）。
    pub fn regenerate_recovery_key(
        &self,
        password: &str,
        kdf_override: Option<KdfSpec>,
    ) -> Result<RecoveryPrepareResult, AppError> {
        self.prepare_recovery_rotation(password, kdf_override)
    }

    /// 未设恢复密钥时生成 · Step 1（与 `regenerate_recovery_key` 同一 prepare 流程）。
    pub fn generate_recovery_key(
        &self,
        password: &str,
        kdf_override: Option<KdfSpec>,
    ) -> Result<RecoveryPrepareResult, AppError> {
        self.prepare_recovery_rotation(password, kdf_override)
    }

    fn prepare_recovery_rotation(
        &self,
        password: &str,
        kdf_override: Option<KdfSpec>,
    ) -> Result<RecoveryPrepareResult, AppError> {
        // 新 prepare 先丢弃旧 pending（无论本次是否成功）。
        self.clear_pending_rotation();

        let (doc, generation, vault_id) = {
            let guard = self.lock_session();
            let session = guard.as_ref().ok_or(AppError::Locked)?;
            (
                session.doc.clone(),
                session.generation,
                session.vault_id.clone(),
            )
        };
        let bytes = self.read_vault_bytes()?;
        let base_file_sha256 = sha256_bytes(&bytes);
        let parsed = vault::parse_container_owned(bytes)?;
        // 验证当前主密码；错误 → WRONG_PASSWORD（不产生 pending、不写盘）。
        let unlocked = parsed.unlock_password(password.as_bytes())?;
        if unlocked.header.vault_id != vault_id || unlocked.header.generation != generation {
            return Err(AppError::Io("账册文件已变化，请重新解锁".to_string()));
        }
        let base_doc_fingerprint = doc_fingerprint(&doc)?;
        let (spec, in_range) = self.resolve_kdf(kdf_override)?;
        let new_generation = generation.checked_add(1).ok_or(AppError::CorruptFile)?;
        let built = vault::build_vault(
            vault_id.clone(),
            new_generation,
            unlocked.header.created_at.clone(),
            vault::now_rfc3339(),
            doc,
            password.as_bytes(),
            spec,
            true,
        )?;
        let BuiltVault {
            bytes: file_bytes,
            doc: new_doc,
            dek: new_dek,
            recovery_key,
            ..
        } = built;
        let new_recovery_key =
            recovery_key.ok_or_else(|| AppError::Io("内部错误：未生成恢复密钥".to_string()))?;
        let rotation_id = hex::encode(crypto::random_bytes::<16>());
        let pending = PendingRotation {
            rotation_id: rotation_id.clone(),
            new_recovery_key: Zeroizing::new(new_recovery_key.clone()),
            file_bytes,
            new_dek,
            new_doc,
            base_generation: generation,
            base_vault_id: vault_id,
            base_file_sha256,
            base_doc_fingerprint,
            created_at: time::OffsetDateTime::now_utc(),
        };
        *self.lock_pending_rotation() = Some(pending);
        Ok(RecoveryPrepareResult {
            rotation_id,
            new_recovery_key,
            has_recovery: true,
            kdf: KdfInfo::from_spec(spec, in_range),
        })
    }

    /// 恢复密钥轮换 · 两阶段 Step 2（commit）：校验 rotationId / TTL / 会话 / 主文件与会话文档指纹后，
    /// 原子写入 prepare 生成的字节（旧主文件自动进备份）、切换会话到新 DEK / generation+1。
    /// 任何校验失败都会丢弃 pending 并返回 `ROTATION_NOT_FOUND` 或 `ROTATION_INVALID`。
    pub fn commit_recovery_rotation(
        &self,
        rotation_id: &str,
    ) -> Result<CommitRecoveryResult, AppError> {
        let pending = {
            let mut guard = self.lock_pending_rotation();
            guard.take()
        };
        let pending = match pending {
            Some(pending) if pending.rotation_id == rotation_id => pending,
            _ => return Err(AppError::RotationNotFound),
        };
        if time::OffsetDateTime::now_utc() - pending.created_at >= RECOVERY_ROTATION_TTL {
            // pending 在此 drop：恢复密钥 / 新 DEK 清零；再次 commit → ROTATION_NOT_FOUND。
            return Err(AppError::RotationInvalid);
        }
        let mut guard = self.lock_session();
        let base_vault_id = {
            let session = match guard.as_ref() {
                Some(session) => session,
                None => return Err(AppError::RotationNotFound),
            };
            if session.generation != pending.base_generation
                || session.vault_id != pending.base_vault_id
            {
                return Err(AppError::RotationInvalid);
            }
            let fp = doc_fingerprint(&session.doc).map_err(|_| AppError::RotationInvalid)?;
            if fp != pending.base_doc_fingerprint {
                return Err(AppError::RotationInvalid);
            }
            session.vault_id.clone()
        };
        let current_bytes = self
            .read_vault_bytes()
            .map_err(|_| AppError::RotationInvalid)?;
        if sha256_bytes(&current_bytes) != pending.base_file_sha256 {
            return Err(AppError::RotationInvalid);
        }
        let new_generation = pending
            .base_generation
            .checked_add(1)
            .ok_or(AppError::CorruptFile)?;
        storage::save_vault_bytes(&self.dir_snapshot().path, &pending.file_bytes)?;
        *guard = Some(Session::new(
            pending.new_dek,
            base_vault_id,
            new_generation,
            true,
            pending.new_doc,
        ));
        {
            let _serial = self.lock_guard_mutex();
            if let Err(e) = lock_guard::clear(&self.dir_snapshot().path) {
                eprintln!("lock-guard clear failed: {e}");
            }
        }
        drop(guard);
        Ok(CommitRecoveryResult {
            generation: new_generation,
            has_recovery: true,
        })
    }

    /// 恢复密钥轮换 · cancel：幂等；rotationId 匹配时丢弃 pending（敏感字段清零），不落盘、不改会话。
    pub fn cancel_recovery_rotation(&self, rotation_id: &str) -> Result<(), AppError> {
        let mut guard = self.lock_pending_rotation();
        if guard
            .as_ref()
            .is_some_and(|pending| pending.rotation_id == rotation_id)
        {
            drop(guard.take());
        }
        Ok(())
    }

    /// 修改主密码（P1，与重新生成恢复密钥合并为同一流程：轮换 DEK + 新恢复密钥）。
    /// 必须处于已解锁会话；复用 guard（停用 / 冷却拒绝、旧密码错计数、成功清除）；
    /// KDF 校准在会话锁外执行，仅提交阶段持 session → guard 锁。
    pub fn change_password(
        &self,
        old_password: &str,
        new_password: &str,
        kdf_override: Option<KdfSpec>,
    ) -> Result<RotationResult, AppError> {
        self.clear_pending_rotation();
        if new_password.is_empty() {
            return Err(AppError::InvalidInput("主密码不能为空".to_string()));
        }
        // 要求已解锁会话（先短持锁取快照，校准在锁外）。
        let (session_vault_id, session_generation) = {
            let g = self.lock_session();
            let session = g.as_ref().ok_or(AppError::Locked)?;
            (session.vault_id.clone(), session.generation)
        };
        let (spec, in_range) = self.resolve_kdf(kdf_override)?;
        // 整个校验 / 提交持有会话锁；锁顺序 session → lock_guard_mutex。
        let mut guard = self.lock_session();
        {
            let session = guard.as_ref().ok_or(AppError::Locked)?;
            if session.vault_id != session_vault_id || session.generation != session_generation {
                return Err(AppError::Io("账册文件已变化，请重新解锁".to_string()));
            }
        }
        let _serial = self.lock_guard_mutex();
        let dir = self.dir_snapshot();
        let path = storage::vault_path(&dir.path);
        if !path.exists() {
            return Err(AppError::NotFound);
        }
        let header = storage::read_header_from_file(&path)?;
        let guard_owner = header.vault_id.clone();
        let has_recovery = header.has_recovery();
        let prev = lock_guard::load(&dir.path, &guard_owner);
        let now_ms = self.clock_now_ms();
        Self::guard_reject(&prev, has_recovery, now_ms)?;
        let parsed = vault::parse_container_owned(self.read_vault_bytes()?)?;

        let unlocked = match parsed.unlock_password(old_password.as_bytes()) {
            Ok(u) => u,
            Err(AppError::WrongPassword) => {
                return Err(self.record_guard_failure(
                    &dir.path,
                    &prev,
                    &guard_owner,
                    has_recovery,
                    now_ms,
                ));
            }
            Err(e) => return Err(e),
        };
        if unlocked.header.vault_id != session_vault_id
            || unlocked.header.generation != session_generation
        {
            return Err(AppError::Io("账册文件已变化，请重新解锁".to_string()));
        }
        let result =
            self.commit_rotation_locked(&mut guard, unlocked, new_password, spec, in_range)?;
        if let Err(e) = lock_guard::clear(&dir.path) {
            eprintln!("lock-guard clear failed: {e}");
        }
        Ok(result)
    }

    /// 保存文档（需已解锁会话）：重加密 payload（新随机 nonce，沿用 DEK / generation / slots）→ 原子写 + 备份。
    pub fn save_vault(&self, mut doc: VaultDoc) -> Result<SaveResult, AppError> {
        let mut guard = self.lock_session();
        let session = guard.as_mut().ok_or(AppError::Locked)?;
        let parsed = vault::parse_container_owned(self.read_vault_bytes()?)?;

        if parsed.header.vault_id != session.vault_id
            || parsed.header.generation != session.generation
        {
            return Err(AppError::Io("账册文件已变化，请重新解锁".to_string()));
        }
        let now = vault::now_rfc3339();
        let new_bytes = vault::reseal_payload(&parsed.header, session.dek(), &mut doc, &now)?;
        storage::save_vault_bytes_with_prev(
            &self.dir_snapshot().path,
            &new_bytes,
            Some(parsed.container_bytes()),
        )?;
        let generation = session.generation;
        session.set_doc(doc);
        self.clear_pending_rotation();
        drop(guard);
        Ok(SaveResult {
            updated_at: now,
            generation,
        })
    }

    /// 锁定：清空会话（DEK 随 `Zeroizing` drop 清零）并丢弃待确认的恢复密钥轮换。
    pub fn lock_vault(&self) {
        let mut guard = self.lock_session();
        *guard = None;
        self.clear_pending_rotation();
    }

    pub fn list_backups(&self) -> Result<Vec<BackupInfo>, AppError> {
        let dir = self.dir_snapshot();
        storage::list_backups(&dir.path)
    }

    /// 从备份恢复：按**该备份自己的** header / slots 验凭据并解密 payload，成功后才替换主文件；
    /// 替换前把当前主文件复制一份到 `backups\` 留底。
    /// RV/密码分支复用 guard（停用 / 冷却 / 空密码不跑 KDF / 失败计数），恢复密钥分支不计数；
    /// 成功后不安装会话（清空现有会话），用户须用恢复后的凭据重新解锁；后续 save_vault 返回 `LOCKED`。
    pub fn restore_backup(
        &self,
        backup_name: &str,
        kind: CredentialKind,
        value: &str,
    ) -> Result<UnlockResult, AppError> {
        self.clear_pending_rotation();
        // 整个恢复流程（读备份 → 验凭据 → 留底 → 原子写主文件 → 清空会话）持有会话锁，
        // 与 save_vault / change_password / reset_with_recovery / commit_recovery_rotation / 数据目录切换串行。
        let mut guard = self.lock_session();
        let dir = self.dir_snapshot();
        let parsed = vault::parse_container_owned(storage::read_backup(&dir.path, backup_name)?)?;

        let unlocked = {
            // 锁顺序 session → lock_guard_mutex。
            let _serial = self.lock_guard_mutex();
            match kind {
                CredentialKind::Password => {
                    let guard_owner = self.restore_guard_owner(&dir, &parsed.header.vault_id);
                    let has_recovery = parsed.header.has_recovery();
                    let prev = lock_guard::load(&dir.path, &guard_owner);
                    let now_ms = self.clock_now_ms();
                    Self::guard_reject(&prev, has_recovery, now_ms)?;
                    // 空密码：不计数、不跑 KDF（与 unlock_password 一致）。
                    if value.is_empty() {
                        return Err(AppError::WrongPassword);
                    }
                    self.kdf_calls.fetch_add(1, Ordering::SeqCst);
                    match parsed.unlock_password(value.as_bytes()) {
                        Ok(u) => u,
                        Err(AppError::WrongPassword) => {
                            return Err(self.record_guard_failure(
                                &dir.path,
                                &prev,
                                &guard_owner,
                                has_recovery,
                                now_ms,
                            ));
                        }
                        Err(e) => return Err(e),
                    }
                }
                // 恢复密钥分支不计数（锁屏锁定后的逃生通道）。
                CredentialKind::Recovery => parsed.unlock_recovery(value)?,
            }
        };
        // 验签 + 解密全部成功后才动主文件。
        storage::ensure_data_dir(&dir.path)?;
        let leave_copy = if storage::vault_path(&dir.path).is_file() {
            storage::create_backup_of_main(&dir.path, time::OffsetDateTime::now_utc())?
        } else {
            None
        };
        // 写主文件后的 prune 保护本次留底路径（时钟回拨时也不删）。
        storage::write_main_atomic(&dir.path, parsed.container_bytes(), leave_copy.as_deref())?;
        let has_recovery = unlocked.header.has_recovery();
        let generation = unlocked.header.generation;
        let vault_id = unlocked.header.vault_id.clone();
        let Unlocked {
            header: _,
            doc,
            dek,
        } = unlocked;
        // 不安装解锁会话；旧会话（若有）一并清除，DEK 随 drop 清零。
        drop(dek);
        *guard = None;
        // 从备份恢复成功 → 清除 guard，计数从 0 开始。
        self.clear_lock_guard_best_effort();
        Ok(UnlockResult {
            doc,
            has_recovery,
            generation,
            vault_id,
        })
    }

    // ---- 配置 ----

    pub fn get_config(&self) -> ConfigLoadResult {
        let dir = self.dir_snapshot();
        config::load_config(&dir.path)
    }

    pub fn set_config(&self, config: Config) -> Result<ConfigLoadResult, AppError> {
        // 前端 set_config 只改设置项；磁盘最新 `window` 由 Rust 独占保留（见 config::save_config_preserving_window）。
        let dir = self.dir_snapshot();
        config::save_config_preserving_window(&dir.path, &config)
    }

    pub fn open_data_dir(&self) -> Result<(), AppError> {
        let dir = self.dir_snapshot();
        open_directory(&dir.path)
    }

    /// 首次选择确认 — 校验 / 建目录（`storage::prepare_first_run_dir`）→ 需要时拿新锁 →
    /// 写 / 清指针 → 原地切换 `dir` 与 `_lock`（不重启）。失败不留半成品（状态 / 指针均不变）。
    pub fn confirm_first_run_data_dir(
        &self,
        raw_path: Option<&str>,
        pointer_dir: &Path,
    ) -> Result<FirstRunDirResult, AppError> {
        let cur = self.dir_snapshot();
        let plan = storage::prepare_first_run_dir(&cur, raw_path)?;
        let has_lock = self
            ._lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_some();
        let need_lock = !has_lock || !storage::same_dir(&plan.resolved.path, &cur.path);
        let lock_existed_before = storage::lock_path(&plan.resolved.path).exists();
        let new_lock = if need_lock {
            match DataDirLock::acquire(&plan.resolved.path) {
                Ok(lock) => Some(lock),
                Err(e) => {
                    // 拿锁失败时不留下本次新建的目录 / 锁文件。
                    if !lock_existed_before {
                        let _ = std::fs::remove_file(storage::lock_path(&plan.resolved.path));
                    }
                    plan.cleanup_created();
                    return Err(e);
                }
            }
        } else {
            None
        };
        if let Err(e) = storage::apply_first_run_pointer(&cur, &plan, pointer_dir) {
            let acquired_new_lock = new_lock.is_some();
            drop(new_lock);
            // 写指针失败时撤销本次新建的锁文件与空目录 / backups 目录。
            if acquired_new_lock && !lock_existed_before {
                let _ = std::fs::remove_file(storage::lock_path(&plan.resolved.path));
            }
            plan.cleanup_created();
            return Err(e);
        }
        {
            let mut guard = self
                .dir
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = plan.resolved.clone();
        }
        if let Some(lock) = new_lock {
            let mut guard = self
                ._lock
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = Some(lock);
        }
        Ok(FirstRunDirResult {
            mode: plan.mode.as_str().to_string(),
        })
    }

    /// 持会话锁执行数据目录切换（与 save / restore / change_password 串行）。
    pub fn change_data_dir_locked(
        &self,
        path: &str,
        pointer_dir: &Path,
    ) -> Result<DirSwitchOutcome, AppError> {
        let _session_guard = self.lock_session();
        let cur = self.dir_snapshot();
        storage::change_data_dir_inner(&cur, path, pointer_dir)
    }

    /// 持会话锁执行恢复默认目录（与 save / restore / change_password 串行）。
    pub fn reset_data_dir_locked(&self, pointer_dir: &Path) -> Result<DirSwitchOutcome, AppError> {
        let _session_guard = self.lock_session();
        let cur = self.dir_snapshot();
        storage::reset_data_dir_inner(&cur, pointer_dir)
    }
}

fn sha256_bytes(bytes: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(bytes);
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn doc_fingerprint(doc: &VaultDoc) -> Result<[u8; 32], AppError> {
    // 临时序列化字节（明文文档）在作用域结束时清零。
    let bytes = Zeroizing::new(
        serde_json::to_vec(doc).map_err(|e| AppError::Io(format!("序列化账册文档失败：{e}")))?,
    );
    Ok(sha256_bytes(&bytes))
}

fn open_directory(path: &Path) -> Result<(), AppError> {
    use std::process::Command;
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("explorer");
        c.arg(path);
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new("open");
        c.arg(path);
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = {
        let mut c = Command::new("xdg-open");
        c.arg(path);
        c
    };
    cmd.spawn()
        .map(|_| ())
        .map_err(|e| AppError::Io(format!("无法打开数据目录：{e}")))
}

// ---------------------------------------------------------------------------
// Tauri commands（JS 参数名按 Tauri v2 默认 camelCase 映射到 Rust snake_case）
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn vault_status(state: State<'_, AppState>) -> Result<VaultStatus, AppError> {
    state.vault_status()
}

#[tauri::command]
pub async fn get_lock_state(state: State<'_, AppState>) -> Result<LockGuardState, AppError> {
    Ok(state.get_lock_state())
}

/// 把 Argon2id / 校准 / 全量账册 IO 的同步命令体放到 Tauri blocking 线程池，
/// 不阻塞 Tokio worker / UI；错误与返回序列化保持不变。
async fn run_app_blocking<T, F>(app: tauri::AppHandle, f: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce(&AppState) -> Result<T, AppError> + Send + 'static,
{
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        f(state.inner())
    })
    .await
    .map_err(|e| AppError::Io(format!("后台任务执行失败：{e}")))?
}

#[tauri::command]
pub async fn create_vault(
    app: tauri::AppHandle,
    password: String,
    with_recovery: bool,
) -> Result<CreateResult, AppError> {
    let password = Zeroizing::new(password);
    run_app_blocking(app, move |state| {
        state.create_vault(&password, with_recovery, None)
    })
    .await
}

#[tauri::command]
pub async fn unlock_password(
    app: tauri::AppHandle,
    password: String,
) -> Result<UnlockResult, AppError> {
    let password = Zeroizing::new(password);
    run_app_blocking(app, move |state| state.unlock_password(&password)).await
}

#[tauri::command]
pub async fn unlock_recovery(
    app: tauri::AppHandle,
    recovery_key: String,
) -> Result<RecoveryStepResult, AppError> {
    let key = Zeroizing::new(recovery_key);
    run_app_blocking(app, move |state| state.unlock_recovery(&key)).await
}

#[tauri::command]
pub async fn reset_with_recovery(
    app: tauri::AppHandle,
    recovery_key: String,
    new_password: String,
) -> Result<RotationResult, AppError> {
    let key = Zeroizing::new(recovery_key);
    let new_password = Zeroizing::new(new_password);
    run_app_blocking(app, move |state| {
        state.reset_with_recovery(&key, &new_password, None)
    })
    .await
}

#[tauri::command]
pub async fn regenerate_recovery_key(
    app: tauri::AppHandle,
    password: String,
) -> Result<RecoveryPrepareResult, AppError> {
    let password = Zeroizing::new(password);
    run_app_blocking(app, move |state| {
        state.regenerate_recovery_key(&password, None)
    })
    .await
}

#[tauri::command]
pub async fn generate_recovery_key(
    app: tauri::AppHandle,
    password: String,
) -> Result<RecoveryPrepareResult, AppError> {
    let password = Zeroizing::new(password);
    run_app_blocking(app, move |state| {
        state.generate_recovery_key(&password, None)
    })
    .await
}

#[tauri::command]
pub async fn commit_recovery_rotation(
    app: tauri::AppHandle,
    rotation_id: String,
) -> Result<CommitRecoveryResult, AppError> {
    run_app_blocking(app, move |state| {
        state.commit_recovery_rotation(&rotation_id)
    })
    .await
}

#[tauri::command]
pub async fn cancel_recovery_rotation(
    app: tauri::AppHandle,
    rotation_id: String,
) -> Result<(), AppError> {
    run_app_blocking(app, move |state| {
        state.cancel_recovery_rotation(&rotation_id)
    })
    .await
}

#[tauri::command]
pub async fn change_password(
    app: tauri::AppHandle,
    old_password: String,
    new_password: String,
) -> Result<RotationResult, AppError> {
    let old_password = Zeroizing::new(old_password);
    let new_password = Zeroizing::new(new_password);
    run_app_blocking(app, move |state| {
        state.change_password(&old_password, &new_password, None)
    })
    .await
}

#[tauri::command]
pub async fn save_vault(app: tauri::AppHandle, doc: VaultDoc) -> Result<SaveResult, AppError> {
    run_app_blocking(app, move |state| state.save_vault(doc)).await
}

#[tauri::command]
pub async fn lock_vault(state: State<'_, AppState>) -> Result<(), AppError> {
    state.lock_vault();
    Ok(())
}

#[tauri::command]
pub async fn list_backups(state: State<'_, AppState>) -> Result<Vec<BackupInfo>, AppError> {
    state.list_backups()
}

#[tauri::command]
pub async fn restore_backup(
    app: tauri::AppHandle,
    backup_name: String,
    credential: Credential,
) -> Result<UnlockResult, AppError> {
    let (kind, value) = match credential {
        Credential::Password { value } => (CredentialKind::Password, Zeroizing::new(value)),
        Credential::Recovery { value } => (CredentialKind::Recovery, Zeroizing::new(value)),
    };
    run_app_blocking(app, move |state| {
        state.restore_backup(&backup_name, kind, &value)
    })
    .await
}

#[tauri::command]
pub async fn get_config(state: State<'_, AppState>) -> Result<ConfigLoadResult, AppError> {
    Ok(state.get_config())
}

#[tauri::command]
pub async fn set_config(
    state: State<'_, AppState>,
    config: Config,
) -> Result<ConfigLoadResult, AppError> {
    state.set_config(config)
}

#[tauri::command]
pub async fn get_data_dir(state: State<'_, AppState>) -> Result<DataDirInfo, AppError> {
    Ok(state.get_data_dir_info())
}

#[tauri::command]
pub async fn open_data_dir(state: State<'_, AppState>) -> Result<(), AppError> {
    state.open_data_dir()
}

fn pointer_dir_or_err() -> Result<PathBuf, AppError> {
    storage::pointer_dir_for(std::env::var_os("APPDATA").as_deref())
        .ok_or_else(|| AppError::Io("无法确定 APPDATA（指针目录）".to_string()))
}

// 三个数据目录命令改 async + spawn_blocking（目录探测 / 复制 / 原子写 / 拿锁为重 IO，
// 不阻塞 Tauri 主线程 / UI）；`app.restart()` 留在 async 上下文。
#[tauri::command]
pub async fn confirm_first_run_data_dir(
    app: tauri::AppHandle,
    path: Option<String>,
) -> Result<FirstRunDirResult, AppError> {
    use tauri::Manager;
    let pointer_dir = pointer_dir_or_err()?;
    let task_app = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let state = task_app.state::<AppState>();
        state.confirm_first_run_data_dir(path.as_deref(), &pointer_dir)
    })
    .await
    .map_err(|e| AppError::Io(format!("后台任务执行失败：{e}")))?;
    let result = result?;
    // 首次选择自定义目录成功后，窗口状态 tracker 改写新目录（默认目录不产生 config.json）。
    if let Some(tracker) = app.try_state::<crate::window::WindowStateTracker>() {
        tracker.set_data_dir(app.state::<AppState>().data_dir());
    }
    Ok(result)
}

#[tauri::command]
pub async fn change_data_dir(
    app: tauri::AppHandle,
    path: String,
) -> Result<DirSwitchResult, AppError> {
    use tauri::Manager;
    let pointer_dir = pointer_dir_or_err()?;
    let task_app = app.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let state = task_app.state::<AppState>();
        // 持会话锁与 save / restore / change_password 串行，复制期间无在途写入。
        state.change_data_dir_locked(&path, &pointer_dir)
    })
    .await
    .map_err(|e| AppError::Io(format!("后台任务执行失败：{e}")))?;
    let outcome = outcome?;
    match outcome {
        DirSwitchOutcome::Same => Ok(DirSwitchResult {
            mode: "same".to_string(),
        }),
        DirSwitchOutcome::Adopted => {
            // 先返回响应（前端可显示提示），短暂延迟后再重启；失败路径不会走到这里。
            schedule_restart(app.clone());
            Ok(DirSwitchResult {
                mode: "adopted".to_string(),
            })
        }
        DirSwitchOutcome::Migrated => {
            schedule_restart(app.clone());
            Ok(DirSwitchResult {
                mode: "migrated".to_string(),
            })
        }
    }
}

/// 数据目录切换成功后延迟 250ms 重启，让 IPC 响应 / 前端 toast 有机会先完成。
fn schedule_restart(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(250));
        app.restart();
    });
}

#[tauri::command]
pub async fn reset_data_dir(app: tauri::AppHandle) -> Result<DirSwitchResult, AppError> {
    use tauri::Manager;
    let pointer_dir = pointer_dir_or_err()?;
    let task_app = app.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let state = task_app.state::<AppState>();
        // 持会话锁与 save / restore / change_password 串行，复制期间无在途写入。
        state.reset_data_dir_locked(&pointer_dir)
    })
    .await
    .map_err(|e| AppError::Io(format!("后台任务执行失败：{e}")))?;
    let outcome = outcome?;
    match outcome {
        DirSwitchOutcome::Same => Ok(DirSwitchResult {
            mode: "same".to_string(),
        }),
        DirSwitchOutcome::Adopted => {
            schedule_restart(app.clone());
            Ok(DirSwitchResult {
                mode: "adopted".to_string(),
            })
        }
        DirSwitchOutcome::Migrated => {
            schedule_restart(app.clone());
            Ok(DirSwitchResult {
                mode: "migrated".to_string(),
            })
        }
    }
}

#[cfg(windows)]
fn pick_folder_blocking(owner: Option<isize>) -> Result<Option<String>, AppError> {
    use windows::Win32::Foundation::{HWND, RPC_E_CHANGED_MODE};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Shell::{
        FileOpenDialog, IFileOpenDialog, FOS_FORCEFILESYSTEM, FOS_PATHMUSTEXIST, FOS_PICKFOLDERS,
        SIGDN_FILESYSPATH,
    };
    const HRESULT_CANCELLED: i32 = 0x800704C7u32 as i32;
    // SAFETY: COM 调用均返回 HRESULT / Result 并已检查；字符串缓冲区由 CoTaskMemFree 释放。
    unsafe {
        let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        let need_uninit = init.is_ok();
        if init.is_err() && init != RPC_E_CHANGED_MODE {
            return Err(AppError::Io(format!("初始化文件夹选择框失败：{init:?}")));
        }
        let result = (|| -> Result<Option<String>, AppError> {
            let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_ALL)
                .map_err(|e| AppError::Io(format!("创建文件夹选择框失败：{e}")))?;
            let options = dialog
                .GetOptions()
                .map_err(|e| AppError::Io(format!("读取文件夹选择框选项失败：{e}")))?;
            dialog
                .SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST)
                .map_err(|e| AppError::Io(format!("设置文件夹选择框选项失败：{e}")))?;
            let owner = owner.map(|raw| HWND(raw as *mut core::ffi::c_void));
            let show = dialog.Show(owner);
            if let Err(e) = show {
                if e.code().0 == HRESULT_CANCELLED {
                    return Ok(None);
                }
                return Err(AppError::Io(format!("文件夹选择框失败：{e}")));
            }
            let item = dialog
                .GetResult()
                .map_err(|e| AppError::Io(format!("读取所选目录失败：{e}")))?;
            let pwstr = item
                .GetDisplayName(SIGDN_FILESYSPATH)
                .map_err(|e| AppError::Io(format!("读取所选目录路径失败：{e}")))?;
            let raw_path = pwstr.to_string();
            CoTaskMemFree(Some(pwstr.0 as *const core::ffi::c_void));
            let raw_path = raw_path.map_err(|e| AppError::Io(format!("所选目录路径无效：{e}")))?;
            Ok(storage::normalize_data_dir_str(&raw_path))
        })();
        if need_uninit {
            CoUninitialize();
        }
        result
    }
}

#[tauri::command]
pub async fn pick_folder(window: tauri::WebviewWindow) -> Result<Option<String>, AppError> {
    #[cfg(windows)]
    {
        let owner = window.hwnd().ok().map(|h| h.0 as isize);
        tauri::async_runtime::spawn_blocking(move || pick_folder_blocking(owner))
            .await
            .map_err(|e| AppError::Io(format!("文件夹选择框线程失败：{e}")))?
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        Err(AppError::Io("仅支持 Windows".to_string()))
    }
}

// ---------------------------------------------------------------------------
// 自定义窗口命令（自绘标题栏用；不新增 @tauri-apps/api/window 依赖，不申请 core 窗口权限）
// `window: tauri::WebviewWindow` 由 Tauri 注入调用方窗口（当前仅主窗口 `main`）。
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn window_minimize(window: tauri::WebviewWindow) -> Result<(), AppError> {
    crate::window::minimize(&window)
}

#[tauri::command]
pub fn window_toggle_maximize(window: tauri::WebviewWindow) -> Result<bool, AppError> {
    crate::window::toggle_maximize(&window)
}

#[tauri::command]
pub fn window_close(window: tauri::WebviewWindow) -> Result<(), AppError> {
    crate::window::close(&window)
}

#[tauri::command]
pub fn window_start_dragging(window: tauri::WebviewWindow) -> Result<(), AppError> {
    crate::window::start_dragging(&window)
}

#[tauri::command]
pub fn window_is_maximized(window: tauri::WebviewWindow) -> Result<bool, AppError> {
    crate::window::is_maximized(&window)
}
#[tauri::command]
pub fn window_set_always_on_top(
    window: tauri::WebviewWindow,
    enabled: bool,
) -> Result<bool, AppError> {
    crate::window::set_always_on_top(&window, enabled)
}
#[tauri::command]
pub fn window_close_guard_ready(
    guard: tauri::State<'_, crate::window::CloseGuard>,
) -> Result<(), AppError> {
    guard.mark_guard_ready();
    Ok(())
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::{Line, Tab};
    use base64::engine::general_purpose::STANDARD as B64;
    use base64::Engine;
    use serde_json::{json, Value};

    fn new_state() -> (tempfile::TempDir, AppState) {
        let tmp = tempfile::tempdir().unwrap();
        let state = AppState::new(tmp.path().join("data"));
        (tmp, state)
    }

    fn fast() -> Option<KdfSpec> {
        Some(KdfSpec::test_fast())
    }

    fn sample_doc(text: &str) -> VaultDoc {
        VaultDoc {
            schema: 1,
            tabs: vec![Tab {
                id: "t1".into(),
                name: "主账本".into(),
                order: 0,
                lines: vec![
                    Line {
                        id: "l1".into(),
                        kind: "text".into(),
                        text: Some(text.into()),
                        old: false,
                        created_at: Some("2026-12-28T00:00:00Z".into()),
                        ..Default::default()
                    },
                    Line {
                        id: "l2".into(),
                        kind: "divider".into(),
                        text: None,
                        old: false,
                        created_at: None,
                        ..Default::default()
                    },
                ],
                ..Default::default()
            }],
            active_tab_id: Some("t1".into()),
            updated_at: String::new(),
            custom_quick: None,
            extra: serde_json::Map::new(),
        }
    }

    fn backup_bytes(state: &AppState) -> Vec<Vec<u8>> {
        let mut out = Vec::new();
        let dir = storage::backups_dir(&state.data_dir());
        if let Ok(entries) = std::fs::read_dir(dir) {
            for e in entries.flatten() {
                if let Ok(b) = std::fs::read(e.path()) {
                    out.push(b);
                }
            }
        }
        out
    }

    fn snap_header(state: &AppState) -> Value {
        let bytes = std::fs::read(storage::vault_path(&state.data_dir())).unwrap();
        let len = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
        serde_json::from_slice(&bytes[8..8 + len]).unwrap()
    }

    fn write_header_value(state: &AppState, header: &Value) {
        let bytes = std::fs::read(storage::vault_path(&state.data_dir())).unwrap();
        let len = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
        let payload = &bytes[8 + len..];
        let new_bytes =
            vault::encode_container(&serde_json::to_vec(header).unwrap(), payload).unwrap();
        std::fs::write(storage::vault_path(&state.data_dir()), new_bytes).unwrap();
    }

    /// 比较文档内容（忽略 `updatedAt`，避免跨秒导致测试不稳定）。
    fn same_content(a: &VaultDoc, b: &VaultDoc) -> bool {
        a.schema == b.schema
            && a.tabs == b.tabs
            && a.active_tab_id == b.active_tab_id
            && a.custom_quick == b.custom_quick
            && a.extra == b.extra
    }

    #[test]
    fn create_roundtrip_and_credential_errors() {
        let (_tmp, state) = new_state();
        let st = state.vault_status().unwrap();
        assert!(!st.exists);
        assert_eq!(st.corrupt, None);

        let created = state.create_vault("s3cret", true, fast()).unwrap();
        assert_eq!(
            created.kdf,
            KdfInfo {
                alg: "argon2id".into(),
                m_kib: 8192,
                t: 1,
                p: 1,
                in_range: None,
            }
        );
        assert_eq!(created.doc.schema, 1);
        assert!(created.doc.tabs.is_empty());
        assert!(created.doc.updated_at.ends_with('Z'));
        let rec = created.recovery_key.clone().unwrap();
        assert_eq!(rec.split('-').count(), 6);

        // 再次创建被拒绝
        assert_eq!(
            state.create_vault("x", false, fast()).unwrap_err(),
            AppError::VaultExists
        );

        let st = state.vault_status().unwrap();
        assert!(st.exists);
        assert_eq!(st.corrupt, Some(false));
        assert_eq!(st.has_recovery, Some(true));
        assert_eq!(st.backups, 0);

        // 正确 / 错误主密码
        let unlocked = state.unlock_password("s3cret").unwrap();
        assert_eq!(unlocked.doc, created.doc);
        assert_eq!(unlocked.generation, 1);
        assert!(unlocked.has_recovery);
        assert_eq!(unlocked.vault_id.len(), 32);
        assert_eq!(
            state.unlock_password("wrong").unwrap_err(),
            AppError::WrongPassword
        );

        // 恢复密钥：归一化 / 空 / 无效 / 不正确
        let normalized = rec.to_lowercase().replace('-', " ");
        assert_eq!(state.unlock_recovery(&normalized).unwrap().doc, created.doc);
        assert_eq!(
            state.unlock_recovery("").unwrap_err(),
            AppError::RecoveryKeyEmpty
        );
        assert_eq!(
            state.unlock_recovery("12").unwrap_err(),
            AppError::RecoveryKeyInvalid
        );
        assert_eq!(
            state
                .unlock_recovery("ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZWB")
                .unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );

        // without recovery
        let tmp2 = tempfile::tempdir().unwrap();
        let state2 = AppState::new(tmp2.path().join("data"));
        let created_no = state2.create_vault("pw", false, fast()).unwrap();
        assert!(created_no.recovery_key.is_none());
        assert_eq!(state2.vault_status().unwrap().has_recovery, Some(false));
        assert_eq!(
            state2.unlock_recovery(&rec).unwrap_err(),
            AppError::RecoveryKeyMissing
        );
    }

    #[test]
    fn create_rejects_empty_password() {
        let (_tmp, state) = new_state();
        assert_eq!(
            state.create_vault("", true, fast()).unwrap_err(),
            AppError::InvalidInput("主密码不能为空".into())
        );
        assert!(!state.vault_status().unwrap().exists);
    }

    #[test]
    fn save_requires_unlocked_and_roundtrips_doc() {
        let (_tmp, state) = new_state();
        // 没有账册：save → Locked（会话为空）
        assert_eq!(
            state.save_vault(sample_doc("x")).unwrap_err(),
            AppError::Locked
        );

        state.create_vault("pw", true, fast()).unwrap();
        let doc = sample_doc("账号：alice 密码：p@ss");
        let saved = state.save_vault(doc.clone()).unwrap();
        assert_eq!(saved.generation, 1);
        assert!(saved.updated_at.ends_with('Z'));
        // 主文件更新，旧版本进入备份，无 tmp 残留
        assert_eq!(state.list_backups().unwrap().len(), 1);
        assert!(!storage::vault_tmp_path(&state.data_dir()).exists());

        // 锁定后 save → Locked
        state.lock_vault();
        assert_eq!(state.save_vault(doc.clone()).unwrap_err(), AppError::Locked);

        // 重新解锁：数据一致（updatedAt 由后端写入）
        let unlocked = state.unlock_password("pw").unwrap();
        let mut expected = doc.clone();
        expected.updated_at = saved.updated_at.clone();
        assert_eq!(unlocked.doc, expected);
        assert_eq!(unlocked.generation, 1);

        // 同一把 DEK 再保存（generation 不变，payload nonce 变）
        let h_before = snap_header(&state);
        let saved2 = state.save_vault(expected.clone()).unwrap();
        assert_eq!(saved2.generation, 1);
        let h_after = snap_header(&state);
        assert_eq!(h_before["generation"], h_after["generation"]);
        assert_ne!(h_before["payload"]["nonce"], h_after["payload"]["nonce"]);
        assert_eq!(h_before["key_slots"], h_after["key_slots"]);
        assert_eq!(state.list_backups().unwrap().len(), 2);
    }

    #[test]
    fn unlock_uses_header_kdf_params_and_enforces_bounds() {
        let (_tmp, state) = new_state();
        state.create_vault("pw", false, fast()).unwrap();
        let base = snap_header(&state);
        // 把 header 的 m_kib 改到另一合法值（16384）：仍是合法 header，但派生的 KEK 不同 → WrongPassword
        let mut h = base.clone();
        h["key_slots"][0]["kdf_params"]["m_kib"] = json!(16384);
        write_header_value(&state, &h);
        assert_eq!(
            state.unlock_password("pw").unwrap_err(),
            AppError::WrongPassword
        );
        // 越界 → CorruptFile（每次都从合法 base 出发单独改一个字段）
        for (key, val) in [
            ("m_kib", json!(8191)),
            ("m_kib", json!(1_048_577)),
            ("t", json!(0)),
            ("t", json!(11)),
            ("p", json!(0)),
            ("p", json!(5)),
        ] {
            let mut h = base.clone();
            h["key_slots"][0]["kdf_params"][key] = val;
            write_header_value(&state, &h);
            assert_eq!(
                state.unlock_password("pw").unwrap_err(),
                AppError::CorruptFile,
                "key={key}"
            );
        }
        // salt 太短（8 字节）→ CorruptFile
        let mut h = base.clone();
        h["key_slots"][0]["kdf_params"]["salt"] = json!(B64.encode([1u8; 8]));
        write_header_value(&state, &h);
        assert_eq!(
            state.unlock_password("pw").unwrap_err(),
            AppError::CorruptFile
        );
        // 恢复 base 后仍可正常解锁
        write_header_value(&state, &base);
        assert!(state.unlock_password("pw").is_ok());
    }

    #[test]
    fn reset_with_recovery_rotates_and_old_backup_semantics() {
        let (_tmp, state) = new_state();
        let created = state.create_vault("old-pw", true, fast()).unwrap();
        let old_rec = created.recovery_key.clone().unwrap();
        let old_vault_id = state.unlock_password("old-pw").unwrap().vault_id;

        // 保存一份数据（gen1）
        let doc_v1 = sample_doc("敏感正文：gen1 数据");
        state.save_vault(doc_v1.clone()).unwrap();
        let doc_v1_updated = state.unlock_password("old-pw").unwrap().doc;
        assert_eq!(doc_v1_updated.tabs[0].name, "主账本");

        // 错误恢复密钥 / 格式坏 / 空新密码 → 不落盘
        let bytes_before = std::fs::read(storage::vault_path(&state.data_dir())).unwrap();
        assert_eq!(
            state
                .reset_with_recovery("bad-key", "new-pw", fast())
                .unwrap_err(),
            AppError::RecoveryKeyInvalid
        );
        assert_eq!(
            state
                .reset_with_recovery("ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZWB", "new-pw", fast())
                .unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );
        assert_eq!(
            state.reset_with_recovery(&old_rec, "", fast()).unwrap_err(),
            AppError::InvalidInput("主密码不能为空".into())
        );
        assert_eq!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            bytes_before
        );

        // 正常重置：gen1 → gen2，新恢复密钥 ≠ 旧
        let rotated = state
            .reset_with_recovery(&old_rec, "new-pw", fast())
            .unwrap();
        assert_eq!(rotated.generation, 2);
        assert_ne!(rotated.new_recovery_key, old_rec);
        assert_eq!(rotated.kdf.m_kib, 8192);
        assert!(
            same_content(&rotated.doc, &doc_v1_updated),
            "payload 数据完整"
        );

        // 当前文件：旧凭据失效、新凭据可用
        assert_eq!(
            state.unlock_password("old-pw").unwrap_err(),
            AppError::WrongPassword
        );
        let unlocked = state.unlock_password("new-pw").unwrap();
        assert_eq!(unlocked.doc, rotated.doc);
        assert!(same_content(&unlocked.doc, &doc_v1_updated));
        assert_eq!(unlocked.generation, 2);
        assert_eq!(unlocked.vault_id, old_vault_id, "vault_id 轮换不变");
        assert_eq!(
            state.unlock_recovery(&old_rec).unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );
        assert_eq!(
            state
                .unlock_recovery(&rotated.new_recovery_key)
                .unwrap()
                .generation,
            2
        );

        // 旧备份：全部是 gen1 文件，仍只能用旧密码 / 旧恢复密钥打开；新凭据失败
        let backups = state.list_backups().unwrap();
        assert!(backups.len() >= 2, "保存与轮换各产生至少一份旧文件备份");
        assert!(backups.iter().all(|b| b.generation == Some(1)));
        assert!(backups.iter().all(|b| !b.corrupt));
        let all_backup_bytes = backup_bytes(&state);
        assert_eq!(all_backup_bytes.len(), backups.len());
        let mut found_doc_v1_backup = false;
        for bytes in &all_backup_bytes {
            let parsed = vault::parse_container(bytes).unwrap();
            assert!(parsed.unlock_password(b"old-pw").is_ok());
            assert!(parsed.unlock_recovery(&old_rec).is_ok());
            assert_eq!(
                parsed.unlock_password(b"new-pw").unwrap_err(),
                AppError::WrongPassword
            );
            assert_eq!(
                parsed
                    .unlock_recovery(&rotated.new_recovery_key)
                    .unwrap_err(),
                AppError::RecoveryKeyIncorrect
            );
            if same_content(
                &parsed.unlock_password(b"old-pw").unwrap().doc,
                &doc_v1_updated,
            ) {
                found_doc_v1_backup = true;
            }
        }
        assert!(found_doc_v1_backup, "应存在含 gen1 数据的旧备份");
    }

    fn state_with_vault() -> (tempfile::TempDir, AppState, String) {
        let (tmp, state) = new_state();
        let created = state.create_vault("pw", true, fast()).unwrap();
        let recovery_key = created.recovery_key.unwrap();
        state.save_vault(sample_doc("基线正文")).unwrap();
        (tmp, state, recovery_key)
    }

    #[test]
    fn regenerate_recovery_key_wrong_password_no_write_and_success() {
        let (_tmp, state) = new_state();
        let created = state.create_vault("pw", true, fast()).unwrap();
        let old_rec = created.recovery_key.unwrap();
        state.save_vault(sample_doc("con数据")).unwrap();
        let before = std::fs::read(storage::vault_path(&state.data_dir())).unwrap();
        let backups_before = state.list_backups().unwrap().len();

        // 错主密码：失败且文件字节不变、无新备份、无 pending
        assert_eq!(
            state.regenerate_recovery_key("wrong", fast()).unwrap_err(),
            AppError::WrongPassword
        );
        assert_eq!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            before
        );
        assert_eq!(state.list_backups().unwrap().len(), backups_before);
        assert_eq!(
            state.commit_recovery_rotation("whatever").unwrap_err(),
            AppError::RotationNotFound
        );

        // Step 1 prepare：不落盘、不建备份、旧密钥仍有效；新恢复密钥格式合法但尚未生效
        let prepared = state.regenerate_recovery_key("pw", fast()).unwrap();
        assert_eq!(prepared.rotation_id.len(), 32);
        assert!(prepared.has_recovery);
        assert_eq!(prepared.kdf.m_kib, 8192);
        assert_ne!(prepared.new_recovery_key, old_rec);
        assert_ne!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            Vec::<u8>::new()
        );
        assert_eq!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            before
        );
        assert_eq!(state.list_backups().unwrap().len(), backups_before);
        assert_eq!(
            state.vault_status().unwrap().has_recovery,
            Some(true),
            "prepare 不应改变主文件 header"
        );
        assert!(state.unlock_recovery(&old_rec).is_ok());
        assert_eq!(
            state
                .unlock_recovery(&prepared.new_recovery_key)
                .unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );

        // Step 2 commit：gen+1、旧 recovery 失效、主密码仍可用、新 recovery 可用
        let committed = state
            .commit_recovery_rotation(&prepared.rotation_id)
            .unwrap();
        assert_eq!(committed.generation, 2);
        assert!(committed.has_recovery);
        assert_eq!(
            state.unlock_recovery(&old_rec).unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );
        assert_eq!(
            state
                .unlock_recovery(&prepared.new_recovery_key)
                .unwrap()
                .generation,
            2
        );
        let unlocked = state.unlock_password("pw").unwrap();
        assert_eq!(unlocked.generation, 2);
        assert_eq!(
            unlocked.doc.tabs[0].lines[0].text,
            Some("con数据".to_string())
        );
        // 备份：轮换前旧版本进入备份，仍是 gen1、仍可用旧恢复密钥
        let backups = state.list_backups().unwrap();
        assert_eq!(backups.len(), backups_before + 1);
        let gen1 = backups.iter().find(|b| b.generation == Some(1)).unwrap();
        let old_bytes =
            std::fs::read(storage::backups_dir(&state.data_dir()).join(&gen1.name)).unwrap();
        let parsed_old = vault::parse_container(&old_bytes).unwrap();
        assert!(parsed_old.unlock_recovery(&old_rec).is_ok());
        assert_eq!(
            parsed_old
                .unlock_recovery(&prepared.new_recovery_key)
                .unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );
    }

    #[test]
    fn generate_recovery_key_on_vault_without_recovery() {
        let (_tmp, state) = new_state();
        let created = state.create_vault("pw", false, fast()).unwrap();
        assert!(created.recovery_key.is_none());
        assert_eq!(
            state
                .unlock_recovery("ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZWB")
                .unwrap_err(),
            AppError::RecoveryKeyMissing
        );
        // 错主密码失败且不写、无 pending
        let before = std::fs::read(storage::vault_path(&state.data_dir())).unwrap();
        assert_eq!(
            state.generate_recovery_key("bad", fast()).unwrap_err(),
            AppError::WrongPassword
        );
        assert_eq!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            before
        );
        assert_eq!(
            state.commit_recovery_rotation("whatever").unwrap_err(),
            AppError::RotationNotFound
        );

        // prepare → cancel：不落盘，仍无 recovery；新密钥（在无 recovery 文件上）不可用
        let prepared = state.generate_recovery_key("pw", fast()).unwrap();
        assert!(prepared.has_recovery);
        assert!(prepared.new_recovery_key.contains('-'));
        assert_eq!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            before
        );
        assert_eq!(state.vault_status().unwrap().has_recovery, Some(false));
        assert_eq!(
            state
                .unlock_recovery(&prepared.new_recovery_key)
                .unwrap_err(),
            AppError::RecoveryKeyMissing
        );
        state
            .cancel_recovery_rotation(&prepared.rotation_id)
            .unwrap();
        assert_eq!(state.vault_status().unwrap().has_recovery, Some(false));
        assert_eq!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            before
        );
        assert_eq!(
            state
                .unlock_recovery(&prepared.new_recovery_key)
                .unwrap_err(),
            AppError::RecoveryKeyMissing
        );

        // 重新 prepare → commit：hasRecovery=true、gen+1、新 recovery 可用、主密码未变
        let prepared2 = state.generate_recovery_key("pw", fast()).unwrap();
        assert_ne!(prepared2.rotation_id, prepared.rotation_id);
        assert_ne!(prepared2.new_recovery_key, prepared.new_recovery_key);
        let committed = state
            .commit_recovery_rotation(&prepared2.rotation_id)
            .unwrap();
        assert_eq!(committed.generation, 2);
        assert!(committed.has_recovery);
        assert_eq!(state.vault_status().unwrap().has_recovery, Some(true));
        let parsed =
            vault::parse_container(&std::fs::read(storage::vault_path(&state.data_dir())).unwrap())
                .unwrap();
        assert!(parsed.header.recovery.is_some());
        assert_eq!(parsed.header.generation, 2);
        assert_eq!(
            state
                .unlock_recovery(&prepared2.new_recovery_key)
                .unwrap()
                .generation,
            2
        );
        assert!(state.unlock_password("pw").is_ok());
    }

    #[test]
    fn change_password_merges_rotation_flow() {
        let (_tmp, state) = new_state();
        let created = state.create_vault("old", true, fast()).unwrap();
        let old_rec = created.recovery_key.unwrap();
        let before = std::fs::read(storage::vault_path(&state.data_dir())).unwrap();
        // 旧密码错 → 失败不写
        assert_eq!(
            state.change_password("nope", "new", fast()).unwrap_err(),
            AppError::WrongPassword
        );
        assert_eq!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            before
        );
        // 空新密码 → InvalidInput 不写
        assert_eq!(
            state.change_password("old", "", fast()).unwrap_err(),
            AppError::InvalidInput("主密码不能为空".into())
        );
        assert_eq!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            before
        );

        let rotated = state.change_password("old", "new", fast()).unwrap();
        assert_eq!(rotated.generation, 2);
        assert_ne!(rotated.new_recovery_key, old_rec);
        assert_eq!(
            state.unlock_password("old").unwrap_err(),
            AppError::WrongPassword
        );
        assert!(state.unlock_password("new").is_ok());
        assert_eq!(
            state.unlock_recovery(&old_rec).unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );
        assert!(state.unlock_recovery(&rotated.new_recovery_key).is_ok());
        assert!(
            state
                .unlock_recovery(&rotated.new_recovery_key)
                .unwrap()
                .has_recovery
        );
    }

    #[test]
    fn restore_backup_verifies_with_backup_own_slots_then_replaces() {
        let (_tmp, state) = new_state();
        let created = state.create_vault("p1", true, fast()).unwrap();
        let r1 = created.recovery_key.unwrap();
        state.save_vault(sample_doc("v1 数据")).unwrap();
        let doc_v1 = state.unlock_password("p1").unwrap().doc;
        // 轮换到 p2/r2（gen2），旧 gen1 文件进备份
        let rotated = state.reset_with_recovery(&r1, "p2", fast()).unwrap();
        let r2 = rotated.new_recovery_key.clone();
        state.save_vault(sample_doc("v2 数据")).unwrap();
        let doc_v2 = state.unlock_password("p2").unwrap().doc;
        assert_eq!(doc_v2.tabs[0].lines[0].text.as_deref(), Some("v2 数据"));
        // 找一份含 v1 数据的 gen1 备份
        let backups = state.list_backups().unwrap();
        let mut target_name: Option<String> = None;
        for b in &backups {
            if b.generation != Some(1) {
                continue;
            }
            let bytes =
                std::fs::read(storage::backups_dir(&state.data_dir()).join(&b.name)).unwrap();
            let parsed = vault::parse_container(&bytes).unwrap();
            if parsed
                .unlock_password(b"p1")
                .map(|u| u.doc == doc_v1)
                .unwrap_or(false)
            {
                target_name = Some(b.name.clone());
                break;
            }
        }
        let backup_name = target_name.expect("应存在含 v1 数据的 gen1 备份");
        let main_before = std::fs::read(storage::vault_path(&state.data_dir())).unwrap();

        // 新凭据打不开旧备份
        assert_eq!(
            state
                .restore_backup(&backup_name, CredentialKind::Password, "p2")
                .unwrap_err(),
            AppError::WrongPassword
        );
        assert_eq!(
            state
                .restore_backup(&backup_name, CredentialKind::Recovery, &r2)
                .unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );
        // 非法备份名 / 不存在
        assert_eq!(
            state
                .restore_backup("../vault.xinlock", CredentialKind::Password, "p1")
                .unwrap_err(),
            AppError::NotFound
        );
        assert_eq!(
            state
                .restore_backup(
                    "vault-19990101-000000-000.xinlock",
                    CredentialKind::Password,
                    "p1"
                )
                .unwrap_err(),
            AppError::NotFound
        );
        // 失败时主文件不变
        assert_eq!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            main_before
        );

        // 用旧主密码恢复成功
        let restored = state
            .restore_backup(&backup_name, CredentialKind::Password, "p1")
            .unwrap();
        assert_eq!(restored.doc, doc_v1);
        assert_eq!(restored.generation, 1);
        assert!(restored.has_recovery);
        // 主文件变成旧备份；当前 gen2 主文件留底到 backups
        let now_parsed =
            vault::parse_container(&std::fs::read(storage::vault_path(&state.data_dir())).unwrap())
                .unwrap();
        assert_eq!(now_parsed.header.generation, 1);
        assert_eq!(now_parsed.unlock_password(b"p1").unwrap().doc, doc_v1);
        assert_eq!(
            now_parsed.unlock_password(b"p2").unwrap_err(),
            AppError::WrongPassword
        );
        let has_gen2_backup = backup_bytes(&state).iter().any(|b| {
            vault::parse_container(b)
                .map(|p| {
                    p.header.generation == 2
                        && p.unlock_password(b"p2")
                            .map(|u| u.doc == doc_v2)
                            .unwrap_or(false)
                })
                .unwrap_or(false)
        });
        assert!(has_gen2_backup, "恢复前当前主文件应已留底到 backups");
        // 恢复成功不安装会话（原会话也被清空），直接保存必须 LOCKED 且不覆盖恢复结果
        assert!(
            state.lock_session().is_none(),
            "恢复成功后不得保留 / 安装会话"
        );
        assert_eq!(
            state
                .save_vault(sample_doc("恢复后未解锁保存"))
                .unwrap_err(),
            AppError::Locked
        );
        let after_rejected =
            vault::parse_container(&std::fs::read(storage::vault_path(&state.data_dir())).unwrap())
                .unwrap();
        assert_eq!(after_rejected.header.generation, 1);
        assert_eq!(after_rejected.unlock_password(b"p1").unwrap().doc, doc_v1);

        // 用恢复后的凭据重新解锁后才能保存（仍写入旧库，gen1）
        let unlocked = state.unlock_password("p1").unwrap();
        assert_eq!(unlocked.doc, doc_v1);
        let saved = state.save_vault(sample_doc("恢复后修改")).unwrap();
        assert_eq!(saved.generation, 1);

        // 用旧恢复密钥恢复也可；恢复密钥分支成功同样不安装会话
        // 2 份保留上限下原 backup_name 可能已被后续保存轮转淘汰，重新找一份含 v1 数据的 gen1 备份
        let fresh_name = state
            .list_backups()
            .unwrap()
            .into_iter()
            .find_map(|b| {
                if b.generation != Some(1) {
                    return None;
                }
                let bytes =
                    std::fs::read(storage::backups_dir(&state.data_dir()).join(&b.name)).ok()?;
                let parsed = vault::parse_container(&bytes).ok()?;
                let u = parsed.unlock_password(b"p1").ok()?;
                if u.doc == doc_v1 {
                    Some(b.name)
                } else {
                    None
                }
            })
            .expect("应仍有含 v1 数据的 gen1 备份");
        let restored2 = state
            .restore_backup(&fresh_name, CredentialKind::Recovery, &r1)
            .unwrap();
        assert_eq!(restored2.generation, 1);
        assert_eq!(restored2.doc, doc_v1);
        assert!(state.lock_session().is_none());
    }

    #[test]
    fn custom_quick_and_plaintext_never_appear_in_vault_files() {
        let (_tmp, state) = new_state();
        let marker_quick = "CUSTOM_QUICK_SECRET_9f3a7c";
        let marker_text = "MASTER_BODY_SECRET_4b2e";
        let password = "MasterPassword-Unique-77x";
        state.create_vault(password, true, fast()).unwrap();
        let mut doc = sample_doc(&format!("账号：user 密码：{marker_text}"));
        doc.custom_quick = Some(json!([
            {"id": "q1", "name": "邮箱", "text": marker_quick},
            {"shape": "arbitrary", "nested": {"v": [1, 2, 3]}}
        ]));
        state.save_vault(doc.clone()).unwrap();

        // 主文件与全部备份中搜索敏感标记（按字节）
        let mut files = vec![std::fs::read(storage::vault_path(&state.data_dir())).unwrap()];
        files.extend(backup_bytes(&state));
        let rec = std::fs::read_to_string(storage::vault_path(&state.data_dir())).is_err(); // 二进制
        assert!(rec);
        for bytes in &files {
            for needle in [
                marker_quick,
                marker_text,
                password,
                "账号：user",
                "customQuick",
            ] {
                assert!(
                    !bytes.windows(needle.len()).any(|w| w == needle.as_bytes()),
                    "密文中不应出现明文片段：{needle}"
                );
            }
        }
        // 重新解锁后 customQuick 原样往返
        state.lock_vault();
        let unlocked = state.unlock_password(password).unwrap();
        assert_eq!(unlocked.doc.custom_quick, doc.custom_quick);
        assert_eq!(
            unlocked.doc.tabs[0].lines[0].text.as_deref(),
            Some(format!("账号：user 密码：{marker_text}").as_str())
        );

        // config 中也不含 customQuick / 密码 / 正文
        let cfg = state.get_config();
        state.set_config(cfg.config).unwrap();
        let cfg_text = std::fs::read_to_string(storage::config_path(&state.data_dir())).unwrap();
        for needle in [marker_quick, marker_text, password, "customQuick"] {
            assert!(!cfg_text.contains(needle), "config.json 不应包含 {needle}");
        }
    }

    #[test]
    fn empty_and_large_docs_roundtrip() {
        let (_tmp, state) = new_state();
        state.create_vault("pw", false, fast()).unwrap();

        // 空文档
        let empty = VaultDoc::empty("");
        state.save_vault(empty.clone()).unwrap();
        let unlocked = state.unlock_password("pw").unwrap();
        assert!(unlocked.doc.tabs.is_empty());
        assert!(unlocked.doc.custom_quick.is_none());

        // 2000 行大文档
        let mut lines = Vec::with_capacity(2000);
        for i in 0..2000 {
            lines.push(Line {
                id: format!("l{i}"),
                kind: if i % 40 == 39 {
                    "divider".into()
                } else {
                    "text".into()
                },
                text: if i % 40 == 39 {
                    None
                } else {
                    Some(format!("账号：u{i} 密码：p{i}"))
                },
                old: i % 5 == 0,
                created_at: Some("2026-12-28T00:00:00Z".into()),
                ..Default::default()
            });
        }
        let big = VaultDoc {
            schema: 1,
            tabs: vec![Tab {
                id: "big".into(),
                name: "大".into(),
                order: 0,
                lines,
                ..Default::default()
            }],
            active_tab_id: Some("big".into()),
            updated_at: String::new(),
            custom_quick: Some(json!([{"id": "q", "text": "快捷"}])),
            extra: serde_json::Map::new(),
        };
        let saved = state.save_vault(big.clone()).unwrap();
        let unlocked = state.unlock_password("pw").unwrap();
        let mut expected = big;
        expected.updated_at = saved.updated_at;
        assert_eq!(unlocked.doc, expected);
        assert_eq!(unlocked.doc.tabs[0].lines.len(), 2000);
    }

    #[test]
    fn save_roundtrip_preserves_styles_and_unknown_fields() {
        let (_tmp, state) = new_state();
        state.create_vault("pw", false, fast()).unwrap();
        // 模拟前端 invoke('save_vault', { doc }) 传入的 JSON
        let input = json!({
            "schema": 1,
            "tabs": [{
                "id": "t1", "name": "主账本", "order": 0, "futureTabKey": "tab-keep",
                "lines": [
                    {
                        "kind": "text", "text": "hello world",
                        "styles": [
                            {"s": 0, "e": 2, "k": "b"},
                            {"s": 5, "e": 8, "k": "s", "futureStyleKey": 42}
                        ],
                        "futureLineKey": {"a": [1, 2]}
                    },
                    {"kind": "divider"}
                ]
            }],
            "activeTabId": "t1",
            "updatedAt": "",
            "customQuick": {"apps": [{"id": "q", "nested": [true, null, {"x": "y"}]}]},
            "futureDocKey": [1, "二", {"k": false}]
        });
        let doc: VaultDoc = serde_json::from_value(input).unwrap();
        let saved = state.save_vault(doc).unwrap();

        // 重新读出（等价于重启后 unlock）
        state.lock_vault();
        let unlocked = state.unlock_password("pw").unwrap();
        assert_eq!(unlocked.doc.updated_at, saved.updated_at);
        let line = &unlocked.doc.tabs[0].lines[0];
        assert_eq!(line.styles.len(), 2);
        assert_eq!(
            (
                line.styles[0].s,
                line.styles[0].e,
                line.styles[0].k.as_str()
            ),
            (0, 2, "b")
        );
        assert_eq!(
            (
                line.styles[1].s,
                line.styles[1].e,
                line.styles[1].k.as_str()
            ),
            (5, 8, "s")
        );
        assert_eq!(
            unlocked.doc.extra["futureDocKey"],
            json!([1, "二", {"k": false}])
        );
        assert_eq!(
            unlocked.doc.tabs[0].extra["futureTabKey"],
            json!("tab-keep")
        );
        assert_eq!(line.extra["futureLineKey"], json!({"a": [1, 2]}));
        assert_eq!(line.styles[1].extra["futureStyleKey"], json!(42));
        assert_eq!(
            unlocked.doc.custom_quick,
            Some(json!({"apps": [{"id": "q", "nested": [true, null, {"x": "y"}]}]}))
        );

        // 解密后的 payload JSON 形状：styles 原样、未知字段保留、空 id/old=false 不输出
        let v = serde_json::to_value(&unlocked.doc).unwrap();
        assert_eq!(
            v["tabs"][0]["lines"][0]["styles"],
            json!([
                {"s": 0, "e": 2, "k": "b"},
                {"s": 5, "e": 8, "k": "s", "futureStyleKey": 42}
            ])
        );
        assert!(v["tabs"][0]["lines"][0].get("old").is_none());
        assert!(v["tabs"][0]["lines"][0].get("id").is_none());
        assert_eq!(v["futureDocKey"], json!([1, "二", {"k": false}]));
        assert!(v["tabs"][0]["lines"][1].get("styles").is_none());
    }

    #[test]
    fn multiple_saves_roll_backups_to_2() {
        let (_tmp, state) = new_state();
        state.create_vault("pw", false, fast()).unwrap();
        for i in 0..12 {
            state.save_vault(sample_doc(&format!("版本 {i}"))).unwrap();
        }
        let backups = state.list_backups().unwrap();
        assert_eq!(backups.len(), 2);
        assert!(backups.iter().all(|b| !b.corrupt));
        // 12 次保存产生 12 份旧版本备份：初始空文档、版本 0 … 版本 10；
        // 淘汰 2 份最旧后保留版本 9、版本 10（最新在 backups[0]，最旧在 backups[1]）。
        let newest = &backups[0];
        let bytes =
            std::fs::read(storage::backups_dir(&state.data_dir()).join(&newest.name)).unwrap();
        let parsed = vault::parse_container(&bytes).unwrap();
        assert_eq!(
            parsed.unlock_password(b"pw").unwrap().doc.tabs[0].lines[0]
                .text
                .as_deref(),
            Some("版本 10")
        );
        let oldest = &backups[1];
        let bytes =
            std::fs::read(storage::backups_dir(&state.data_dir()).join(&oldest.name)).unwrap();
        let parsed = vault::parse_container(&bytes).unwrap();
        assert_eq!(
            parsed.unlock_password(b"pw").unwrap().doc.tabs[0].lines[0]
                .text
                .as_deref(),
            Some("版本 9")
        );
    }

    #[test]
    fn config_commands_roundtrip() {
        let (_tmp, state) = new_state();
        let loaded = state.get_config();
        assert_eq!(loaded.config, Config::default());
        assert!(!loaded.recovered);
        let cfg = Config {
            theme: "ye".into(),
            tone: "dark".into(),
            ..Config::default()
        };
        let saved = state.set_config(cfg.clone()).unwrap();
        assert_eq!(saved.config, cfg);
        assert_eq!(state.get_config().config, cfg);
        // 损坏回退
        std::fs::write(storage::config_path(&state.data_dir()), b"{oops").unwrap();
        let recovered = state.get_config();
        assert!(recovered.recovered);
        assert_eq!(recovered.config, Config::default());
    }

    #[test]
    fn data_dir_info_and_restore_args_serialization() {
        let (tmp, state) = new_state();
        let info = state.get_data_dir_info();
        let data_path = tmp.path().join("data");
        assert_eq!(info.path, data_path.to_string_lossy());
        assert!(!info.is_custom);
        assert_eq!(info.default_path, data_path.to_string_lossy());
        assert!(!info.custom_unavailable);
        assert_eq!(info.custom_path, None);
        assert!(!info.first_run);
        // data dir 尚未创建时 get_data_dir 不报错
        assert_eq!(
            serde_json::to_value(&info).unwrap(),
            json!({
                "path": data_path.to_string_lossy(),
                "isCustom": false,
                "defaultPath": data_path.to_string_lossy(),
                "customUnavailable": false,
                "customPath": null,
                "firstRun": false
            })
        );
        // ConfirmFirstRun 结果形状：{ mode: "default" | "custom" | "adopted" }
        for mode in ["default", "custom", "adopted"] {
            assert_eq!(
                serde_json::to_value(FirstRunDirResult {
                    mode: mode.to_string()
                })
                .unwrap(),
                json!({ "mode": mode })
            );
        }
        // DirSwitchResult 形状：{ mode: "same" | "adopted" | "migrated" }
        for mode in ["same", "adopted", "migrated"] {
            assert_eq!(
                serde_json::to_value(DirSwitchResult {
                    mode: mode.to_string()
                })
                .unwrap(),
                json!({ "mode": mode })
            );
        }
        // Credential 形状：{ kind: "password"|"recovery", value }
        assert_eq!(
            serde_json::to_value(Credential::Password { value: "x".into() }).unwrap(),
            json!({"kind": "password", "value": "x"})
        );
        assert_eq!(
            serde_json::to_value(Credential::Recovery { value: "y".into() }).unwrap(),
            json!({"kind": "recovery", "value": "y"})
        );
        let parsed: Credential =
            serde_json::from_value(json!({"kind": "recovery", "value": "k"})).unwrap();
        assert_eq!(parsed, Credential::Recovery { value: "k".into() });
        assert!(!format!("{parsed:?}").contains('k'));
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
    fn first_run_init_does_not_create_default_dir_or_lock() {
        let tmp = tempfile::tempdir().unwrap();
        let default = tmp.path().join("docs").join("xin-lock-lite").join("data");
        let state = AppState::init(first_run_resolved(&default)).unwrap();
        // first_run：不创建默认目录、不拿锁
        assert!(!default.exists());
        assert!(state._lock.lock().unwrap().is_none());
        let info = state.get_data_dir_info();
        assert!(info.first_run);
        assert_eq!(info.path, default.to_string_lossy());
        assert_eq!(info.default_path, default.to_string_lossy());
        assert!(!info.is_custom);
        // 确认前调用 vault_status / get_config 在目录尚不存在时正常工作，且不创建目录
        let st = state.vault_status().unwrap();
        assert!(!st.exists);
        assert_eq!(st.corrupt, None);
        assert_eq!(st.backups, 0);
        let cfg = state.get_config();
        assert!(!cfg.recovered);
        assert!(!default.exists());
    }

    #[test]
    fn init_non_first_run_ensures_dir_and_acquires_lock() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("data");
        let mut resolved = first_run_resolved(&dir);
        resolved.first_run = false;
        let state = AppState::init(resolved).unwrap();
        assert!(dir.is_dir());
        assert!(storage::backups_dir(&dir).is_dir());
        assert!(storage::lock_path(&dir).is_file());
        assert!(state._lock.lock().unwrap().is_some());
        assert!(!state.get_data_dir_info().first_run);
        // 第二实例拿不到锁 → AlreadyLocked
        let mut resolved2 = first_run_resolved(&dir);
        resolved2.first_run = false;
        let e2 = AppState::init(resolved2).err().unwrap();
        assert!(matches!(e2, AppError::AlreadyLocked), "{e2:?}");
    }

    #[test]
    fn confirm_first_run_default_switches_state_and_acquires_lock() {
        let tmp = tempfile::tempdir().unwrap();
        let default = tmp.path().join("docs").join("xin-lock-lite").join("data");
        let ptr = tmp.path().join("roaming").join("xin-lock-lite");
        let state = AppState::init(first_run_resolved(&default)).unwrap();

        let res = state.confirm_first_run_data_dir(None, &ptr).unwrap();
        assert_eq!(res.mode, "default");
        assert!(default.is_dir());
        assert!(storage::backups_dir(&default).is_dir());
        assert!(!storage::pointer_file(&ptr).exists());
        assert!(state._lock.lock().unwrap().is_some());
        let info = state.get_data_dir_info();
        assert!(!info.first_run);
        assert_eq!(info.path, default.to_string_lossy());
        assert_eq!(info.default_path, default.to_string_lossy());
        assert!(!info.is_custom);

        // 已不是首次启动 → 再调报错且不写指针、不改状态
        let e = state
            .confirm_first_run_data_dir(Some(r"D:\anywhere"), &ptr)
            .unwrap_err();
        assert!(
            matches!(&e, AppError::InvalidInput(m) if m.contains("当前不是首次启动")),
            "{e:?}"
        );
        assert!(!storage::pointer_file(&ptr).exists());
        assert_eq!(state.data_dir(), default);
    }

    #[test]
    fn confirm_first_run_custom_and_adopted_switch_state() {
        let tmp = tempfile::tempdir().unwrap();

        // custom：新 ResolvedDataDir first_run=true → 自定义目录、写指针、拿锁、dir.path 更新
        let default2 = tmp.path().join("docs2").join("xin-lock-lite").join("data");
        let ptr2 = tmp.path().join("roaming2").join("xin-lock-lite");
        let target = tmp.path().join("custom-data");
        let state2 = AppState::init(first_run_resolved(&default2)).unwrap();
        let res = state2
            .confirm_first_run_data_dir(Some(target.to_string_lossy().as_ref()), &ptr2)
            .unwrap();
        assert_eq!(res.mode, "custom");
        assert_eq!(state2.data_dir(), target);
        let info = state2.get_data_dir_info();
        assert!(!info.first_run);
        assert!(info.is_custom);
        assert_eq!(info.default_path, default2.to_string_lossy());
        assert!(storage::backups_dir(&target).is_dir());
        assert!(!default2.exists());
        assert_eq!(
            std::fs::read_to_string(storage::pointer_file(&ptr2)).unwrap(),
            target.to_string_lossy()
        );
        assert!(state2._lock.lock().unwrap().is_some());
        assert!(storage::lock_path(&target).is_file());

        // adopted：目标已有有效账册→ mode adopted，状态切到目标，不创建 backups
        let default3 = tmp.path().join("docs3").join("xin-lock-lite").join("data");
        let ptr3 = tmp.path().join("roaming3").join("xin-lock-lite");
        let target3 = tmp.path().join("adopted");
        std::fs::create_dir_all(&target3).unwrap();
        let adopted_vault = vault::build_vault(
            "33333333333333333333333333333333".to_string(),
            1,
            "2026-12-28T00:00:00Z".to_string(),
            "2026-12-28T00:00:00Z".to_string(),
            VaultDoc::empty(""),
            b"pw",
            KdfSpec::test_fast(),
            false,
        )
        .unwrap()
        .bytes;
        std::fs::write(storage::vault_path(&target3), &adopted_vault).unwrap();
        let state3 = AppState::init(first_run_resolved(&default3)).unwrap();
        let res = state3
            .confirm_first_run_data_dir(Some(target3.to_string_lossy().as_ref()), &ptr3)
            .unwrap();
        assert_eq!(res.mode, "adopted");
        assert_eq!(state3.data_dir(), target3);
        assert_eq!(state3.vault_status().unwrap().corrupt, Some(false));
        assert_eq!(
            std::fs::read(storage::vault_path(&target3)).unwrap(),
            adopted_vault
        );
        assert!(!storage::backups_dir(&target3).exists());
        assert!(!default3.exists());
        assert_eq!(
            std::fs::read_to_string(storage::pointer_file(&ptr3)).unwrap(),
            target3.to_string_lossy()
        );
        assert!(state3._lock.lock().unwrap().is_some());
    }

    #[test]
    fn confirm_first_run_failure_keeps_state_and_pointer() {
        let tmp = tempfile::tempdir().unwrap();
        let default = tmp.path().join("docs").join("xin-lock-lite").join("data");
        let ptr = tmp.path().join("roaming").join("xin-lock-lite");
        let state = AppState::init(first_run_resolved(&default)).unwrap();

        // 相对路径 → 失败，状态与指针均不变
        let e = state
            .confirm_first_run_data_dir(Some("relative\\dir"), &ptr)
            .unwrap_err();
        assert!(
            matches!(&e, AppError::InvalidInput(m) if m.contains("完整")),
            "{e:?}"
        );
        assert!(state.get_data_dir_info().first_run);
        assert_eq!(state.data_dir(), default);
        assert!(state._lock.lock().unwrap().is_none());
        assert!(!storage::pointer_file(&ptr).exists());
        assert!(!default.exists());

        // 指针写入失败（pointer_dir 是普通文件）→ 失败，状态不变、新锁释放
        let bad_ptr = tmp.path().join("ptr-file");
        std::fs::write(&bad_ptr, b"x").unwrap();
        let target = tmp.path().join("custom");
        assert!(state
            .confirm_first_run_data_dir(Some(target.to_string_lossy().as_ref()), &bad_ptr)
            .is_err());
        assert!(state.get_data_dir_info().first_run);
        assert_eq!(state.data_dir(), default);
        assert!(state._lock.lock().unwrap().is_none());
        // 失败路径清理本次新建的目标目录与锁文件，然后新目标可再次被获取
        assert!(!target.exists(), "失败路径必须清理本次新建的目标目录");
        assert!(!storage::lock_path(&target).exists());
        let can_lock = DataDirLock::acquire(&target);
        assert!(can_lock.is_ok(), "失败路径必须释放新目录锁");
    }

    #[test]
    fn recovery_rotation_prepare_does_not_write_and_cancel_keeps_old_key() {
        let (_tmp, state, old_rec) = state_with_vault();
        let before = std::fs::read(storage::vault_path(&state.data_dir())).unwrap();
        let backups_before = state.list_backups().unwrap().len();

        let prepared = state.regenerate_recovery_key("pw", fast()).unwrap();
        assert_eq!(prepared.rotation_id.len(), 32);
        assert!(prepared.has_recovery);
        assert_ne!(prepared.new_recovery_key, old_rec);
        assert_eq!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            before,
            "prepare 不得写主文件"
        );
        assert_eq!(
            state.list_backups().unwrap().len(),
            backups_before,
            "prepare 不得生成备份"
        );
        assert_eq!(
            vault::parse_container(&before).unwrap().header.generation,
            1,
            "prepare 不得改变磁盘 generation"
        );
        // 未 commit 前：旧恢复密钥仍有效，新密钥格式合法但解封失败
        assert!(state.unlock_recovery(&old_rec).is_ok());
        assert_eq!(
            state
                .unlock_recovery(&prepared.new_recovery_key)
                .unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );

        // cancel：不落盘；旧密钥仍有效、新密钥仍失败；commit 已取消 id → ROTATION_NOT_FOUND
        state
            .cancel_recovery_rotation(&prepared.rotation_id)
            .unwrap();
        assert_eq!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            before
        );
        assert!(state.unlock_recovery(&old_rec).is_ok());
        assert_eq!(
            state
                .unlock_recovery(&prepared.new_recovery_key)
                .unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );
        assert_eq!(
            state
                .commit_recovery_rotation(&prepared.rotation_id)
                .unwrap_err(),
            AppError::RotationNotFound
        );
        // cancel 幂等：不存在 / 已取消 / 任意 id 均返回成功，无副作用
        state.cancel_recovery_rotation("nonexistent").unwrap();
        state
            .cancel_recovery_rotation(&prepared.rotation_id)
            .unwrap();
        assert_eq!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            before
        );
    }

    #[test]
    fn recovery_rotation_commit_switches_key_and_generation() {
        let (_tmp, state, old_rec) = state_with_vault();
        let before = std::fs::read(storage::vault_path(&state.data_dir())).unwrap();
        let backups_before = state.list_backups().unwrap().len();
        std::fs::write(lock_guard::lock_guard_path(&state.data_dir()), b"{}").unwrap();

        let prepared = state.regenerate_recovery_key("pw", fast()).unwrap();
        let committed = state
            .commit_recovery_rotation(&prepared.rotation_id)
            .unwrap();
        assert_eq!(committed.generation, 2);
        assert!(committed.has_recovery);

        // 主文件变化 + 旧主文件进入备份
        let after = std::fs::read(storage::vault_path(&state.data_dir())).unwrap();
        assert_ne!(after, before);
        assert_eq!(state.list_backups().unwrap().len(), backups_before + 1);
        assert!(
            backup_bytes(&state).iter().any(|b| b == &before),
            "commit 前旧主文件应进入 backups 目录"
        );
        assert_eq!(vault::parse_container(&after).unwrap().header.generation, 2);
        assert!(
            !lock_guard::lock_guard_path(&state.data_dir()).exists(),
            "commit 成功后应清除旧的失败计数"
        );

        // 旧恢复密钥失效，新恢复密钥有效，主密码仍可用
        assert_eq!(
            state.unlock_recovery(&old_rec).unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );
        let unlocked = state.unlock_recovery(&prepared.new_recovery_key).unwrap();
        assert_eq!(unlocked.generation, 2);
        assert!(unlocked.has_recovery);
        assert_eq!(
            unlocked.doc.tabs[0].lines[0].text.as_deref(),
            Some("基线正文")
        );

        // 会话已切到新 DEK：直接 save_vault 成功，之后用主密码解锁可见新内容
        state.save_vault(sample_doc("提交后正文")).unwrap();
        let unlocked = state.unlock_password("pw").unwrap();
        assert_eq!(unlocked.generation, 2);
        assert_eq!(
            unlocked.doc.tabs[0].lines[0].text.as_deref(),
            Some("提交后正文")
        );

        // 同一 rotationId 再次 commit → ROTATION_NOT_FOUND
        assert_eq!(
            state
                .commit_recovery_rotation(&prepared.rotation_id)
                .unwrap_err(),
            AppError::RotationNotFound
        );
    }

    #[test]
    fn recovery_rotation_pending_invalidated_by_other_operations() {
        // lock_vault
        let (_tmp, state, old_rec) = state_with_vault();
        let before = std::fs::read(storage::vault_path(&state.data_dir())).unwrap();
        let prepared = state.regenerate_recovery_key("pw", fast()).unwrap();
        state.lock_vault();
        assert_eq!(
            state
                .commit_recovery_rotation(&prepared.rotation_id)
                .unwrap_err(),
            AppError::RotationNotFound
        );
        assert_eq!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            before
        );
        assert!(state.unlock_recovery(&old_rec).is_ok());
        assert_eq!(
            state
                .unlock_recovery(&prepared.new_recovery_key)
                .unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );
        assert_eq!(
            state.regenerate_recovery_key("pw", fast()).unwrap_err(),
            AppError::Locked
        );

        // save_vault（成功会清 pending；旧密钥保持有效）
        let (_tmp, state, old_rec) = state_with_vault();
        let prepared = state.regenerate_recovery_key("pw", fast()).unwrap();
        state.save_vault(sample_doc("另存正文")).unwrap();
        assert_eq!(
            state
                .commit_recovery_rotation(&prepared.rotation_id)
                .unwrap_err(),
            AppError::RotationNotFound
        );
        assert!(state.unlock_recovery(&old_rec).is_ok());
        assert_eq!(
            state.unlock_password("pw").unwrap().doc.tabs[0].lines[0]
                .text
                .as_deref(),
            Some("另存正文")
        );

        // restore_backup（成功会清 pending）
        let (_tmp, state, old_rec) = state_with_vault();
        let backup = state.list_backups().unwrap().into_iter().next().unwrap();
        let prepared = state.regenerate_recovery_key("pw", fast()).unwrap();
        let restored = state
            .restore_backup(&backup.name, CredentialKind::Password, "pw")
            .unwrap();
        assert_eq!(
            state
                .commit_recovery_rotation(&prepared.rotation_id)
                .unwrap_err(),
            AppError::RotationNotFound
        );
        assert!(state.unlock_recovery(&old_rec).is_ok());
        assert_eq!(
            vault::parse_container(&std::fs::read(storage::vault_path(&state.data_dir())).unwrap())
                .unwrap()
                .header
                .generation,
            restored.generation
        );

        // reset_with_recovery（成功会清 pending；旧密钥已随之失效）
        let (_tmp, state, old_rec) = state_with_vault();
        let prepared = state.regenerate_recovery_key("pw", fast()).unwrap();
        let reset = state
            .reset_with_recovery(&old_rec, "newpw", fast())
            .unwrap();
        assert_eq!(reset.generation, 2);
        assert_eq!(
            state
                .commit_recovery_rotation(&prepared.rotation_id)
                .unwrap_err(),
            AppError::RotationNotFound
        );
        assert_eq!(
            state.unlock_recovery(&old_rec).unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );
        assert_eq!(
            state
                .unlock_recovery(&reset.new_recovery_key)
                .unwrap()
                .generation,
            2
        );
        assert!(state.unlock_password("newpw").is_ok());

        // change_password（成功会清 pending）
        let (_tmp, state, _old_rec) = state_with_vault();
        let prepared = state.regenerate_recovery_key("pw", fast()).unwrap();
        let changed = state.change_password("pw", "newpw", fast()).unwrap();
        assert_eq!(changed.generation, 2);
        assert_eq!(
            state
                .commit_recovery_rotation(&prepared.rotation_id)
                .unwrap_err(),
            AppError::RotationNotFound
        );
        assert!(state.unlock_password("newpw").is_ok());
        assert_eq!(
            state
                .unlock_recovery(&changed.new_recovery_key)
                .unwrap()
                .generation,
            2
        );

        // 再次 prepare 替换旧 pending：旧 rotationId → ROTATION_NOT_FOUND；旧 / 新密钥均未生效
        let (_tmp, state, old_rec) = state_with_vault();
        let before = std::fs::read(storage::vault_path(&state.data_dir())).unwrap();
        let prepared1 = state.regenerate_recovery_key("pw", fast()).unwrap();
        let prepared2 = state.regenerate_recovery_key("pw", fast()).unwrap();
        assert_ne!(prepared1.rotation_id, prepared2.rotation_id);
        assert_eq!(
            state
                .commit_recovery_rotation(&prepared1.rotation_id)
                .unwrap_err(),
            AppError::RotationNotFound
        );
        assert_eq!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            before
        );
        assert!(state.unlock_recovery(&old_rec).is_ok());
        assert_eq!(
            state
                .unlock_recovery(&prepared1.new_recovery_key)
                .unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );
        assert_eq!(
            state
                .unlock_recovery(&prepared2.new_recovery_key)
                .unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );
    }

    #[test]
    fn recovery_rotation_wrong_password_no_pending() {
        let (_tmp, state, old_rec) = state_with_vault();
        let before = std::fs::read(storage::vault_path(&state.data_dir())).unwrap();
        let backups_before = state.list_backups().unwrap().len();

        assert_eq!(
            state.regenerate_recovery_key("wrong", fast()).unwrap_err(),
            AppError::WrongPassword
        );
        assert_eq!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            before
        );
        assert_eq!(state.list_backups().unwrap().len(), backups_before);
        assert_eq!(
            state.commit_recovery_rotation("whatever").unwrap_err(),
            AppError::RotationNotFound
        );
        assert!(state.unlock_recovery(&old_rec).is_ok());

        // 已有 pending 时再次 prepare 输错密码：旧 pending 也被丢弃
        let prepared = state.regenerate_recovery_key("pw", fast()).unwrap();
        assert_eq!(
            state.generate_recovery_key("wrong", fast()).unwrap_err(),
            AppError::WrongPassword
        );
        assert_eq!(
            state
                .commit_recovery_rotation(&prepared.rotation_id)
                .unwrap_err(),
            AppError::RotationNotFound
        );
        assert_eq!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            before
        );

        // 未解锁会话 → LOCKED（优先于密码校验）
        state.lock_vault();
        assert_eq!(
            state.regenerate_recovery_key("pw", fast()).unwrap_err(),
            AppError::Locked
        );
    }

    #[test]
    fn recovery_rotation_expires_after_ttl() {
        let (_tmp, state, old_rec) = state_with_vault();
        let before = std::fs::read(storage::vault_path(&state.data_dir())).unwrap();
        let prepared = state.regenerate_recovery_key("pw", fast()).unwrap();
        {
            let mut guard = state.lock_pending_rotation();
            let pending = guard.as_mut().unwrap();
            pending.created_at = time::OffsetDateTime::now_utc()
                - RECOVERY_ROTATION_TTL
                - time::Duration::seconds(1);
        }
        assert_eq!(
            state
                .commit_recovery_rotation(&prepared.rotation_id)
                .unwrap_err(),
            AppError::RotationInvalid
        );
        // 过期 pending 已丢弃：再次 commit → ROTATION_NOT_FOUND
        assert_eq!(
            state
                .commit_recovery_rotation(&prepared.rotation_id)
                .unwrap_err(),
            AppError::RotationNotFound
        );
        assert_eq!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            before
        );
        assert!(state.unlock_recovery(&old_rec).is_ok());
        assert_eq!(
            state
                .unlock_recovery(&prepared.new_recovery_key)
                .unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );
    }

    #[test]
    fn recovery_rotation_invalid_when_doc_or_file_changes() {
        // 会话文档在 prepare 后变化（未保存改动）：指纹不匹配 → ROTATION_INVALID
        let (_tmp, state, old_rec) = state_with_vault();
        let before = std::fs::read(storage::vault_path(&state.data_dir())).unwrap();
        let prepared = state.regenerate_recovery_key("pw", fast()).unwrap();
        {
            let mut guard = state.lock_session();
            let session = guard.as_mut().unwrap();
            session.set_doc(sample_doc("会话内未保存改动"));
        }
        assert_eq!(
            state
                .commit_recovery_rotation(&prepared.rotation_id)
                .unwrap_err(),
            AppError::RotationInvalid
        );
        assert_eq!(
            state
                .commit_recovery_rotation(&prepared.rotation_id)
                .unwrap_err(),
            AppError::RotationNotFound
        );
        assert_eq!(
            std::fs::read(storage::vault_path(&state.data_dir())).unwrap(),
            before
        );
        assert!(state.unlock_recovery(&old_rec).is_ok());
        assert_eq!(
            state
                .unlock_recovery(&prepared.new_recovery_key)
                .unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );

        // 磁盘主文件在 prepare 后被外部改写（会话不变）：sha256 不匹配 → ROTATION_INVALID
        let (_tmp, state, old_rec) = state_with_vault();
        let before = std::fs::read(storage::vault_path(&state.data_dir())).unwrap();
        let prepared = state.regenerate_recovery_key("pw", fast()).unwrap();
        let mut header = snap_header(&state);
        header["updated_at"] = json!("2026-12-29T00:00:00Z");
        write_header_value(&state, &header);
        assert_eq!(
            state
                .commit_recovery_rotation(&prepared.rotation_id)
                .unwrap_err(),
            AppError::RotationInvalid
        );
        assert_eq!(
            state
                .commit_recovery_rotation(&prepared.rotation_id)
                .unwrap_err(),
            AppError::RotationNotFound
        );
        // 主文件仍为外部改写后的版本（commit 未写入 pending 字节）；还原后旧密钥仍有效
        std::fs::write(storage::vault_path(&state.data_dir()), &before).unwrap();
        assert!(state.unlock_recovery(&old_rec).is_ok());
        assert_eq!(
            state
                .unlock_recovery(&prepared.new_recovery_key)
                .unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );
    }

    #[test]
    fn result_shapes_use_camel_case() {
        let v = serde_json::to_value(UnlockResult {
            doc: VaultDoc::empty("2026-12-28T00:00:00Z"),
            has_recovery: true,
            generation: 1,
            vault_id: "abc".into(),
        })
        .unwrap();
        assert_eq!(v["hasRecovery"], true);
        assert_eq!(v["vaultId"], "abc");
        assert_eq!(v["generation"], 1);
        assert!(v.get("doc").is_some());

        let v = serde_json::to_value(RotationResult {
            doc: VaultDoc::empty("2026-12-28T00:00:00Z"),
            new_recovery_key: "AAAA".into(),
            generation: 2,
            kdf: KdfInfo {
                alg: "argon2id".into(),
                m_kib: 65536,
                t: 3,
                p: 1,
                in_range: Some(true),
            },
        })
        .unwrap();
        assert_eq!(v["newRecoveryKey"], "AAAA");
        assert_eq!(v["kdf"]["mKib"], 65536);
        assert_eq!(v["kdf"]["inRange"], true);

        let v = serde_json::to_value(RecoveryPrepareResult {
            rotation_id: "0123456789abcdef0123456789abcdef".into(),
            new_recovery_key: "BBBB-CCCC".into(),
            has_recovery: true,
            kdf: KdfInfo {
                alg: "argon2id".into(),
                m_kib: 65536,
                t: 3,
                p: 1,
                in_range: Some(false),
            },
        })
        .unwrap();
        assert_eq!(v["rotationId"], "0123456789abcdef0123456789abcdef");
        assert_eq!(v["newRecoveryKey"], "BBBB-CCCC");
        assert_eq!(v["hasRecovery"], true);
        assert_eq!(v["kdf"]["inRange"], false);

        let v = serde_json::to_value(CommitRecoveryResult {
            generation: 3,
            has_recovery: true,
        })
        .unwrap();
        assert_eq!(v["generation"], 3);
        assert_eq!(v["hasRecovery"], true);
        assert_eq!(v.as_object().unwrap().len(), 2);

        let v = serde_json::to_value(SaveResult {
            updated_at: "2026-12-28T00:00:00Z".into(),
            generation: 1,
        })
        .unwrap();
        assert_eq!(v["updatedAt"], "2026-12-28T00:00:00Z");

        let v = serde_json::to_value(CreateResult {
            doc: VaultDoc::empty("t"),
            recovery_key: Some("K".into()),
            kdf: KdfInfo {
                alg: "argon2id".into(),
                m_kib: 8192,
                t: 1,
                p: 1,
                in_range: Some(false),
            },
        })
        .unwrap();
        assert_eq!(v["recoveryKey"], "K");
        assert_eq!(v["kdf"]["inRange"], false);
        assert_eq!(v["kdf"]["alg"], "argon2id");
    }

    // ---- 并发 / 竞态 ----

    /// 校验会话与主文件一致：header vault_id/generation 与会话一致，主文件 payload 用会话 DEK 解出等于会话文档。
    fn assert_state_coherent(state: &AppState) {
        let guard = state.lock_session();
        let session = guard.as_ref().expect("session");
        let bytes = state.read_vault_bytes().unwrap();
        let parsed = vault::parse_container(&bytes).unwrap();
        assert_eq!(parsed.header.vault_id, session.vault_id);
        assert_eq!(parsed.header.generation, session.generation);
        let doc = parsed.decrypt_payload(session.dek()).unwrap();
        assert_eq!(doc, session.doc);
    }

    #[test]
    fn save_between_recovery_prepare_and_commit_rejects_and_keeps_new_content_rv4() {
        let (_tmp, state) = new_state();
        let created = state.create_vault("pw", true, fast()).unwrap();
        let old_key = created.recovery_key.clone().unwrap();
        let prepared = state.regenerate_recovery_key("pw", fast()).unwrap();
        // prepare 后另一路保存写入新内容
        let saved_doc = sample_doc("edited-during-rotation");
        state.save_vault(saved_doc.clone()).unwrap();
        let err = state
            .commit_recovery_rotation(&prepared.rotation_id)
            .unwrap_err();
        assert!(
            matches!(err, AppError::RotationNotFound | AppError::RotationInvalid),
            "commit 必须拒绝（轮换失效 / 账册已变化）：{err:?}"
        );
        // 新内容保留
        let unlocked = state.unlock_password("pw").unwrap();
        let mut expected = saved_doc;
        expected.updated_at = unlocked.doc.updated_at.clone();
        assert_eq!(unlocked.doc, expected);
        // 旧恢复密钥仍有效（轮换未生效）
        assert!(state.unlock_recovery(&old_key).is_ok());
        assert_state_coherent(&state);
    }

    #[test]
    fn restore_backup_concurrent_with_save_keeps_state_coherent_rv4() {
        use std::sync::{Arc, Barrier};
        let (_tmp, state) = new_state();
        state.create_vault("pw", false, fast()).unwrap();
        let doc1 = sample_doc("v1-backup-source");
        state.save_vault(doc1).unwrap();
        // 再保存一次：新生成的备份是上一版主文件（含 v1-backup-source）
        state.save_vault(sample_doc("v2-current")).unwrap();
        let backups = state.list_backups().unwrap();
        let backup_v1 = backups[0].name.clone();
        let state = Arc::new(state);
        let barrier = Arc::new(Barrier::new(2));
        let s1 = Arc::clone(&state);
        let b1 = Arc::clone(&barrier);
        let bn = backup_v1.clone();
        let h1 = std::thread::spawn(move || {
            b1.wait();
            s1.restore_backup(&bn, CredentialKind::Password, "pw")
        });
        let s2 = Arc::clone(&state);
        let b2 = Arc::clone(&barrier);
        let doc3 = sample_doc("v3-concurrent-save");
        let d3 = doc3.clone();
        let h2 = std::thread::spawn(move || {
            b2.wait();
            s2.save_vault(d3)
        });
        let r1 = h1.join().unwrap();
        let r2 = h2.join().unwrap();
        assert!(r1.is_ok(), "restore 应成功：{:?}", r1.as_ref().err());
        // 恢复与保存串行；若恢复先拿到锁，随后 save_vault 必须返回 LOCKED；
        // 若保存先完成，restore 随后覆盖主文件并清空会话。
        match &r2 {
            Ok(_) => {}
            Err(AppError::Locked) => {}
            other => panic!("save 只能是 Ok 或 Locked：{other:?}"),
        }
        assert!(state.lock_session().is_none(), "恢复成功后不安装会话");
        // 最终主文件必须是恢复的备份文档
        let main_parsed =
            vault::parse_container(&std::fs::read(storage::vault_path(&state.data_dir())).unwrap())
                .unwrap();
        let main_unlocked = main_parsed.unlock_password(b"pw").unwrap();
        assert_eq!(
            main_unlocked.doc.tabs[0].lines[0].text.as_deref(),
            Some("v1-backup-source"),
            "最终主文件应为恢复的文档"
        );
        let _ = main_unlocked;
        if r2.is_err() {
            // 恢复先完成：save 被拒绝，恢复后的旧备份仍在
            assert!(storage::read_backup(&state.data_dir(), &backup_v1).is_ok());
        } else {
            // 保存先完成、恢复后完成：v3（保存的数据）必须留在备份中（留底 / 滚动备份）
            let mut found_v3 = false;
            for b in state.list_backups().unwrap() {
                let bytes = storage::read_backup(&state.data_dir(), &b.name).unwrap();
                if let Ok(parsed) = vault::parse_container(&bytes) {
                    if let Ok(u) = parsed.unlock_password(b"pw") {
                        if u.doc.tabs[0].lines[0].text.as_deref() == Some("v3-concurrent-save") {
                            found_v3 = true;
                            break;
                        }
                    }
                }
            }
            assert!(found_v3, "恢复覆盖前保存的内容必须保留在备份中");
        }
    }

    #[test]
    fn change_password_concurrent_with_save_preserves_edit_rv4() {
        use std::sync::{Arc, Barrier};
        let (_tmp, state) = new_state();
        state.create_vault("pw", false, fast()).unwrap();
        let state = Arc::new(state);
        let barrier = Arc::new(Barrier::new(2));
        let s1 = Arc::clone(&state);
        let b1 = Arc::clone(&barrier);
        let h1 = std::thread::spawn(move || {
            b1.wait();
            s1.change_password("pw", "pw-new", fast())
        });
        let s2 = Arc::clone(&state);
        let b2 = Arc::clone(&barrier);
        let doc = sample_doc("edit-during-password-change");
        let d = doc.clone();
        let h2 = std::thread::spawn(move || {
            b2.wait();
            s2.save_vault(d)
        });
        let r1 = h1.join().unwrap();
        let r2 = h2.join().unwrap();
        assert!(
            r1.is_ok(),
            "change_password 应成功：{:?}",
            r1.as_ref().err()
        );
        assert!(r2.is_ok(), "save 应成功：{:?}", r2.as_ref().err());
        assert_state_coherent(&state);
        let unlocked = state.unlock_password("pw-new").unwrap();
        let mut expected = doc;
        expected.updated_at = unlocked.doc.updated_at.clone();
        assert_eq!(unlocked.doc, expected, "改密码期间保存的编辑不得丢失");
    }

    #[test]
    fn reset_with_recovery_concurrent_with_save_preserves_edit_rv4() {
        use std::sync::{Arc, Barrier};
        let (_tmp, state) = new_state();
        let created = state.create_vault("pw", true, fast()).unwrap();
        let key = created.recovery_key.unwrap();
        let state = Arc::new(state);
        let barrier = Arc::new(Barrier::new(2));
        let s1 = Arc::clone(&state);
        let b1 = Arc::clone(&barrier);
        let h1 = std::thread::spawn(move || {
            b1.wait();
            s1.reset_with_recovery(&key, "pw-new", fast())
        });
        let s2 = Arc::clone(&state);
        let b2 = Arc::clone(&barrier);
        let doc = sample_doc("edit-during-recovery-reset");
        let d = doc.clone();
        let h2 = std::thread::spawn(move || {
            b2.wait();
            s2.save_vault(d)
        });
        let r1 = h1.join().unwrap();
        let r2 = h2.join().unwrap();
        assert!(r1.is_ok(), "reset 应成功：{:?}", r1.as_ref().err());
        assert!(r2.is_ok(), "save 应成功：{:?}", r2.as_ref().err());
        assert_state_coherent(&state);
        let unlocked = state.unlock_password("pw-new").unwrap();
        let mut expected = doc;
        expected.updated_at = unlocked.doc.updated_at.clone();
        assert_eq!(unlocked.doc, expected, "恢复重置期间保存的编辑不得丢失");
    }

    // ---- result structs redact sensitive fields in Debug ----

    #[test]
    fn result_debug_redacts_doc_and_recovery_key_rv12c() {
        let (_tmp, state) = new_state();
        let created = state.create_vault("pw", true, fast()).unwrap();
        let key = created.recovery_key.clone().unwrap();
        let dbg = format!("{created:?}");
        assert!(!dbg.contains(&key), "CreateResult Debug 不得含恢复密钥");
        assert!(dbg.contains("<redacted>"));

        let secret_text = "TOP-SECRET-LINE-TEXT";
        state.save_vault(sample_doc(secret_text)).unwrap();
        let unlocked = state.unlock_password("pw").unwrap();
        let dbg = format!("{unlocked:?}");
        assert!(
            !dbg.contains(secret_text),
            "UnlockResult Debug 不得含明文文档"
        );
        assert!(dbg.contains("<redacted>"));

        let step = state.unlock_recovery(&key).unwrap();
        let dbg = format!("{step:?}");
        assert!(!dbg.contains(secret_text));

        let prepared = state.regenerate_recovery_key("pw", fast()).unwrap();
        let new_key = prepared.new_recovery_key.clone();
        let dbg = format!("{prepared:?}");
        assert!(
            !dbg.contains(&new_key),
            "RecoveryPrepareResult Debug 不得含新恢复密钥"
        );
        assert!(dbg.contains("<redacted>"));

        let rotation = state.change_password("pw", "pw2", fast()).unwrap();
        let rot_key = rotation.new_recovery_key.clone();
        let dbg = format!("{rotation:?}");
        assert!(
            !dbg.contains(&rot_key),
            "RotationResult Debug 不得含恢复密钥"
        );
        assert!(
            !dbg.contains(secret_text),
            "RotationResult Debug 不得含明文文档"
        );
    }

    // ---- reject create/unlock before the first-run data directory is confirmed ----

    #[test]
    fn first_run_unconfirmed_blocks_create_and_unlock_rv12d() {
        let tmp = tempfile::tempdir().unwrap();
        let default_dir = tmp.path().join("default");
        let resolved = ResolvedDataDir {
            path: default_dir.clone(),
            is_custom: false,
            default_path: default_dir.clone(),
            custom_unavailable: false,
            custom_path: None,
            first_run: true,
        };
        let state = AppState::init(resolved).unwrap();
        for res in [
            state.create_vault("pw", false, fast()).map(|_| ()),
            state.unlock_password("pw").map(|_| ()),
            state.unlock_recovery("AAAA-BBBB-CCCC").map(|_| ()),
        ] {
            match res {
                Err(AppError::InvalidInput(msg)) => {
                    assert!(msg.contains("尚未确认数据目录"), "unexpected msg: {msg}");
                }
                other => panic!("first_run 未确认前应拒绝：{other:?}"),
            }
        }
        assert!(!default_dir.exists(), "未确认前不得创建默认目录");

        // 确认自定义目录后可正常创建 / 解锁；默认目录仍不被创建
        let custom = tmp.path().join("custom");
        let ptr = tmp.path().join("roaming").join("xin-lock-lite");
        let res = state
            .confirm_first_run_data_dir(Some(&custom.to_string_lossy()), &ptr)
            .unwrap();
        assert_eq!(res.mode, "custom");
        assert!(!default_dir.exists(), "选择自定义后默认目录不被创建");
        assert!(state.create_vault("pw", false, fast()).is_ok());
        assert!(state.unlock_password("pw").is_ok());
        assert!(custom.join(storage::VAULT_FILENAME).is_file());
    }

    #[test]
    fn restore_backup_guard_locked_rejects_correct_password_without_kdf_r1() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::sync::Arc;
        let (_tmp, state, _rec) = state_with_vault();
        let backups = state.list_backups().unwrap();
        assert!(!backups.is_empty(), "保存后应有备份可恢复");
        let backup_name = backups[0].name.clone();
        let now = Arc::new(AtomicU64::new(1_000_000));
        let reader = now.clone();
        state.set_clock_for_tests(move || reader.load(Ordering::SeqCst));
        for fail in 1..=10u64 {
            if fail > 1 {
                now.fetch_add(400_000, Ordering::SeqCst);
            }
            let err = state.unlock_password("bad").unwrap_err();
            if fail == 10 {
                assert_eq!(
                    err,
                    AppError::PasswordLocked,
                    "第 {fail} 次失败应停用主密码"
                );
            } else if fail >= 5 {
                assert!(
                    matches!(err, AppError::TooManyAttempts { .. }),
                    "第 {fail} 次失败应进入冷却: {err:?}"
                );
            } else {
                assert_eq!(err, AppError::WrongPassword, "第 {fail} 次失败");
            }
        }
        let before = state.kdf_calls.load(Ordering::SeqCst);
        let err = state
            .restore_backup(&backup_name, CredentialKind::Password, "pw")
            .unwrap_err();
        assert_eq!(
            err,
            AppError::PasswordLocked,
            "restore 密码分支在停用状态应直接拒绝"
        );
        assert_eq!(
            state.kdf_calls.load(Ordering::SeqCst),
            before,
            "停用状态不得执行密码 KDF"
        );
    }

    #[test]
    fn data_dir_change_and_reset_serialize_with_session_lock_r5() {
        use std::sync::mpsc;
        use std::time::Duration;
        let (tmp, state, _rec) = state_with_vault();
        let target = tmp.path().join("custom-data");
        let pointer_dir = tmp.path().join("roaming");
        let target_s = target.to_string_lossy().into_owned();
        let target_arg = target_s.clone();
        let ptr = pointer_dir.clone();
        let state_ref = &state;
        let outcome = std::thread::scope(|scope| {
            let held = state.lock_session();
            let (started_tx, started_rx) = mpsc::channel();
            let (done_tx, done_rx) = mpsc::channel();
            let handle = scope.spawn(move || {
                started_tx.send(()).unwrap();
                let r = state_ref.change_data_dir_locked(&target_arg, &ptr);
                let _ = done_tx.send(());
                r
            });
            started_rx.recv().unwrap();
            assert!(
                done_rx.recv_timeout(Duration::from_millis(200)).is_err(),
                "数据目录切换必须等待会话锁释放"
            );
            drop(held);
            assert!(
                done_rx.recv_timeout(Duration::from_secs(5)).is_ok(),
                "释放会话锁后切换应完成"
            );
            handle.join().unwrap().unwrap()
        });
        assert_eq!(outcome, DirSwitchOutcome::Migrated);
        assert!(storage::vault_path(&target).is_file());
        assert_eq!(
            storage::read_pointer(&pointer_dir).unwrap().as_deref(),
            Some(target_s.as_str())
        );
    }

    #[test]
    fn reset_data_dir_serializes_with_session_lock_r5() {
        use std::sync::mpsc;
        use std::time::Duration;
        let (tmp, state, _rec) = state_with_vault();
        let pointer_dir = tmp.path().join("roaming");
        let ptr = pointer_dir.clone();
        let state_ref = &state;
        let outcome = std::thread::scope(|scope| {
            let held = state.lock_session();
            let (started_tx, started_rx) = mpsc::channel();
            let (done_tx, done_rx) = mpsc::channel();
            let handle = scope.spawn(move || {
                started_tx.send(()).unwrap();
                let r = state_ref.reset_data_dir_locked(&ptr);
                let _ = done_tx.send(());
                r
            });
            started_rx.recv().unwrap();
            assert!(
                done_rx.recv_timeout(Duration::from_millis(200)).is_err(),
                "恢复默认目录必须等待会话锁释放"
            );
            drop(held);
            assert!(done_rx.recv_timeout(Duration::from_secs(5)).is_ok());
            handle.join().unwrap().unwrap()
        });
        assert_eq!(outcome, DirSwitchOutcome::Same);
    }

    #[test]
    fn change_password_requires_unlocked_session_and_reuses_guard_r8() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::sync::Arc;
        let (_tmp, state, _rec) = state_with_vault();
        state.lock_vault();
        assert_eq!(
            state.change_password("pw", "new-pw", fast()).unwrap_err(),
            AppError::Locked,
            "锁定状态不得修改主密码"
        );
        assert!(state.unlock_password("pw").is_ok());

        let now = Arc::new(AtomicU64::new(1_000_000));
        let reader = now.clone();
        state.set_clock_for_tests(move || reader.load(Ordering::SeqCst));
        for fail in 1..=5u64 {
            if fail > 1 {
                now.fetch_add(400_000, Ordering::SeqCst);
            }
            let err = state
                .change_password("wrong", "new-pw", fast())
                .unwrap_err();
            if fail < 5 {
                assert_eq!(err, AppError::WrongPassword, "第 {fail} 次旧密码错误");
            } else {
                assert!(
                    matches!(
                        err,
                        AppError::TooManyAttempts {
                            retry_after_sec: 15
                        }
                    ),
                    "第 5 次应冷却 15s: {err:?}"
                );
            }
        }
        let before = state.kdf_calls.load(Ordering::SeqCst);
        let err = state.change_password("pw", "new-pw", fast()).unwrap_err();
        assert!(
            matches!(
                err,
                AppError::TooManyAttempts {
                    retry_after_sec: 15
                }
            ),
            "冷却中即使旧密码正确也应拒绝: {err:?}"
        );
        assert_eq!(
            state.kdf_calls.load(Ordering::SeqCst),
            before,
            "冷却中不得执行密码 KDF"
        );

        now.fetch_add(15_000, Ordering::SeqCst);
        assert!(state.change_password("pw", "new-pw", fast()).is_ok());
        let guard = state.get_lock_state();
        assert_eq!(guard.fails, 0, "改密成功应清除失败计数");
        assert!(!guard.locked);
        assert_eq!(guard.cooldown_sec, 0);

        state.lock_vault();
        assert!(state.unlock_password("new-pw").is_ok());
        assert_eq!(
            state.unlock_password("old-wrong").unwrap_err(),
            AppError::WrongPassword
        );
    }

    #[test]
    fn create_vault_concurrent_only_one_succeeds_and_no_tmp_residue_r9() {
        use std::sync::Barrier;
        let (_tmp, state) = new_state();
        let barrier = Barrier::new(2);
        let state_ref = &state;
        let results = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..2)
                .map(|_| {
                    let b = &barrier;
                    let st = state_ref;
                    scope.spawn(move || {
                        b.wait();
                        st.create_vault("pw", true, fast()).map(|_| ())
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|h| h.join().unwrap())
                .collect::<Vec<_>>()
        });
        let ok = results.iter().filter(|r| r.is_ok()).count();
        let exists = results
            .iter()
            .filter(|r| matches!(r, Err(AppError::VaultExists)))
            .count();
        assert_eq!((ok, exists), (1, 1), "并发创建应仅一个成功: {results:?}");
        let dir = state.data_dir();
        assert!(
            !storage::vault_tmp_path(&dir).exists(),
            "并发创建失败方不得遗留 .tmp"
        );
        assert!(
            state.list_backups().unwrap().is_empty(),
            "创建阶段不应产生备份"
        );
    }
}
