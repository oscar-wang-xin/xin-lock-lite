//! 锁屏本地防暴力破解（sidecar `lock-guard.json`）。
//!
//! 规则
//! - 主密码解锁屏连续失败计数 `fails` 持久化在数据目录下独立的 `lock-guard.json`；
//! - 1–4 次：不冷却；5/6/7/8/9 次：冷却 15/30/60/120/300 秒；
//! - 已设恢复密钥：第 10 次起永久停用主密码解锁（只能恢复密钥重置）；`fails` 继续累加；
//! - 未设恢复密钥：第 10 次及以后只冷却 300 秒（封顶），永不永久停用；
//! - 冷却使用绝对时间戳 `cooldown_until_ms`：时钟回拨只延长、不解除；时钟前拨可缩短（本地限制；时钟被前拨可缩短冷却）。
//!
//! 威胁边界：本地减速带，删除 `lock-guard.json` 即可绕过；离线副本不受影响；
//! 真正的防护是 Argon2id + 强主密码。本模块不改变加密算法、容器格式或数据目录规则。

use crate::error::AppError;
use crate::storage;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// 独立 sidecar 文件名（不并入 `config.json`）。
pub const LOCK_GUARD_FILENAME: &str = "lock-guard.json";
/// 第 1–4 次错误不冷却。
pub const FAIL_FREE_MAX: u64 = 4;
/// 连续第 10 次错误：已设恢复密钥时停用主密码解锁。
pub const LOCKOUT_FAILS: u64 = 10;
/// 第 5 / 6 / 7 / 8 / 9 次错误后的冷却秒数；第 10 次及以后（未设恢复密钥）封顶 300 秒。
pub const COOLDOWN_SECS: [u64; 5] = [15, 30, 60, 120, 300];

/// 持久化的连续失败状态（JSON 字段名固定为 snake_case，固定字段）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct LockGuard {
    pub vault_id: String,
    pub fails: u64,
    pub cooldown_until_ms: u64,
    pub cooldown_sec: u64,
    pub last_fail_at_ms: u64,
}

impl LockGuard {
    /// 当前账册的干净状态（视为 0 次失败）。
    pub fn fresh(vault_id: &str) -> Self {
        Self {
            vault_id: vault_id.to_string(),
            fails: 0,
            cooldown_until_ms: 0,
            cooldown_sec: 0,
            last_fail_at_ms: 0,
        }
    }

    /// 是否停用主密码解锁：仅当已设恢复密钥且 fails >= 10。
    pub fn is_locked(&self, has_recovery: bool) -> bool {
        has_recovery && self.fails >= LOCKOUT_FAILS
    }

    /// 距离冷却结束的毫秒数（饱和减；到期 / 时钟前拨后为 0）。
    pub fn remaining_ms(&self, now_ms: u64) -> u64 {
        self.cooldown_until_ms.saturating_sub(now_ms)
    }

    /// 冷却剩余秒数（向上取整；到期为 0）。
    pub fn retry_after_sec(&self, now_ms: u64) -> u64 {
        let rem = self.remaining_ms(now_ms);
        if rem == 0 {
            0
        } else {
            rem.saturating_add(999) / 1000
        }
    }
}

pub fn lock_guard_path(data_dir: &Path) -> PathBuf {
    data_dir.join(LOCK_GUARD_FILENAME)
}

/// 当前 epoch 毫秒（生产时钟）。
pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 第 `fails` 次失败后的冷却秒数（1–4 → 0；5→15，6→30，7→60，8→120，9 及以后→300）。
pub fn cooldown_sec_for_fails(fails: u64) -> u64 {
    if fails <= FAIL_FREE_MAX {
        return 0;
    }
    let idx = (fails - (FAIL_FREE_MAX + 1)) as usize;
    COOLDOWN_SECS[idx.min(COOLDOWN_SECS.len() - 1)]
}

/// 原始读取 sidecar；不存在 / 损坏 / 非法 JSON / 字段缺失或类型不对 → `None`（视为 0）。
pub fn read_file(data_dir: &Path) -> Option<LockGuard> {
    let bytes = fs::read(lock_guard_path(data_dir)).ok()?;
    serde_json::from_slice::<LockGuard>(&bytes).ok()
}

/// 读取当前账册的 guard 状态：`vault_id` 与当前账册 header 不一致 → 视为 0。
pub fn load(data_dir: &Path, vault_id: &str) -> LockGuard {
    match read_file(data_dir) {
        Some(g) if g.vault_id == vault_id => g,
        _ => LockGuard::fresh(vault_id),
    }
}

/// 原子写 sidecar（`lock-guard.json.tmp` → fsync → rename，沿用 `storage::atomic_write_file`）。
pub fn save(data_dir: &Path, guard: &LockGuard) -> Result<(), AppError> {
    let bytes = serde_json::to_vec(guard).map_err(storage::io_err)?;
    storage::atomic_write_file(&lock_guard_path(data_dir), &bytes)
}

/// 删除 sidecar（忽略 NotFound）；同时尽力清理遗留 tmp。
pub fn clear(data_dir: &Path) -> Result<(), AppError> {
    let path = lock_guard_path(data_dir);
    match fs::remove_file(&path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(storage::io_err(e)),
    }
    let mut tmp = path.into_os_string();
    tmp.push(".tmp");
    let _ = fs::remove_file(PathBuf::from(tmp));
    Ok(())
}

/// 计算一次错误主密码尝试后的新状态（纯函数；由调用方在 guard 互斥锁内读写）。
///
/// - `fails` 继续累加（冷却 / 停用期间也累加；冷却中提交由调用方直接拒绝、不调用本函数）；
/// - 第 5–9 次（以及未设恢复密钥的第 10 次起）设置绝对 `cooldown_until_ms`；
/// - 时钟回拨只延长不解除：新截止时间取 `max(now + sec, 既有未到期的 cooldown_until_ms)`。
pub fn next_failure(prev: &LockGuard, vault_id: &str, now_ms: u64) -> LockGuard {
    let fails = prev.fails.saturating_add(1);
    let sec = cooldown_sec_for_fails(fails);
    let mut next = LockGuard {
        vault_id: vault_id.to_string(),
        fails,
        cooldown_sec: 0,
        cooldown_until_ms: 0,
        last_fail_at_ms: now_ms,
    };
    if sec > 0 {
        next.cooldown_sec = sec;
        let candidate = now_ms.saturating_add(sec.saturating_mul(1000));
        // 时钟回拨：若既有截止时间仍在未来，不得缩短 / 解除。
        next.cooldown_until_ms = candidate.max(prev.cooldown_until_ms);
    }
    next
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cooldown_schedule_matches_reference() {
        assert_eq!(cooldown_sec_for_fails(0), 0);
        for f in 1..=4 {
            assert_eq!(cooldown_sec_for_fails(f), 0, "fails={f}");
        }
        assert_eq!(cooldown_sec_for_fails(5), 15);
        assert_eq!(cooldown_sec_for_fails(6), 30);
        assert_eq!(cooldown_sec_for_fails(7), 60);
        assert_eq!(cooldown_sec_for_fails(8), 120);
        assert_eq!(cooldown_sec_for_fails(9), 300);
        assert_eq!(cooldown_sec_for_fails(10), 300);
        assert_eq!(cooldown_sec_for_fails(999), 300);
    }

    #[test]
    fn fresh_and_missing_or_corrupt_or_mismatch_read_as_zero() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("data");
        fs::create_dir_all(&dir).unwrap();
        assert_eq!(load(&dir, "vid-a"), LockGuard::fresh("vid-a"));

        // 损坏 JSON / 字段缺失 / 类型不对 / 越界负数 → 0。
        for bad in [
            b"not json".as_slice(),
            b"{}".as_slice(),
            br#"{"vault_id":"vid-a","fails":-1,"cooldown_until_ms":0,"cooldown_sec":0,"last_fail_at_ms":0}"#,
            br#"{"vault_id":"vid-a","fails":"5","cooldown_until_ms":0,"cooldown_sec":0,"last_fail_at_ms":0}"#,
        ] {
            fs::write(lock_guard_path(&dir), bad).unwrap();
            assert_eq!(load(&dir, "vid-a"), LockGuard::fresh("vid-a"));
        }

        // vault_id 不匹配 → 0。
        fs::write(
            lock_guard_path(&dir),
            serde_json::to_vec(&LockGuard {
                vault_id: "vid-other".into(),
                fails: 9,
                cooldown_until_ms: 9_999_999,
                cooldown_sec: 300,
                last_fail_at_ms: 1,
            })
            .unwrap(),
        )
        .unwrap();
        assert_eq!(load(&dir, "vid-a"), LockGuard::fresh("vid-a"));
        assert_eq!(load(&dir, "vid-other").fails, 9);
    }

    #[test]
    fn persistence_is_atomic_and_clear_removes_sidecar() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("data");
        fs::create_dir_all(&dir).unwrap();
        // 独立 sidecar：不创建 / 不改 config.json。
        fs::write(dir.join("config.json"), br#"{"keep":true}"#).unwrap();
        let g = next_failure(&LockGuard::fresh("vid-x"), "vid-x", 1_000);
        assert_eq!(g.fails, 1);
        save(&dir, &g).unwrap();
        assert_eq!(load(&dir, "vid-x"), g);
        assert_eq!(
            fs::read(dir.join("config.json")).unwrap(),
            br#"{"keep":true}"#
        );
        // 原子写：不遗留 tmp；JSON 字段固定 snake_case。
        let on_disk = fs::read_to_string(lock_guard_path(&dir)).unwrap();
        let v: serde_json::Value = serde_json::from_str(&on_disk).unwrap();
        for k in [
            "vault_id",
            "fails",
            "cooldown_until_ms",
            "cooldown_sec",
            "last_fail_at_ms",
        ] {
            assert!(v.get(k).is_some(), "missing {k}");
        }
        assert!(!dir.join("lock-guard.json.tmp").exists());
        // 覆盖写坏旧 tmp 后 save 仍原子成功。
        fs::write(dir.join("lock-guard.json.tmp"), b"garbage").unwrap();
        save(&dir, &g).unwrap();
        assert!(!dir.join("lock-guard.json.tmp").exists());
        clear(&dir).unwrap();
        assert!(!lock_guard_path(&dir).exists());
        // 重复 clear 忽略 NotFound。
        clear(&dir).unwrap();
        assert_eq!(load(&dir, "vid-x"), LockGuard::fresh("vid-x"));
    }

    #[test]
    fn next_failure_schedule_and_clock_rollback_only_extends() {
        let base = 1_000_000u64;
        let mut g = LockGuard::fresh("vid-a");
        for f in 1..=4 {
            g = next_failure(&g, "vid-a", base + f * 1000);
            assert_eq!(g.fails, f);
            assert_eq!(g.cooldown_sec, 0);
            assert_eq!(g.cooldown_until_ms, 0);
        }
        let mut t = base + 5000;
        for (f, sec) in [(5u64, 15u64), (6, 30), (7, 60), (8, 120), (9, 300)] {
            g = next_failure(&g, "vid-a", t);
            assert_eq!(g.fails, f);
            assert_eq!(g.cooldown_sec, sec);
            assert_eq!(g.cooldown_until_ms, t + sec * 1000);
            assert_eq!(g.last_fail_at_ms, t);
            // 到期边界：剩 1ms → 1 秒；到期 → 0；时钟回拨 → 延长不解除。
            assert_eq!(g.retry_after_sec(g.cooldown_until_ms - 1), 1);
            assert_eq!(g.retry_after_sec(g.cooldown_until_ms), 0);
            assert_eq!(g.retry_after_sec(t), sec);
            assert_eq!(g.retry_after_sec(t - 5000), sec + 5);
            assert!(!g.is_locked(true));
            assert!(!g.is_locked(false));
            t += sec * 1000 + 1;
        }
        // 第 10 次 + 时钟回拨：既有未到期截止时间不被缩短（只延长不解除）。
        let g9 = LockGuard {
            vault_id: "vid-a".into(),
            fails: 9,
            cooldown_until_ms: t + 300_000,
            cooldown_sec: 300,
            last_fail_at_ms: t,
        };
        let g10 = next_failure(&g9, "vid-a", t - 100_000);
        assert_eq!(g10.fails, 10);
        assert_eq!(g10.cooldown_sec, 300);
        assert!(g10.cooldown_until_ms >= g9.cooldown_until_ms);
        assert_eq!(g10.cooldown_until_ms, t + 300_000);
        assert_eq!(g10.retry_after_sec(t - 100_000), 400);
        assert!(g10.is_locked(true));
        assert!(!g10.is_locked(false));
        assert_eq!(g10.retry_after_sec(g10.cooldown_until_ms), 0);
        assert!(g10.retry_after_sec(g10.cooldown_until_ms - 1) >= 1);
        // 无恢复密钥：第 11 次仍是 300 秒冷却，永不永久停用。
        let g11 = next_failure(&g10, "vid-a", t + 500_000);
        assert_eq!(g11.fails, 11);
        assert_eq!(g11.cooldown_sec, 300);
        assert_eq!(g11.cooldown_until_ms, t + 800_000);
        assert!(!g11.is_locked(false));
    }
}
