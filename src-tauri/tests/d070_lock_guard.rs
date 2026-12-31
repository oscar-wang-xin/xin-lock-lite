//! D-070 锁屏本地防暴力破解 —— 后端集成测试（TC-328 / TC-329 / TC-330）。
//! 直接调用 `AppState` 公有方法（与 Tauri commands 同一路径），注入时钟 / KDF 计数。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use xin_lock_lite_lib::commands::{AppState, CredentialKind, LockGuardState};
use xin_lock_lite_lib::crypto::KdfSpec;
use xin_lock_lite_lib::error::AppError;
use xin_lock_lite_lib::lock_guard;
use xin_lock_lite_lib::vault::VaultDoc;

fn fast() -> Option<KdfSpec> {
    Some(KdfSpec::test_fast())
}

fn set_clock(state: &AppState, start_ms: u64) -> Arc<AtomicU64> {
    let now = Arc::new(AtomicU64::new(start_ms));
    let n = now.clone();
    state.set_clock_for_tests(move || n.load(Ordering::SeqCst));
    now
}

fn guard_path(state: &AppState) -> PathBuf {
    lock_guard::lock_guard_path(&state.data_dir())
}

#[test]
fn d070_lock_guard_full_schedule_kdf_persist_and_clear_tc328() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("data");
    let state = AppState::new(dir.clone());
    let now = set_clock(&state, 1_000_000);

    assert_eq!(
        state.get_lock_state(),
        LockGuardState::default(),
        "无账册 / 未确认目录 → 全 0"
    );

    let created = state.create_vault("correct-pw", true, fast()).unwrap();
    let recovery = created.recovery_key.clone().unwrap();
    let guard = guard_path(&state);
    assert!(!guard.exists(), "create_vault 成功清除 guard");
    assert_eq!(state.kdf_call_count(), 0);
    let st = state.get_lock_state();
    assert_eq!((st.fails, st.locked, st.retry_after_sec), (0, false, 0));
    assert!(st.has_recovery);

    // 空密码：不计数、不跑 KDF、不写 guard。
    assert_eq!(
        state.unlock_password("").unwrap_err(),
        AppError::WrongPassword
    );
    assert!(!guard.exists());
    assert_eq!(state.kdf_call_count(), 0);
    assert_eq!(state.get_lock_state().fails, 0);

    let mut kdf = 0u64;
    // 1–4 次：不冷却，输入 / 按钮可用（状态可见）。
    for f in 1..=4u64 {
        assert_eq!(
            state.unlock_password("wrong").unwrap_err(),
            AppError::WrongPassword
        );
        kdf += 1;
        assert_eq!(state.kdf_call_count(), kdf);
        let g = lock_guard::read_file(&dir).unwrap();
        assert_eq!(g.fails, f);
        assert_eq!(g.cooldown_sec, 0);
        assert_eq!(g.cooldown_until_ms, 0);
        let st = state.get_lock_state();
        assert_eq!((st.fails, st.locked, st.retry_after_sec), (f, false, 0));
    }

    // 5 / 6 / 7 / 8 / 9 次：15 / 30 / 60 / 120 / 300 秒冷却。
    for (f, sec) in [(5u64, 15u64), (6, 30), (7, 60), (8, 120), (9, 300)] {
        let t = now.load(Ordering::SeqCst);
        assert_eq!(
            state.unlock_password("wrong").unwrap_err(),
            AppError::TooManyAttempts {
                retry_after_sec: sec
            }
        );
        kdf += 1;
        assert_eq!(state.kdf_call_count(), kdf);
        let g = lock_guard::read_file(&dir).unwrap();
        assert_eq!(g.fails, f);
        assert_eq!(g.cooldown_sec, sec);
        assert_eq!(g.cooldown_until_ms, t + sec * 1000);
        assert_eq!(g.last_fail_at_ms, t);
        let st = state.get_lock_state();
        assert_eq!(st.fails, f);
        assert_eq!(st.retry_after_sec, sec);
        assert_eq!(st.cooldown_until_ms, t + sec * 1000);
        assert!(!st.locked);

        // 冷却中提交（错误或正确密码）：拒绝、不跑 KDF、不计数（fails 继续不变）。
        assert_eq!(
            state.unlock_password("correct-pw").unwrap_err(),
            AppError::TooManyAttempts {
                retry_after_sec: sec
            }
        );
        assert_eq!(
            state.unlock_password("wrong").unwrap_err(),
            AppError::TooManyAttempts {
                retry_after_sec: sec
            }
        );
        assert_eq!(state.kdf_call_count(), kdf);
        assert_eq!(lock_guard::read_file(&dir).unwrap().fails, f);

        // 倒计时按绝对时间递减；到期 0（fails 不重置）。
        now.fetch_add(1000, Ordering::SeqCst);
        assert_eq!(state.get_lock_state().retry_after_sec, sec - 1);
        now.fetch_add((sec - 1) * 1000, Ordering::SeqCst);
        assert_eq!(state.get_lock_state().retry_after_sec, 0);
        assert_eq!(lock_guard::read_file(&dir).unwrap().fails, f);
    }

    // 第 10 次（已设恢复密钥）→ 停用主密码；正确密码也拒绝且不跑 KDF。
    assert_eq!(
        state.unlock_password("wrong").unwrap_err(),
        AppError::PasswordLocked
    );
    kdf += 1;
    assert_eq!(state.kdf_call_count(), kdf);
    let g = lock_guard::read_file(&dir).unwrap();
    assert_eq!(g.fails, 10);
    assert_eq!(g.cooldown_sec, 300);
    let st = state.get_lock_state();
    assert!(st.locked);
    assert!(st.has_recovery);
    assert_eq!(st.fails, 10);
    assert_eq!(st.retry_after_sec, 0);
    assert_eq!(
        state.unlock_password("correct-pw").unwrap_err(),
        AppError::PasswordLocked
    );
    assert_eq!(state.kdf_call_count(), kdf);

    // 重启 / 刷新保持停用态（新 AppState 读同一 sidecar）。
    let restarted = AppState::new(dir.clone());
    let _ = set_clock(&restarted, now.load(Ordering::SeqCst));
    let st = restarted.get_lock_state();
    assert!(st.locked);
    assert_eq!(st.fails, 10);
    assert_eq!(
        restarted.unlock_password("correct-pw").unwrap_err(),
        AppError::PasswordLocked
    );
    assert_eq!(restarted.kdf_call_count(), 0);

    // 恢复密钥重置成功 → 清除 guard，新主密码可解锁，计数从 0 开始。
    let rotated = restarted
        .reset_with_recovery(&recovery, "brand-new-pw", fast())
        .unwrap();
    assert_eq!(rotated.generation, 2);
    assert!(!guard.exists(), "reset_with_recovery 清除 guard");
    let st = restarted.get_lock_state();
    assert_eq!((st.fails, st.locked, st.retry_after_sec), (0, false, 0));
    assert_eq!(
        restarted
            .unlock_password("brand-new-pw")
            .unwrap()
            .generation,
        2
    );
    assert!(!guard.exists());
    // 成功后再次错误计数从 1 开始；再成功清零。
    assert_eq!(
        restarted.unlock_password("wrong").unwrap_err(),
        AppError::WrongPassword
    );
    assert_eq!(restarted.get_lock_state().fails, 1);
    assert_eq!(
        restarted
            .unlock_password("brand-new-pw")
            .unwrap()
            .generation,
        2
    );
    assert!(!guard.exists());
    assert_eq!(restarted.get_lock_state().fails, 0);
}

#[test]
fn d070_no_recovery_caps_at_300s_never_locks_out_tc328() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("data");
    let state = AppState::new(dir.clone());
    let now = set_clock(&state, 2_000_000);
    state.create_vault("pw", false, fast()).unwrap();
    let guard = guard_path(&state);
    assert!(!guard.exists());
    assert!(!state.get_lock_state().has_recovery);

    for i in 1..=4u64 {
        assert_eq!(
            state.unlock_password("wrong").unwrap_err(),
            AppError::WrongPassword
        );
        assert_eq!(state.get_lock_state().fails, i);
    }
    for (f, sec) in [
        (5u64, 15u64),
        (6, 30),
        (7, 60),
        (8, 120),
        (9, 300),
        (10, 300),
        (11, 300),
    ] {
        let t = now.load(Ordering::SeqCst);
        assert_eq!(
            state.unlock_password("wrong").unwrap_err(),
            AppError::TooManyAttempts {
                retry_after_sec: sec
            }
        );
        let g = lock_guard::read_file(&dir).unwrap();
        assert_eq!(g.fails, f);
        assert_eq!(g.cooldown_sec, sec);
        assert_eq!(g.cooldown_until_ms, t + sec * 1000);
        let st = state.get_lock_state();
        assert_eq!(st.fails, f);
        assert!(!st.locked, "未设恢复密钥永不停用主密码: fails={f}");
        assert!(!st.has_recovery);
        // 冷却中正确密码也被拒绝、不跑 KDF。
        let k = state.kdf_call_count();
        assert_eq!(
            state.unlock_password("pw").unwrap_err(),
            AppError::TooManyAttempts {
                retry_after_sec: sec
            }
        );
        assert_eq!(state.kdf_call_count(), k);
        now.fetch_add(sec * 1000, Ordering::SeqCst);
        assert_eq!(state.get_lock_state().retry_after_sec, 0);
    }
    // 冷却到期后可正常解锁并清零。
    assert!(state.unlock_password("pw").is_ok());
    assert!(!guard.exists());
    assert_eq!(state.get_lock_state().fails, 0);
}

#[test]
fn d070_clock_rollback_extends_and_does_not_release_tc329() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("data");
    let state = AppState::new(dir.clone());
    let now = set_clock(&state, 1_000_000);
    let t = now.load(Ordering::SeqCst);
    state.create_vault("pw", true, fast()).unwrap();
    for _ in 1..=4 {
        assert_eq!(
            state.unlock_password("wrong").unwrap_err(),
            AppError::WrongPassword
        );
    }
    assert_eq!(
        state.unlock_password("wrong").unwrap_err(),
        AppError::TooManyAttempts {
            retry_after_sec: 15
        }
    );
    let kdf = state.kdf_call_count();
    let g = lock_guard::read_file(&dir).unwrap();
    assert_eq!(g.fails, 5);
    assert_eq!(g.cooldown_until_ms, t + 15_000);

    // 时钟回拨 10 秒：按绝对截止时间剩余 25 秒（延长、不解除）。
    now.store(t - 10_000, Ordering::SeqCst);
    let st = state.get_lock_state();
    assert!(!st.locked);
    assert_eq!(st.fails, 5);
    assert_eq!(st.retry_after_sec, 25);
    assert_eq!(st.cooldown_until_ms, t + 15_000);
    assert_eq!(
        state.unlock_password("pw").unwrap_err(),
        AppError::TooManyAttempts {
            retry_after_sec: 25
        }
    );
    assert_eq!(state.kdf_call_count(), kdf, "冷却期回拨后仍不跑 KDF");

    // 时钟前拨到截止时间 → 到期可解锁（本地限制，前拨可缩短，R-176）。
    now.store(t + 15_000, Ordering::SeqCst);
    assert_eq!(state.get_lock_state().retry_after_sec, 0);

    // 再次回拨到截止前 5 秒：绝对时间戳仍未来 → 不解除、剩余 5 秒。
    now.store(t + 10_000, Ordering::SeqCst);
    let st = state.get_lock_state();
    assert_eq!(st.retry_after_sec, 5);
    assert_eq!(
        state.unlock_password("pw").unwrap_err(),
        AppError::TooManyAttempts { retry_after_sec: 5 }
    );
    assert_eq!(state.kdf_call_count(), kdf);

    // 回到截止时间：fails 不因冷却到期重置；正确密码解锁成功并清零。
    now.store(t + 15_000, Ordering::SeqCst);
    assert_eq!(state.get_lock_state().fails, 5);
    assert!(state.unlock_password("pw").is_ok());
    assert_eq!(state.get_lock_state().fails, 0);
    assert!(!guard_path(&state).exists());
}

#[test]
fn d070_concurrent_attempts_serialize_and_skip_kdf_when_blocked_tc330() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("data");
    let state = Arc::new(AppState::new(dir.clone()));
    let now = set_clock(&state, 3_000_000);
    state.create_vault("pw", true, fast()).unwrap();

    // A：并发两次错误（fails 0→2，串行更新不丢计数，两次均进入 KDF）。
    let handles: Vec<_> = (0..2)
        .map(|_| {
            let s = Arc::clone(&state);
            std::thread::spawn(move || s.unlock_password("wrong"))
        })
        .collect();
    for h in handles {
        assert_eq!(h.join().unwrap().unwrap_err(), AppError::WrongPassword);
    }
    assert_eq!(state.kdf_call_count(), 2);
    assert_eq!(state.get_lock_state().fails, 2);

    // 再串行错 2 次到 fails=4。
    for _ in 0..2 {
        assert_eq!(
            state.unlock_password("wrong").unwrap_err(),
            AppError::WrongPassword
        );
    }
    assert_eq!(state.get_lock_state().fails, 4);
    let kdf_before = state.kdf_call_count();
    assert_eq!(kdf_before, 4);

    // B：fails=4 时并发两次错误 → 仅一次进入 KDF（fails→5 + 15s 冷却），
    // 另一次在锁内看到冷却 → TOO_MANY_ATTEMPTS 且不跑 KDF；fails 不被冷却中提交 +1。
    let handles: Vec<_> = (0..2)
        .map(|_| {
            let s = Arc::clone(&state);
            std::thread::spawn(move || s.unlock_password("wrong"))
        })
        .collect();
    for h in handles {
        assert_eq!(
            h.join().unwrap().unwrap_err(),
            AppError::TooManyAttempts {
                retry_after_sec: 15
            }
        );
    }
    assert_eq!(
        state.kdf_call_count(),
        kdf_before + 1,
        "冷却中并发提交不跑 KDF"
    );
    let g = lock_guard::read_file(&dir).unwrap();
    assert_eq!(g.fails, 5, "冷却中提交不计数");
    assert_eq!(g.cooldown_sec, 15);

    // 推进到第 10 次（已设恢复密钥 → 停用）：每次等冷却到期再错。
    now.fetch_add(15_000, Ordering::SeqCst);
    for (f, sec) in [(6u64, 30u64), (7, 60), (8, 120), (9, 300)] {
        assert_eq!(
            state.unlock_password("wrong").unwrap_err(),
            AppError::TooManyAttempts {
                retry_after_sec: sec
            }
        );
        assert_eq!(state.get_lock_state().fails, f);
        now.fetch_add(sec * 1000, Ordering::SeqCst);
    }
    assert_eq!(
        state.unlock_password("wrong").unwrap_err(),
        AppError::PasswordLocked
    );
    assert!(state.get_lock_state().locked);
    let kdf_locked = state.kdf_call_count();
    assert_eq!(kdf_locked, 10);

    // C：停用期间并发 4 次（含正确密码）→ 全部 PASSWORD_LOCKED，零 KDF，fails 不变。
    let handles: Vec<_> = (0..4)
        .map(|_| {
            let s = Arc::clone(&state);
            std::thread::spawn(move || s.unlock_password("pw"))
        })
        .collect();
    for h in handles {
        assert_eq!(h.join().unwrap().unwrap_err(), AppError::PasswordLocked);
    }
    assert_eq!(state.kdf_call_count(), kdf_locked, "停用期间不跑 KDF");
    let g = lock_guard::read_file(&dir).unwrap();
    assert_eq!(g.fails, 10);
    assert!(Path::new(&dir).is_dir());
}

#[test]
fn d070_guard_write_failure_does_not_block_and_restore_clears() {
    // 1) 写 guard 失败（lock-guard.json.tmp 被占为目录）：仍按原错误返回、正确密码仍可解锁。
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("data");
    let state = AppState::new(dir.clone());
    let _ = set_clock(&state, 4_000_000);
    state.create_vault("pw", false, fast()).unwrap();
    let guard = guard_path(&state);
    let tmp_block = PathBuf::from(format!("{}.tmp", guard.display()));
    std::fs::create_dir(&tmp_block).unwrap();
    assert_eq!(
        state.unlock_password("wrong").unwrap_err(),
        AppError::WrongPassword
    );
    assert!(
        state.unlock_password("pw").is_ok(),
        "写 / 清 guard 失败不得阻断解锁"
    );
    std::fs::remove_dir(&tmp_block).unwrap();
    assert!(!guard.exists());
    assert_eq!(state.get_lock_state().fails, 0);

    // 2) create_vault / restore_backup 成功清除 guard；restore 失败不改动 / 不计数。
    let tmp2 = tempfile::tempdir().unwrap();
    let dir2 = tmp2.path().join("data");
    std::fs::create_dir_all(&dir2).unwrap();
    let stale = lock_guard::lock_guard_path(&dir2);
    std::fs::write(
        &stale,
        r#"{"vault_id":"stale","fails":9,"cooldown_until_ms":999,"cooldown_sec":300,"last_fail_at_ms":1}"#,
    )
    .unwrap();
    let state2 = AppState::new(dir2.clone());
    let _ = set_clock(&state2, 5_000_000);
    let created2 = state2.create_vault("pw", true, fast()).unwrap();
    let key2 = created2.recovery_key.clone().unwrap();
    assert!(!stale.exists(), "create_vault 清除遗留 guard");

    // 保存一次产生备份（gen1）。
    state2.save_vault(VaultDoc::empty("")).unwrap();
    let backups = state2.list_backups().unwrap();
    assert!(!backups.is_empty());
    let backup_name = backups[0].name.clone();
    state2.lock_vault();

    // 错 5 次（第 5 次冷却 15s）。
    let now = set_clock(&state2, 5_000_000);
    for i in 1..=5u64 {
        let err = state2.unlock_password("wrong").unwrap_err();
        if i < 5 {
            assert_eq!(err, AppError::WrongPassword);
        } else {
            assert_eq!(
                err,
                AppError::TooManyAttempts {
                    retry_after_sec: 15
                }
            );
        }
    }
    let before = lock_guard::read_file(&dir2).unwrap();
    assert_eq!(before.fails, 5);
    // R1：冷却中从备份恢复（即使密码错误）：TOO_MANY_ATTEMPTS，不跑 KDF、不改 guard。
    let kdf_before = state2.kdf_call_count();
    assert_eq!(
        state2
            .restore_backup(&backup_name, CredentialKind::Password, "bad-pw")
            .unwrap_err(),
        AppError::TooManyAttempts {
            retry_after_sec: 15
        }
    );
    assert_eq!(
        state2.kdf_call_count(),
        kdf_before,
        "冷却中 restore 不跑 KDF"
    );
    let after_reject = lock_guard::read_file(&dir2).unwrap();
    assert_eq!(after_reject, before, "冷却拒绝不改动 guard");

    // 冷却到期后 restore 错密码：计入第 6 次 → 30s 冷却。
    now.fetch_add(15_000, Ordering::SeqCst);
    let kdf_before_wrong = state2.kdf_call_count();
    assert_eq!(
        state2
            .restore_backup(&backup_name, CredentialKind::Password, "bad-pw")
            .unwrap_err(),
        AppError::TooManyAttempts {
            retry_after_sec: 30
        }
    );
    assert_eq!(state2.kdf_call_count(), kdf_before_wrong + 1);
    let after_fail = lock_guard::read_file(&dir2).unwrap();
    assert_eq!((after_fail.fails, after_fail.cooldown_sec), (6, 30));
    assert_eq!(
        state2.save_vault(VaultDoc::empty("")).unwrap_err(),
        AppError::Locked,
        "restore 失败不安装会话"
    );

    // 冷却到期后空密码 restore：WRONG_PASSWORD，不计数、不跑 KDF。
    now.fetch_add(30_000, Ordering::SeqCst);
    let guard_before_empty = lock_guard::read_file(&dir2).unwrap();
    let kdf_before_empty = state2.kdf_call_count();
    assert_eq!(
        state2
            .restore_backup(&backup_name, CredentialKind::Password, "")
            .unwrap_err(),
        AppError::WrongPassword
    );
    assert_eq!(
        state2.kdf_call_count(),
        kdf_before_empty,
        "空密码 restore 不跑 KDF"
    );
    assert_eq!(lock_guard::read_file(&dir2).unwrap(), guard_before_empty);

    // 从备份恢复成功（正确密码）：清除 guard，计数从 0 开始，且不安装会话（R2）。
    let restored = state2
        .restore_backup(&backup_name, CredentialKind::Password, "pw")
        .unwrap();
    assert_eq!(restored.generation, 1);
    assert_eq!(
        state2.save_vault(VaultDoc::empty("")).unwrap_err(),
        AppError::Locked,
        "R2：restore 成功不安装会话"
    );
    assert!(
        !guard_path(&state2).exists(),
        "restore_backup 成功清除 guard"
    );
    let st = state2.get_lock_state();
    assert_eq!((st.fails, st.locked, st.retry_after_sec), (0, false, 0));

    // 恢复密钥分支成功：即使先写入 fails 也不计数，成功后清 guard（R1+R2）。
    assert_eq!(
        state2.unlock_password("wrong").unwrap_err(),
        AppError::WrongPassword
    );
    assert_eq!(lock_guard::read_file(&dir2).unwrap().fails, 1);
    let kdf_before_recovery = state2.kdf_call_count();
    let restored_rec = state2
        .restore_backup(&backup_name, CredentialKind::Recovery, &key2)
        .unwrap();
    assert_eq!(restored_rec.generation, 1);
    assert_eq!(
        state2.kdf_call_count(),
        kdf_before_recovery,
        "恢复密钥分支不跑密码 KDF / 不计数"
    );
    assert_eq!(
        state2.save_vault(VaultDoc::empty("")).unwrap_err(),
        AppError::Locked
    );
    assert!(!guard_path(&state2).exists(), "恢复密钥成功也清除 guard");
}

#[test]
fn d070_copy_data_to_migrates_lock_guard_sidecar() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("src");
    let dst = tmp.path().join("dst");
    std::fs::create_dir_all(&src).unwrap();
    let guard_bytes = r#"{"vault_id":"vid-mig","fails":6,"cooldown_until_ms":123456,"cooldown_sec":30,"last_fail_at_ms":1000}"#;
    let src_guard = lock_guard::lock_guard_path(&src);
    std::fs::write(&src_guard, guard_bytes).unwrap();
    xin_lock_lite_lib::storage::copy_data_to(&src, &dst).unwrap();
    let dst_guard = lock_guard::lock_guard_path(&dst);
    assert_eq!(
        std::fs::read_to_string(&dst_guard).unwrap(),
        guard_bytes,
        "迁移数据目录一并复制同一账册的 guard"
    );
    // 目标已有旧 guard 时以源账册 guard 为准（rollback 保护由 CopyGuard 负责）。
    std::fs::write(&dst_guard, b"stale").unwrap();
    let dst2 = tmp.path().join("dst2");
    std::fs::create_dir_all(&dst2).unwrap();
    std::fs::write(lock_guard::lock_guard_path(&dst2), b"target-stale").unwrap();
    xin_lock_lite_lib::storage::copy_data_to(&src, &dst2).unwrap();
    assert_eq!(
        std::fs::read_to_string(lock_guard::lock_guard_path(&dst2)).unwrap(),
        guard_bytes
    );
}
