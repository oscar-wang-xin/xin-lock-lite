//! 密码学原语：DEK 生成、Argon2id 派生与校准、HKDF-SHA256、XChaCha20-Poly1305。
//!
//! 只使用成熟 RustCrypto 库，不实现自研密码学。
//! 所有派生/解密得到的秘密缓冲统一用 `Zeroizing` 包裹，离开作用域自动清零。

use crate::error::AppError;
use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::Sha256;
use std::time::Instant;
use zeroize::Zeroizing;

pub const DEK_LEN: usize = 32;
pub const SALT_LEN: usize = 16;
pub const NONCE_LEN: usize = 24;
pub const TAG_LEN: usize = 16;
/// wrap 密文固定 48 字节 = 32 字节 DEK + 16 字节 tag。
pub const WRAP_CT_LEN: usize = DEK_LEN + TAG_LEN;

/// 恢复密钥 KEK 派生的 HKDF info（固定值）。
pub const RECOVERY_KEK_INFO: &[u8] = b"XIN-LOCK/v2/recovery-kek";

// 读取 header 时的 KDF 参数上下界（越界按 CorruptFile 处理）。
// 收紧上限防解锁 OOM / 超长阻塞（兼容既有产物与校准候选）。
pub const M_KIB_MIN: u32 = 8_192; // 8 MiB
pub const M_KIB_MAX: u32 = 262_144; // 256 MiB
pub const T_MIN: u32 = 1;
pub const T_MAX: u32 = 6;
pub const P_MIN: u32 = 1;
pub const P_MAX: u32 = 4;
/// 总代价上限：`(m_kib / 1024) * t <= 1024`（MiB × 迭代），即 `m_kib * t <= 1_048_576`。
/// 用 u64 计算防溢出（最大候选 128 MiB × 4 = 512，留 2× 余量）。
pub const MAX_KDF_COST: u64 = 1_048_576;
pub const SALT_MIN_LEN: usize = 16;
pub const SALT_MAX_LEN: usize = 64;

/// Argon2id 参数（salt 单独存放，因为 salt 属于每次创建/轮换的随机值）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct KdfSpec {
    pub m_kib: u32,
    pub t: u32,
    pub p: u32,
}

impl KdfSpec {
    pub const fn new(m_kib: u32, t: u32, p: u32) -> Self {
        Self { m_kib, t, p }
    }

    /// 测试 / 低参数注入用：m=8 MiB, t=1, p=1（仍在合法上下界内）。
    pub const fn test_fast() -> Self {
        Self::new(M_KIB_MIN, 1, 1)
    }
}

/// 校验 Argon2id 参数上下界（读取 header 与写入前共用）。
pub fn validate_kdf_spec(spec: KdfSpec) -> Result<(), AppError> {
    let ok_m = (M_KIB_MIN..=M_KIB_MAX).contains(&spec.m_kib);
    let ok_t = (T_MIN..=T_MAX).contains(&spec.t);
    let ok_p = (P_MIN..=P_MAX).contains(&spec.p);
    // 总代价上限（u64 防溢出）。
    let ok_cost = u64::from(spec.m_kib) * u64::from(spec.t) <= MAX_KDF_COST;
    if ok_m && ok_t && ok_p && ok_cost {
        Ok(())
    } else {
        Err(AppError::CorruptFile)
    }
}

/// 校验 salt 长度（16–64 字节）。
pub fn validate_salt_len(salt: &[u8]) -> Result<(), AppError> {
    if (SALT_MIN_LEN..=SALT_MAX_LEN).contains(&salt.len()) {
        Ok(())
    } else {
        Err(AppError::CorruptFile)
    }
}

/// 生成 32 字节随机 DEK（OS CSPRNG），返回自动清零包装。
pub fn generate_dek() -> Zeroizing<[u8; DEK_LEN]> {
    let mut dek = Zeroizing::new([0u8; DEK_LEN]);
    OsRng.fill_bytes(dek.as_mut());
    dek
}

/// 生成 16 字节随机 salt。
pub fn generate_salt() -> [u8; SALT_LEN] {
    let mut salt = [0u8; SALT_LEN];
    OsRng.fill_bytes(&mut salt);
    salt
}

/// 生成 24 字节随机 nonce（XChaCha20 192-bit nonce）。
pub fn generate_nonce() -> [u8; NONCE_LEN] {
    let mut nonce = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut nonce);
    nonce
}

/// 生成 N 字节随机数（非密钥用途，如 vault_id）。
pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    OsRng.fill_bytes(&mut out);
    out
}

/// Argon2id（v0x13）派生 32 字节 KEK。
///
/// 主密码按调用方传入的原始 UTF-8 字节参与运算，不做任何规范化。
pub fn derive_argon2id(
    password: &[u8],
    salt: &[u8],
    spec: KdfSpec,
) -> Result<Zeroizing<[u8; DEK_LEN]>, AppError> {
    validate_kdf_spec(spec)?;
    validate_salt_len(salt)?;
    // header / 参数越界仍按 CorruptFile（见上方校验）；资源 / 运行期失败按 IO 错误区分。
    let params = Params::new(spec.m_kib, spec.t, spec.p, Some(DEK_LEN))
        .map_err(|e| AppError::Io(format!("Argon2id 参数无效：{e}")))?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut out = Zeroizing::new([0u8; DEK_LEN]);
    argon
        .hash_password_into(password, salt, out.as_mut())
        .map_err(|e| AppError::Io(format!("Argon2id 派生失败（可能是内存不足）：{e}")))?;
    Ok(out)
}

/// 恢复密钥 KEK：HKDF-SHA256(ikm = 110-bit 熵(14B, 末 2 bit 补 0), salt = 16B, info 固定, len = 32)。
pub fn derive_recovery_kek(
    entropy: &[u8],
    salt: &[u8],
) -> Result<Zeroizing<[u8; DEK_LEN]>, AppError> {
    validate_salt_len(salt)?;
    let mut out = Zeroizing::new([0u8; DEK_LEN]);
    hkdf_sha256(entropy, salt, RECOVERY_KEK_INFO, out.as_mut())?;
    Ok(out)
}

fn hkdf_sha256(ikm: &[u8], salt: &[u8], info: &[u8], out: &mut [u8]) -> Result<(), AppError> {
    let hk = Hkdf::<Sha256>::new(Some(salt), ikm);
    hk.expand(info, out).map_err(|_| AppError::CorruptFile)
}

/// XChaCha20-Poly1305 加密：返回密文 + 16 字节 tag。
pub fn aead_seal(
    key: &[u8; DEK_LEN],
    nonce: &[u8; NONCE_LEN],
    plaintext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, AppError> {
    let cipher = XChaCha20Poly1305::new(key.into());
    cipher
        .encrypt(
            XNonce::from_slice(nonce),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| AppError::Io("加密失败".to_string()))
}

/// XChaCha20-Poly1305 解密并验签。失败返回 `None`（由调用方映射为具体错误：
/// 主密码错 / 恢复密钥错 / payload 损坏）。
pub fn aead_open(
    key: &[u8; DEK_LEN],
    nonce: &[u8; NONCE_LEN],
    ciphertext: &[u8],
    aad: &[u8],
) -> Option<Zeroizing<Vec<u8>>> {
    let cipher = XChaCha20Poly1305::new(key.into());
    cipher
        .decrypt(
            XNonce::from_slice(nonce),
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .ok()
        .map(Zeroizing::new)
}

// ---------------------------------------------------------------------------
// Argon2id 校准（创建账册 / 轮换时调用；解锁只按 header 参数执行，不重新校准）
// ---------------------------------------------------------------------------

/// 候选内存档位（KiB）：32 / 64 / 128 MiB；时间档位 t = 2 / 3 / 4；p = 1。
pub const CALIBRATION_M_KIB: [u32; 3] = [32 * 1024, 64 * 1024, 128 * 1024];
pub const CALIBRATION_T: [u32; 3] = [2, 3, 4];
pub const CALIBRATION_P: u32 = 1;
pub const CALIBRATION_MIN_SECS: f64 = 0.3;
pub const CALIBRATION_MAX_SECS: f64 = 0.8;

/// 单个候选的实测耗时。
#[derive(Clone, Debug)]
pub struct CalibrationTiming {
    pub m_kib: u32,
    pub t: u32,
    pub p: u32,
    pub elapsed_ms: f64,
}

/// 校准结果。`in_range == false` 表示没有候选落在 0.3–0.8 s，已按兜底规则选择并在 note 标记。
#[derive(Clone, Debug)]
pub struct CalibrationResult {
    pub selected: KdfSpec,
    pub in_range: bool,
    pub timings: Vec<CalibrationTiming>,
    pub note: Option<String>,
}

/// 9 个候选，按代价升序（先比 m 再比 t）。
pub fn calibration_candidates() -> Vec<KdfSpec> {
    let mut out = Vec::with_capacity(9);
    for m in CALIBRATION_M_KIB {
        for t in CALIBRATION_T {
            out.push(KdfSpec::new(m, t, CALIBRATION_P));
        }
    }
    out
}

/// 纯函数选型（便于单测）：输入按代价升序的候选耗时（秒）。
///
/// 规则：
/// 1. 选耗时落在 [0.3, 0.8] s 的最小代价候选；
/// 2. 若没有任何候选 ≤ 0.8 s（全部 > 0.8），取最小候选（32 MiB / t=2）并标记；
/// 3. 若没有候选落在区间但存在 ≤ 0.8 s 的候选（即全部 < 0.3，机器过快），
///    取 ≤ 0.8 s 中代价最大者并标记（比直接取 32/2 更接近目标强度）。
pub fn select_calibration(elapsed_secs: &[f64]) -> (usize, bool, Option<&'static str>) {
    assert!(!elapsed_secs.is_empty());
    for (i, secs) in elapsed_secs.iter().enumerate() {
        if *secs >= CALIBRATION_MIN_SECS && *secs <= CALIBRATION_MAX_SECS {
            return (i, true, None);
        }
    }
    if elapsed_secs.iter().all(|s| *s > CALIBRATION_MAX_SECS) {
        return (
            0,
            false,
            Some("all candidates slower than 0.8s; fallback to 32 MiB / t=2"),
        );
    }
    // 所有候选都 < 0.3 s（或非单调异常）：选耗时 <= 0.8 s 中代价最大者。
    let mut idx = 0usize;
    for (i, secs) in elapsed_secs.iter().enumerate() {
        if *secs <= CALIBRATION_MAX_SECS {
            idx = i;
        }
    }
    (
        idx,
        false,
        Some("all candidates faster than 0.3s; fallback to strongest under 0.8s"),
    )
}

/// 本机实测校准 Argon2id 参数：按代价升序逐个候选计时，**提前停止**——
/// 实测到第一个 `secs >= CALIBRATION_MIN_SECS(0.3)` 即停止（> 0.8 s 也停止，
/// 此时按 `select_calibration` 走兜底取最小候选 / 已测最接近档）。
///
/// 说明：仅在创建账册 / 轮换（重设主密码、生成恢复密钥）时调用；
/// 解锁只按 header 中记录的 m/t/p 执行，不调用本函数。
pub fn calibrate_argon2id() -> Result<CalibrationResult, AppError> {
    let password = b"xin-lock-lite-argon2-calibration";
    let salt = [0x5Au8; SALT_LEN];
    calibrate_argon2id_with(|spec| {
        let start = Instant::now();
        // 固定合法参数 + 固定 salt，结果不影响计时外用途。
        // 派生失败必须上抛为 Err，由校准逻辑跳过该候选，不能把失败当 0s 计时。
        derive_argon2id(password, &salt, spec)?;
        Ok(start.elapsed().as_secs_f64())
    })
}

/// 可注入计时的校准（单测用）；`measure` 返回单个候选的耗时（秒）或错误。
/// 失败候选跳过并记入 `note`；全部失败返回最后一个错误（不选中不可用参数）。
/// 选型规则与跑满 9 个候选一致（见 `select_calibration`），但 `timings` 只含成功候选。
pub fn calibrate_argon2id_with<F>(mut measure: F) -> Result<CalibrationResult, AppError>
where
    F: FnMut(KdfSpec) -> Result<f64, AppError>,
{
    let candidates = calibration_candidates();
    let mut timings = Vec::with_capacity(candidates.len());
    let mut elapsed = Vec::with_capacity(candidates.len());
    let mut succeeded: Vec<KdfSpec> = Vec::with_capacity(candidates.len());
    let mut skipped: Vec<String> = Vec::new();
    let mut last_err: Option<AppError> = None;
    for spec in &candidates {
        match measure(*spec) {
            Ok(secs) => {
                elapsed.push(secs);
                succeeded.push(*spec);
                timings.push(CalibrationTiming {
                    m_kib: spec.m_kib,
                    t: spec.t,
                    p: spec.p,
                    elapsed_ms: secs * 1000.0,
                });
                if secs >= CALIBRATION_MIN_SECS {
                    break;
                }
            }
            Err(e) => {
                skipped.push(format!("{}MiB/t={}: {}", spec.m_kib / 1024, spec.t, e));
                last_err = Some(e);
            }
        }
    }
    if elapsed.is_empty() {
        return Err(last_err.unwrap_or_else(|| AppError::Io("KDF 校准没有可用候选".to_string())));
    }
    let (idx, in_range, note) = select_calibration(&elapsed);
    let note = match (note, skipped.is_empty()) {
        (Some(n), true) => Some(n.to_string()),
        (Some(n), false) => Some(format!(
            "{n}; skipped failing candidates: {}",
            skipped.join("; ")
        )),
        (None, true) => None,
        (None, false) => Some(format!(
            "skipped failing candidates: {}",
            skipped.join("; ")
        )),
    };
    Ok(CalibrationResult {
        selected: succeeded[idx],
        in_range,
        timings,
        note,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aead_roundtrip_and_tamper_detection() {
        let key = generate_dek();
        let nonce = generate_nonce();
        let aad = b"XIN-LOCK/vault/v2/payload/vid/1";
        let pt = b"hello xin-lock-lite";
        let ct = aead_seal(&key, &nonce, pt, aad).unwrap();
        assert_eq!(ct.len(), pt.len() + TAG_LEN);
        assert_eq!(&*aead_open(&key, &nonce, &ct, aad).unwrap(), pt);

        // 篡改密文
        let mut bad = ct.clone();
        bad[0] ^= 0x01;
        assert!(aead_open(&key, &nonce, &bad, aad).is_none());
        // AAD 不一致
        assert!(aead_open(&key, &nonce, &ct, b"other-aad").is_none());
        // nonce 不一致
        let mut other_nonce = nonce;
        other_nonce[0] ^= 0x01;
        assert!(aead_open(&key, &other_nonce, &ct, aad).is_none());
        // key 不一致
        let other_key = generate_dek();
        assert!(aead_open(&other_key, &nonce, &ct, aad).is_none());
    }

    #[test]
    fn nonces_and_rands_are_not_constant() {
        let a = generate_nonce();
        let b = generate_nonce();
        assert_ne!(a, b);
        let x = random_bytes::<16>();
        let y = random_bytes::<16>();
        assert_ne!(x, y);
        assert_ne!(generate_dek(), generate_dek());
    }

    #[test]
    fn argon2_low_params_deterministic_and_salted() {
        let spec = KdfSpec::test_fast();
        let salt1 = generate_salt();
        let salt2 = generate_salt();
        let k1 = derive_argon2id(b"correct horse", &salt1, spec).unwrap();
        let k2 = derive_argon2id(b"correct horse", &salt1, spec).unwrap();
        let k3 = derive_argon2id(b"correct horse", &salt2, spec).unwrap();
        let k4 = derive_argon2id(b"Correct horse", &salt1, spec).unwrap();
        assert_eq!(*k1, *k2);
        assert_ne!(*k1, *k3);
        assert_ne!(*k1, *k4);
        assert_eq!(k1.len(), DEK_LEN);
    }

    #[test]
    fn argon2_bounds_are_enforced() {
        let salt = [7u8; 16];
        // 合法下界
        assert!(derive_argon2id(b"pw", &salt, KdfSpec::new(M_KIB_MIN, 1, 1)).is_ok());
        // m 越界
        assert_eq!(
            derive_argon2id(b"pw", &salt, KdfSpec::new(M_KIB_MIN - 1, 1, 1)).unwrap_err(),
            AppError::CorruptFile
        );
        assert_eq!(
            derive_argon2id(b"pw", &salt, KdfSpec::new(M_KIB_MAX + 1, 1, 1)).unwrap_err(),
            AppError::CorruptFile
        );
        // t 越界
        assert_eq!(
            derive_argon2id(b"pw", &salt, KdfSpec::new(M_KIB_MIN, 0, 1)).unwrap_err(),
            AppError::CorruptFile
        );
        assert_eq!(
            derive_argon2id(b"pw", &salt, KdfSpec::new(M_KIB_MIN, 11, 1)).unwrap_err(),
            AppError::CorruptFile
        );
        // p 越界
        assert_eq!(
            derive_argon2id(b"pw", &salt, KdfSpec::new(M_KIB_MIN, 1, 0)).unwrap_err(),
            AppError::CorruptFile
        );
        assert_eq!(
            derive_argon2id(b"pw", &salt, KdfSpec::new(M_KIB_MIN, 1, 5)).unwrap_err(),
            AppError::CorruptFile
        );
        // salt 太短 / 太长
        assert_eq!(
            derive_argon2id(b"pw", &[0u8; 15], KdfSpec::test_fast()).unwrap_err(),
            AppError::CorruptFile
        );
        assert_eq!(
            derive_argon2id(b"pw", &[0u8; 65], KdfSpec::test_fast()).unwrap_err(),
            AppError::CorruptFile
        );
        assert!(derive_argon2id(b"pw", &[0u8; 64], KdfSpec::test_fast()).is_ok());
    }

    #[test]
    fn hkdf_rfc5869_test_case_1() {
        // RFC 5869 Appendix A.1（HKDF-SHA256）
        let ikm = [0x0bu8; 22];
        let salt = hex::decode("000102030405060708090a0b0c").unwrap();
        let info = hex::decode("f0f1f2f3f4f5f6f7f8f9").unwrap();
        let mut okm = [0u8; 42];
        hkdf_sha256(&ikm, &salt, &info, &mut okm).unwrap();
        assert_eq!(
            hex::encode(okm),
            "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865"
        );
    }

    #[test]
    fn recovery_kek_is_domain_separated_and_salted() {
        let entropy = [0x11u8; 14];
        let salt = [0x22u8; 16];
        let k1 = derive_recovery_kek(&entropy, &salt).unwrap();
        let k2 = derive_recovery_kek(&entropy, &salt).unwrap();
        let k3 = derive_recovery_kek(&entropy, &[0x23u8; 16]).unwrap();
        assert_eq!(*k1, *k2);
        assert_ne!(*k1, *k3);
        // 与使用同一 ikm/salt 但不同 info 的派生不同（域分离）
        let mut other = [0u8; 32];
        hkdf_sha256(&entropy, &salt, b"XIN-LOCK/v2/other", &mut other).unwrap();
        assert_ne!(*k1, other);
    }

    #[test]
    fn calibration_candidates_are_cost_ordered() {
        let c = calibration_candidates();
        assert_eq!(c.len(), 9);
        assert_eq!(c[0], KdfSpec::new(32 * 1024, 2, 1));
        assert_eq!(c[1], KdfSpec::new(32 * 1024, 3, 1));
        assert_eq!(c[2], KdfSpec::new(32 * 1024, 4, 1));
        assert_eq!(c[3], KdfSpec::new(64 * 1024, 2, 1));
        assert_eq!(c[8], KdfSpec::new(128 * 1024, 4, 1));
    }

    #[test]
    fn calibration_selection_rules() {
        // 正常：选落区间的最小代价
        let (idx, ok, _) = select_calibration(&[0.1, 0.35, 0.7, 1.0, 1.4, 1.8, 2.5, 3.1, 4.2]);
        assert_eq!((idx, ok), (1, true));
        let (idx, ok, _) = select_calibration(&[0.1, 0.2, 0.5, 0.9, 1.3, 1.7, 2.6, 3.2, 4.1]);
        assert_eq!((idx, ok), (2, true));
        // 全部 > 0.8：取最小候选 32/2 并标记
        let (idx, ok, note) = select_calibration(&[0.9, 1.2, 1.5, 2.0, 2.4, 2.9, 3.4, 4.0, 4.9]);
        assert_eq!((idx, ok), (0, false));
        assert!(note.is_some());
        // 全部 < 0.3：取 <=0.8 的最大代价并标记（不至于停在最弱档）
        let (idx, ok, note) =
            select_calibration(&[0.05, 0.08, 0.1, 0.15, 0.2, 0.25, 0.27, 0.28, 0.29]);
        assert_eq!((idx, ok), (8, false));
        assert!(note.is_some());
    }

    #[test]
    #[ignore = "耗时校准：cargo test --release calibration_bench -- --ignored --nocapture"]
    fn calibration_bench() {
        let r = calibrate_argon2id().expect("calibrate");
        for t in &r.timings {
            println!(
                "m={} id=m_kib={} t={} p={} elapsed_ms={:.1}",
                t.m_kib / 1024,
                t.m_kib,
                t.t,
                t.p,
                t.elapsed_ms
            );
        }
        println!(
            "selected={:?} in_range={} note={:?}",
            r.selected, r.in_range, r.note
        );
        assert!(validate_kdf_spec(r.selected).is_ok());
    }

    // ---- KDF 上限收紧 ----

    #[test]
    fn kdf_limits_tightened_rv9() {
        // 接受：128 MiB / t=4（既有校准最大候选 512 代价单位）
        assert!(validate_kdf_spec(KdfSpec::new(128 * 1024, 4, 1)).is_ok());
        assert!(validate_kdf_spec(KdfSpec::new(128 * 1024, 4, 4)).is_ok());
        // 接受边界：256 MiB / t=4（256 MiB × 4 = 1024 MiB·t）
        assert!(validate_kdf_spec(KdfSpec::new(M_KIB_MAX, 4, 4)).is_ok());
        // 拒绝：1 GiB（超 m 上限）
        assert_eq!(
            validate_kdf_spec(KdfSpec::new(1_048_576, 2, 1)).unwrap_err(),
            AppError::CorruptFile
        );
        // 拒绝：t=10（超 t 上限）
        assert_eq!(
            validate_kdf_spec(KdfSpec::new(32 * 1024, 10, 1)).unwrap_err(),
            AppError::CorruptFile
        );
        // 拒绝：p=5（超 p 上限）
        assert_eq!(
            validate_kdf_spec(KdfSpec::new(32 * 1024, 2, 5)).unwrap_err(),
            AppError::CorruptFile
        );
        // 拒绝：256 MiB × t=8（m 上限内、t 超限且总代价 2048 > 1024）
        assert_eq!(
            validate_kdf_spec(KdfSpec::new(262_144, 8, 1)).unwrap_err(),
            AppError::CorruptFile
        );
        // 总代价上限（MiB × t ≤ 1024，u64 计算防溢出）：256 MiB × 5 = 1280 > 1024（t 在上限内仍拒绝）
        assert_eq!(
            validate_kdf_spec(KdfSpec::new(256 * 1024, 5, 1)).unwrap_err(),
            AppError::CorruptFile
        );
        // 200 MiB × 6 = 1200 > 1024 拒绝；170 MiB × 6 = 1020 接受
        assert_eq!(
            validate_kdf_spec(KdfSpec::new(200 * 1024, 6, 1)).unwrap_err(),
            AppError::CorruptFile
        );
        assert!(validate_kdf_spec(KdfSpec::new(170 * 1024, 6, 1)).is_ok());
        // u64 防溢出：极大 m 不会回绕（m 上限已先拒绝）
        assert!(validate_kdf_spec(KdfSpec::new(u32::MAX, u32::MAX, 1)).is_err());
    }

    // ---- 校准早停 ----

    #[test]
    fn calibration_early_stops_at_first_candidate_in_range_rv3() {
        // 前两个 < 0.3 s，第三个 0.35 s → 只测 3 个；选型与跑满 9 个一致
        let full = [0.05, 0.12, 0.35, 0.7, 1.1, 1.4, 2.0, 2.6, 3.1];
        let mut calls = 0usize;
        let r = calibrate_argon2id_with(|_spec| {
            let s = full[calls];
            calls += 1;
            Ok(s)
        })
        .unwrap();
        assert_eq!(calls, 3, "首个 >= 0.3 s 即停");
        assert_eq!(r.timings.len(), 3);
        let (idx, in_range, _) = select_calibration(&full);
        assert_eq!(r.selected, calibration_candidates()[idx]);
        assert_eq!(r.in_range, in_range);
        assert!(r.in_range);
        assert_eq!(r.timings[2].elapsed_ms, 350.0);
    }

    #[test]
    fn calibration_stops_on_first_candidate_over_max_rv3() {
        // 首个候选本身 > 0.8 s → 只测 1 个，兜底索引 0（32 MiB / t=2）并标记
        let full = [0.95, 1.3, 1.8, 2.5, 3.0, 3.8, 4.5, 5.2, 6.0];
        let mut calls = 0usize;
        let r = calibrate_argon2id_with(|_spec| {
            let s = full[calls];
            calls += 1;
            Ok(s)
        })
        .unwrap();
        assert_eq!(calls, 1);
        assert_eq!(r.timings.len(), 1);
        assert_eq!(r.selected, calibration_candidates()[0]);
        assert!(!r.in_range);
        assert!(r.note.is_some());
        let (idx, in_range, _) = select_calibration(&full);
        assert_eq!((idx, in_range), (0, false));
    }

    #[test]
    fn calibration_early_stop_matches_full_run_on_slow_curve_rv3() {
        // 前面 <0.8 且 >=0.3 之后会 >0.8：早停与跑满 9 个结果一致
        let full = [0.05, 0.09, 0.14, 0.31, 0.85, 1.2, 1.9, 2.7, 3.6];
        let (idx, in_range, _) = select_calibration(&full);
        let mut calls = 0usize;
        let r = calibrate_argon2id_with(|_| {
            let s = full[calls];
            calls += 1;
            Ok(s)
        })
        .unwrap();
        assert_eq!(calls, 4);
        assert_eq!(r.selected, calibration_candidates()[idx]);
        assert_eq!(r.in_range, in_range);
        assert_eq!(r.timings.len(), 4);
    }

    #[test]
    fn calibration_all_fast_measures_all_nine_rv3() {
        let full = [0.02, 0.04, 0.06, 0.08, 0.11, 0.14, 0.17, 0.2, 0.24];
        let mut calls = 0usize;
        let r = calibrate_argon2id_with(|_| {
            let s = full[calls];
            calls += 1;
            Ok(s)
        })
        .unwrap();
        assert_eq!(calls, 9, "全部 < 0.3 s 时测满 9 个候选");
        assert_eq!(r.timings.len(), 9);
        let (idx, full_in_range, _) = select_calibration(&full);
        assert_eq!(r.selected, calibration_candidates()[idx]);
        assert!(!r.in_range);
        assert!(!full_in_range);
        assert_eq!(idx, 8);
    }

    #[test]
    fn calibration_skips_failing_candidates_and_reports_all_failure_r13() {
        // 第一个候选派生失败（如内存不足）→ 跳过并记录，不把它当 0s 选中。
        let mut seen = Vec::new();
        let r = calibrate_argon2id_with(|spec| {
            seen.push(spec);
            if spec == KdfSpec::new(32 * 1024, 2, 1) {
                return Err(AppError::Io("simulated oom".to_string()));
            }
            Ok(0.35)
        })
        .unwrap();
        assert_eq!(seen.len(), 2, "失败候选后继续测下一个");
        assert_eq!(r.selected, KdfSpec::new(32 * 1024, 3, 1));
        assert!(r.in_range);
        assert!(r
            .note
            .as_deref()
            .unwrap_or("")
            .contains("skipped failing candidates"));
        assert_eq!(r.timings.len(), 1);

        // 全部失败 → 返回错误，不返回最高档 / CORRUPT_FILE。
        let err = calibrate_argon2id_with(|_| Err(AppError::Io("simulated oom".to_string())))
            .unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
    }
}
