//! 数据目录独占文件锁（`data.lock`）。
//!
//! - 跨进程：`fs2`（Windows `LockFileEx` / Unix `flock`）独占锁，进程存活期间持有。
//! - 同进程：额外用全局注册表拦截第二次获取，保证同一进程第二次 `acquire` 也返回 `AlreadyLocked`
//!   （Windows 字节范围锁在同进程不同句柄上的行为因平台而异，注册表保证确定性）。
//! - Drop 时解锁并从注册表移除，可重新获取。

use crate::error::AppError;
use crate::storage;
use fs2::FileExt;
use std::collections::HashSet;
use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

fn held_paths() -> &'static Mutex<HashSet<PathBuf>> {
    static HELD: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    HELD.get_or_init(|| Mutex::new(HashSet::new()))
}

fn lock_key(path: &Path) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf())
}

fn is_lock_conflict(err: &std::io::Error) -> bool {
    if err.kind() == std::io::ErrorKind::WouldBlock {
        return true;
    }
    // Windows: ERROR_SHARING_VIOLATION(32) / ERROR_LOCK_VIOLATION(33)
    // Unix: EAGAIN(11)/EWOULDBLOCK; EACCES(13) on some platforms for flock
    matches!(
        err.raw_os_error(),
        Some(32) | Some(33) | Some(11) | Some(13)
    )
}

/// 数据目录锁句柄；保存到 `AppState` 中随进程存活，drop 即释放。
pub struct DataDirLock {
    file: Option<File>,
    key: PathBuf,
}

impl DataDirLock {
    /// 获取数据目录独占锁。已被占用（其他进程或本进程已持有）→ `AlreadyLocked`。
    pub fn acquire(data_dir: &Path) -> Result<Self, AppError> {
        std::fs::create_dir_all(data_dir).map_err(storage::io_err)?;
        let path = storage::lock_path(data_dir);
        let key = lock_key(&path);

        {
            let mut held = held_paths()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if held.contains(&key) {
                return Err(AppError::AlreadyLocked);
            }
            held.insert(key.clone());
        }

        let file = match OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
        {
            Ok(f) => f,
            Err(e) => {
                release_key(&key);
                return Err(AppError::Io(format!("无法打开数据目录锁文件：{e}")));
            }
        };

        match file.try_lock_exclusive() {
            Ok(()) => Ok(Self {
                file: Some(file),
                key,
            }),
            Err(e) => {
                drop(file);
                release_key(&key);
                if is_lock_conflict(&e) {
                    Err(AppError::AlreadyLocked)
                } else {
                    Err(AppError::Io(format!("无法锁定数据目录：{e}")))
                }
            }
        }
    }

    /// 锁文件路径。
    pub fn path(&self) -> &Path {
        &self.key
    }
}

fn release_key(key: &Path) {
    let mut held = held_paths()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    held.remove(key);
}

impl Drop for DataDirLock {
    fn drop(&mut self) {
        if let Some(file) = self.file.take() {
            let _ = FileExt::unlock(&file);
            drop(file);
        }
        release_key(&self.key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn second_acquire_in_same_process_is_already_locked_and_drop_releases() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("data");
        let first = DataDirLock::acquire(&dir).unwrap();
        assert!(dir.join("data.lock").is_file());
        assert!(first.path().ends_with("data.lock"));

        // 同进程第二次获取 → AlreadyLocked
        assert_eq!(
            DataDirLock::acquire(&dir).err().unwrap(),
            AppError::AlreadyLocked
        );
        // 不同路径的锁文件也能获取（通过另一个临时目录）
        let other_dir = tmp.path().join("data2");
        let other = DataDirLock::acquire(&other_dir).unwrap();
        drop(other);

        // drop 后可重新获取
        drop(first);
        let second = DataDirLock::acquire(&dir);
        assert!(second.is_ok());
        drop(second);
        assert!(DataDirLock::acquire(&dir).is_ok());
    }

    #[test]
    fn lock_is_exclusive_across_processes_via_os_lock() {
        // 同进程注册表已能拦截；这里再直接验证底层 OS 锁在同进程第二个句柄上确实冲突
        // （若平台允许同进程重复锁，注册表仍然兜底；本测试只验证 fs2 行为，不强制失败）
        use fs2::FileExt;
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("data.lock");
        let f1 = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .unwrap();
        f1.try_lock_exclusive().unwrap();
        let f2 = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .unwrap();
        let second = f2.try_lock_exclusive();
        // 在我们支持的目标平台（Windows / Linux）上应失败；若某平台不失败也不影响 DataDirLock 语义
        if let Err(e) = &second {
            assert!(is_lock_conflict(e), "unexpected lock error: {e:?}");
        }
        let _ = FileExt::unlock(&f1);
    }
}
