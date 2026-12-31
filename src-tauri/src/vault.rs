//! XLK2（format 2）容器、header 校验、key slot 包封/解封、VaultDoc 模型、创建/解锁/轮换底层构造。
//!
//! 容器格式
//! - 容器：`"XLK2"`(4B) + `u32 LE header_len`(≤ 64 KiB 且 ≤ 文件剩余长度) + header UTF-8 JSON + payload_ct（≥ 16B tag）
//! - header 字段：format=2 / vault_id(32 hex) / generation(≥1) / created_at,updated_at(RFC3339 UTC) /
//!   payload{alg,nonce} / key_slots[{type,kdf,kdf_params,wrap{alg,nonce,ct}}]
//! - AAD（ASCII 字符串）：
//!   payload: `XIN-LOCK/vault/v2/payload/{vault_id}/{generation}`
//!   slot:    `XIN-LOCK/vault/v2/keyslot/{type}/{vault_id}/{generation}`

use crate::crypto::{self, KdfSpec, DEK_LEN, NONCE_LEN, TAG_LEN, WRAP_CT_LEN};
use crate::error::AppError;
use crate::recovery::{self, RecoveryKeyError};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use time::format_description::well_known::Rfc3339;
use time::macros::format_description;
use time::{OffsetDateTime, UtcOffset};
use zeroize::{Zeroize, Zeroizing};

pub const MAGIC: &[u8; 4] = b"XLK2";
pub const FORMAT_VERSION: u32 = 2;
pub const MAX_HEADER_LEN: usize = 65_536;
pub const PAYLOAD_ALG: &str = "xchacha20poly1305";
pub const PASSWORD_KDF: &str = "argon2id";
pub const RECOVERY_KDF: &str = "hkdf-sha256";
pub const PAYLOAD_AAD_PREFIX: &str = "XIN-LOCK/vault/v2/payload";
pub const SLOT_AAD_PREFIX: &str = "XIN-LOCK/vault/v2/keyslot";

// ---------------------------------------------------------------------------
// 时间工具（RFC3339 UTC）
// ---------------------------------------------------------------------------

pub fn format_rfc3339_utc(t: OffsetDateTime) -> String {
    const FMT: &[time::format_description::FormatItem<'static>] =
        format_description!("[year]-[month]-[day]T[hour]:[minute]:[second]Z");
    t.to_offset(UtcOffset::UTC).format(FMT).unwrap_or_default()
}

pub fn now_rfc3339() -> String {
    format_rfc3339_utc(OffsetDateTime::now_utc())
}

pub fn is_valid_rfc3339_utc(s: &str) -> bool {
    OffsetDateTime::parse(s, &Rfc3339)
        .map(|dt| dt.offset() == UtcOffset::UTC)
        .unwrap_or(false)
}

// ---------------------------------------------------------------------------
// VaultDoc 模型（随 payload 加密；宽松向前兼容）
// ---------------------------------------------------------------------------

fn default_schema() -> u32 {
    1
}
fn default_line_kind() -> String {
    "text".to_string()
}
fn is_false(b: &bool) -> bool {
    !*b
}

/// 整库明文文档。`customQuick` 为可选的不透明 JSON（具体形状由前端定义），随 vault 一起加密。
///
/// 无损策略：`extra` 通过 `#[serde(flatten)]` 收集所有未识别的顶层键（值原样、相对顺序保留），
/// 写回时追加在已知字段之后；已知字段顺序固定为 schema / tabs / activeTabId / updatedAt / customQuick。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct VaultDoc {
    #[serde(default = "default_schema")]
    pub schema: u32,
    #[serde(default)]
    pub tabs: Vec<Tab>,
    #[serde(rename = "activeTabId", default)]
    pub active_tab_id: Option<String>,
    #[serde(rename = "updatedAt", default)]
    pub updated_at: String,
    #[serde(
        rename = "customQuick",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub custom_quick: Option<Value>,
    /// 未知顶层字段（前向兼容，无损往返）。
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

impl Default for VaultDoc {
    fn default() -> Self {
        Self {
            schema: 1,
            tabs: Vec::new(),
            active_tab_id: None,
            updated_at: String::new(),
            custom_quick: None,
            extra: serde_json::Map::new(),
        }
    }
}

impl VaultDoc {
    /// 新账册的空文档；`updatedAt` 由调用方或 `build_vault` 写入。
    pub fn empty(updated_at: impl Into<String>) -> Self {
        Self {
            schema: 1,
            tabs: Vec::new(),
            active_tab_id: None,
            updated_at: updated_at.into(),
            custom_quick: None,
            extra: serde_json::Map::new(),
        }
    }
}

/// 标签页。`extra` 无损保留未知字段（前向兼容）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Default)]
pub struct Tab {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub order: i64,
    #[serde(default)]
    pub lines: Vec<Line>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// 行内格式区间（前端定义 `k`，如 `b`/`i`/`s`；后端不限制取值、不校验区间合法性）。
/// 未知字段由 `extra` 无损保留。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct StyleSpan {
    #[serde(default)]
    pub s: u32,
    #[serde(default)]
    pub e: u32,
    #[serde(default)]
    pub k: String,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// 行。输出形状尽量贴近前端：`id` 为空省略、`old=false` 省略、`createdAt` 为 None 省略、
/// `styles` 为空省略；`kind` 始终输出（缺省 `"text"`）。未知字段由 `extra` 无损保留。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Line {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub id: String,
    #[serde(default = "default_line_kind")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub styles: Vec<StyleSpan>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub old: bool,
    #[serde(rename = "createdAt", default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

impl Default for Line {
    fn default() -> Self {
        Self {
            id: String::new(),
            kind: default_line_kind(),
            text: None,
            styles: Vec::new(),
            old: false,
            created_at: None,
            extra: serde_json::Map::new(),
        }
    }
}

// ---------------------------------------------------------------------------
// 明文 VaultDoc 及嵌套结构的清零（drop 时清零 String / JSON 字符串字段）
//
// 说明：serde_json 的 `Map<String, Value>` 无法 derive Zeroize，这里手动递归清零；
// 只保证本进程释放前的内存被覆写，不保证已被 OS 回收 / 换出到页面文件的旧副本
// ---------------------------------------------------------------------------

fn zeroize_json_value(v: &mut Value) {
    match v {
        Value::String(s) => s.zeroize(),
        Value::Array(items) => {
            for item in items.iter_mut() {
                zeroize_json_value(item);
            }
            items.clear();
        }
        Value::Object(map) => {
            // 先取走整个 map（保留容量），逐项清零 key / value。
            let taken = std::mem::take(map);
            for (mut k, mut val) in taken {
                k.zeroize();
                zeroize_json_value(&mut val);
            }
        }
        Value::Number(n) => {
            // 数值本身无法覆写寄存器，统一归零后由 JSON 序列化前的克隆丢弃。
            *n = serde_json::Number::from(0);
        }
        Value::Bool(b) => b.zeroize(),
        Value::Null => {}
    }
}

fn zeroize_json_opt(v: &mut Option<Value>) {
    if let Some(val) = v.as_mut() {
        zeroize_json_value(val);
    }
    *v = None;
}

fn zeroize_json_map(map: &mut serde_json::Map<String, Value>) {
    let taken = std::mem::take(map);
    for (mut k, mut val) in taken {
        k.zeroize();
        zeroize_json_value(&mut val);
    }
}

impl Zeroize for StyleSpan {
    fn zeroize(&mut self) {
        self.s.zeroize();
        self.e.zeroize();
        self.k.zeroize();
        zeroize_json_map(&mut self.extra);
    }
}

impl Zeroize for Line {
    fn zeroize(&mut self) {
        self.id.zeroize();
        self.kind.zeroize();
        self.text.zeroize();
        self.old.zeroize();
        self.created_at.zeroize();
        for span in self.styles.iter_mut() {
            span.zeroize();
        }
        self.styles.clear();
        zeroize_json_map(&mut self.extra);
    }
}

impl Zeroize for Tab {
    fn zeroize(&mut self) {
        self.id.zeroize();
        self.name.zeroize();
        self.order.zeroize();
        for line in self.lines.iter_mut() {
            line.zeroize();
        }
        self.lines.clear();
        zeroize_json_map(&mut self.extra);
    }
}

impl Zeroize for VaultDoc {
    fn zeroize(&mut self) {
        self.schema.zeroize();
        for tab in self.tabs.iter_mut() {
            tab.zeroize();
        }
        self.tabs.clear();
        self.active_tab_id.zeroize();
        self.updated_at.zeroize();
        zeroize_json_opt(&mut self.custom_quick);
        zeroize_json_map(&mut self.extra);
    }
}

impl Drop for VaultDoc {
    fn drop(&mut self) {
        self.zeroize();
    }
}

// ---------------------------------------------------------------------------
// 已校验的 Header 模型
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PasswordSlot {
    pub m_kib: u32,
    pub t: u32,
    pub p: u32,
    pub salt: Vec<u8>,
    pub wrap_nonce: [u8; NONCE_LEN],
    pub wrap_ct: [u8; WRAP_CT_LEN],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecoverySlot {
    pub salt: Vec<u8>,
    pub wrap_nonce: [u8; NONCE_LEN],
    pub wrap_ct: [u8; WRAP_CT_LEN],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Header {
    pub format: u32,
    pub vault_id: String,
    pub generation: u64,
    pub created_at: String,
    pub updated_at: String,
    pub payload_nonce: [u8; NONCE_LEN],
    pub password: PasswordSlot,
    pub recovery: Option<RecoverySlot>,
}

impl Header {
    pub fn kdf_spec(&self) -> KdfSpec {
        KdfSpec::new(self.password.m_kib, self.password.t, self.password.p)
    }
    pub fn has_recovery(&self) -> bool {
        self.recovery.is_some()
    }
}

// ---------------------------------------------------------------------------
// 容器与 header 编解码
// ---------------------------------------------------------------------------

/// AAD：payload。
pub fn payload_aad(vault_id: &str, generation: u64) -> Vec<u8> {
    format!("{PAYLOAD_AAD_PREFIX}/{vault_id}/{generation}").into_bytes()
}

/// AAD：key slot（type 为 `password` 或 `recovery`）。
pub fn slot_aad(slot_type: &str, vault_id: &str, generation: u64) -> Vec<u8> {
    format!("{SLOT_AAD_PREFIX}/{slot_type}/{vault_id}/{generation}").into_bytes()
}

/// 生成新的 32 位小写 hex vault_id（16 随机字节）。
pub fn new_vault_id() -> String {
    hex::encode(crypto::random_bytes::<16>())
}

fn decode_b64(s: &str) -> Result<Vec<u8>, AppError> {
    B64.decode(s).map_err(|_| AppError::CorruptFile)
}

fn decode_b64_fixed<const N: usize>(s: &str) -> Result<[u8; N], AppError> {
    let v = decode_b64(s)?;
    v.try_into().map_err(|_| AppError::CorruptFile)
}

fn decode_b64_salt(s: &str) -> Result<Vec<u8>, AppError> {
    let v = decode_b64(s)?;
    crypto::validate_salt_len(&v)?;
    Ok(v)
}

// ---- 序列化输出结构 ----

#[derive(Serialize)]
struct OutHeader<'a> {
    format: u32,
    vault_id: &'a str,
    generation: u64,
    created_at: &'a str,
    updated_at: &'a str,
    payload: OutPayload,
    key_slots: Vec<OutSlot>,
}

#[derive(Serialize)]
struct OutPayload {
    alg: &'static str,
    nonce: String,
}

#[derive(Serialize)]
struct OutSlot {
    #[serde(rename = "type")]
    slot_type: &'static str,
    kdf: &'static str,
    kdf_params: Value,
    wrap: OutWrap,
}

#[derive(Serialize)]
struct OutWrap {
    alg: &'static str,
    nonce: String,
    ct: String,
}

#[derive(Serialize)]
struct OutPasswordKdf {
    m_kib: u32,
    t: u32,
    p: u32,
    salt: String,
}

#[derive(Serialize)]
struct OutRecoveryKdf {
    salt: String,
}

/// 把已校验的 Header 序列化为紧凑 JSON（字段顺序确定；不含秘密）。
pub fn header_to_json(header: &Header) -> Result<String, AppError> {
    let mut slots = Vec::with_capacity(if header.recovery.is_some() { 2 } else { 1 });
    let pw_kdf = serde_json::to_value(OutPasswordKdf {
        m_kib: header.password.m_kib,
        t: header.password.t,
        p: header.password.p,
        salt: B64.encode(&header.password.salt),
    })
    .map_err(|e| AppError::Io(format!("header 序列化失败：{e}")))?;
    slots.push(OutSlot {
        slot_type: "password",
        kdf: PASSWORD_KDF,
        kdf_params: pw_kdf,
        wrap: OutWrap {
            alg: PAYLOAD_ALG,
            nonce: B64.encode(header.password.wrap_nonce),
            ct: B64.encode(header.password.wrap_ct),
        },
    });
    if let Some(rec) = &header.recovery {
        let rec_kdf = serde_json::to_value(OutRecoveryKdf {
            salt: B64.encode(&rec.salt),
        })
        .map_err(|e| AppError::Io(format!("header 序列化失败：{e}")))?;
        slots.push(OutSlot {
            slot_type: "recovery",
            kdf: RECOVERY_KDF,
            kdf_params: rec_kdf,
            wrap: OutWrap {
                alg: PAYLOAD_ALG,
                nonce: B64.encode(rec.wrap_nonce),
                ct: B64.encode(rec.wrap_ct),
            },
        });
    }
    let out = OutHeader {
        format: header.format,
        vault_id: &header.vault_id,
        generation: header.generation,
        created_at: &header.created_at,
        updated_at: &header.updated_at,
        payload: OutPayload {
            alg: PAYLOAD_ALG,
            nonce: B64.encode(header.payload_nonce),
        },
        key_slots: slots,
    };
    serde_json::to_string(&out).map_err(|e| AppError::Io(format!("header 序列化失败：{e}")))
}

// ---- 反序列化 / 校验 ----

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawHeader {
    format: u32,
    vault_id: String,
    generation: u64,
    created_at: String,
    updated_at: String,
    payload: RawPayload,
    key_slots: Vec<RawKeySlot>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawPayload {
    alg: String,
    nonce: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawKeySlot {
    #[serde(rename = "type")]
    slot_type: String,
    kdf: String,
    kdf_params: Value,
    wrap: RawWrap,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawWrap {
    alg: String,
    nonce: String,
    ct: String,
}

fn is_hex_32(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn parse_password_kdf_params(value: &Value) -> Result<(u32, u32, u32, Vec<u8>), AppError> {
    let obj = value.as_object().ok_or(AppError::CorruptFile)?;
    if obj.len() != 4
        || !obj.contains_key("m_kib")
        || !obj.contains_key("t")
        || !obj.contains_key("p")
        || !obj.contains_key("salt")
    {
        return Err(AppError::CorruptFile);
    }
    let m_kib = obj
        .get("m_kib")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok())
        .ok_or(AppError::CorruptFile)?;
    let t = obj
        .get("t")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok())
        .ok_or(AppError::CorruptFile)?;
    let p = obj
        .get("p")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok())
        .ok_or(AppError::CorruptFile)?;
    let salt = obj
        .get("salt")
        .and_then(Value::as_str)
        .ok_or(AppError::CorruptFile)?;
    let salt = decode_b64_salt(salt)?;
    crypto::validate_kdf_spec(KdfSpec::new(m_kib, t, p))?;
    Ok((m_kib, t, p, salt))
}

fn parse_recovery_kdf_params(value: &Value) -> Result<Vec<u8>, AppError> {
    let obj = value.as_object().ok_or(AppError::CorruptFile)?;
    if obj.len() != 1 || !obj.contains_key("salt") {
        return Err(AppError::CorruptFile);
    }
    let salt = obj
        .get("salt")
        .and_then(Value::as_str)
        .ok_or(AppError::CorruptFile)?;
    decode_b64_salt(salt)
}

fn parse_wrap(raw: RawWrap) -> Result<([u8; NONCE_LEN], [u8; WRAP_CT_LEN]), AppError> {
    if raw.alg != PAYLOAD_ALG {
        return Err(AppError::CorruptFile);
    }
    let nonce = decode_b64_fixed::<NONCE_LEN>(&raw.nonce)?;
    let ct = decode_b64_fixed::<WRAP_CT_LEN>(&raw.ct)?;
    Ok((nonce, ct))
}

/// 解析并严格校验 header JSON；任何非法一律 `CorruptFile`。
pub fn parse_header_json(bytes: &[u8]) -> Result<Header, AppError> {
    let raw: RawHeader = serde_json::from_slice(bytes).map_err(|_| AppError::CorruptFile)?;
    if raw.format != FORMAT_VERSION {
        return Err(AppError::CorruptFile);
    }
    if !is_hex_32(&raw.vault_id) {
        return Err(AppError::CorruptFile);
    }
    if raw.generation < 1 {
        return Err(AppError::CorruptFile);
    }
    if !is_valid_rfc3339_utc(&raw.created_at) || !is_valid_rfc3339_utc(&raw.updated_at) {
        return Err(AppError::CorruptFile);
    }
    if raw.payload.alg != PAYLOAD_ALG {
        return Err(AppError::CorruptFile);
    }
    let payload_nonce = decode_b64_fixed::<NONCE_LEN>(&raw.payload.nonce)?;

    let mut password: Option<PasswordSlot> = None;
    let mut recovery_slot: Option<RecoverySlot> = None;
    for slot in raw.key_slots {
        let (wrap_nonce, wrap_ct) = parse_wrap(slot.wrap)?;
        match slot.slot_type.as_str() {
            "password" => {
                if password.is_some() {
                    return Err(AppError::CorruptFile); // 重复 slot
                }
                if slot.kdf != PASSWORD_KDF {
                    return Err(AppError::CorruptFile);
                }
                let (m_kib, t, p, salt) = parse_password_kdf_params(&slot.kdf_params)?;
                password = Some(PasswordSlot {
                    m_kib,
                    t,
                    p,
                    salt,
                    wrap_nonce,
                    wrap_ct,
                });
            }
            "recovery" => {
                if recovery_slot.is_some() {
                    return Err(AppError::CorruptFile); // 重复 slot
                }
                if slot.kdf != RECOVERY_KDF {
                    return Err(AppError::CorruptFile);
                }
                let salt = parse_recovery_kdf_params(&slot.kdf_params)?;
                recovery_slot = Some(RecoverySlot {
                    salt,
                    wrap_nonce,
                    wrap_ct,
                });
            }
            _ => return Err(AppError::CorruptFile), // 未知 slot type
        }
    }
    let password = password.ok_or(AppError::CorruptFile)?; // 缺 password slot

    Ok(Header {
        format: raw.format,
        vault_id: raw.vault_id,
        generation: raw.generation,
        created_at: raw.created_at,
        updated_at: raw.updated_at,
        payload_nonce,
        password,
        recovery: recovery_slot,
    })
}

/// 已解析的容器：header（已校验）+ 原始容器字节（payload 密文按偏移借用，R11 避免 to_vec 全量复制）。
#[derive(Clone, Debug)]
pub struct ParsedVault {
    pub header: Header,
    container: Vec<u8>,
    payload_offset: usize,
}

impl ParsedVault {
    /// payload 密文切片（不复制）。
    pub fn payload_ct(&self) -> &[u8] {
        &self.container[self.payload_offset..]
    }

    /// 原始容器字节（不复制）。
    pub fn container_bytes(&self) -> &[u8] {
        &self.container
    }
}

/// 解析容器并接管调用方已有的 `Vec<u8>`（生产中优先使用，避免再次复制 payload）。
pub fn parse_container_owned(bytes: Vec<u8>) -> Result<ParsedVault, AppError> {
    if bytes.len() < 8 || &bytes[..4] != MAGIC {
        return Err(AppError::CorruptFile);
    }
    let header_len = u32::from_le_bytes(bytes[4..8].try_into().expect("4 bytes")) as usize;
    if header_len > MAX_HEADER_LEN {
        return Err(AppError::CorruptFile);
    }
    // header_len 不得超过文件剩余长度（防越界 / 溢出）
    let rest = bytes.len() - 8;
    if header_len > rest {
        return Err(AppError::CorruptFile);
    }
    let header_end = 8 + header_len;
    let header = parse_header_json(&bytes[8..header_end])?;
    if bytes.len() - header_end < TAG_LEN {
        return Err(AppError::CorruptFile);
    }
    Ok(ParsedVault {
        header,
        container: bytes,
        payload_offset: header_end,
    })
}

/// 解析容器（借用切片版本；测试 / 少量路径用，内部会复制一次原始字节）。
pub fn parse_container(bytes: &[u8]) -> Result<ParsedVault, AppError> {
    parse_container_owned(bytes.to_vec())
}

/// 组装容器：magic + u32 LE header_len + header JSON + payload_ct。
pub fn encode_container(header_json: &[u8], payload_ct: &[u8]) -> Result<Vec<u8>, AppError> {
    if header_json.len() > MAX_HEADER_LEN {
        return Err(AppError::Io("header 超过 64 KiB 上限".to_string()));
    }
    if payload_ct.len() < TAG_LEN {
        return Err(AppError::Io("payload 密文过短".to_string()));
    }
    let mut out = Vec::with_capacity(8 + header_json.len() + payload_ct.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&(header_json.len() as u32).to_le_bytes());
    out.extend_from_slice(header_json);
    out.extend_from_slice(payload_ct);
    Ok(out)
}

// ---------------------------------------------------------------------------
// 解锁
// ---------------------------------------------------------------------------

/// 解锁成功后的结果（含仅驻留 Rust 内存的 DEK，`Zeroizing` 离开作用域清零）。
pub struct Unlocked {
    pub header: Header,
    pub doc: VaultDoc,
    pub dek: Zeroizing<[u8; DEK_LEN]>,
}

impl std::fmt::Debug for Unlocked {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Unlocked")
            .field("header", &self.header)
            .field("doc", &self.doc)
            .field("dek", &"<redacted>")
            .finish()
    }
}

fn dek_from_plaintext(pt: Zeroizing<Vec<u8>>) -> Result<Zeroizing<[u8; DEK_LEN]>, AppError> {
    if pt.len() != DEK_LEN {
        return Err(AppError::CorruptFile);
    }
    let mut dek = Zeroizing::new([0u8; DEK_LEN]);
    dek.copy_from_slice(&pt);
    Ok(dek)
}

impl ParsedVault {
    /// 用主密码解 password slot → DEK → 解 payload（AEAD 验签通过才返回明文）。
    pub fn unlock_password(&self, password: &[u8]) -> Result<Unlocked, AppError> {
        let spec = self.header.kdf_spec();
        let kek = crypto::derive_argon2id(password, &self.header.password.salt, spec)?;
        let aad = slot_aad("password", &self.header.vault_id, self.header.generation);
        let pt = crypto::aead_open(
            &kek,
            &self.header.password.wrap_nonce,
            &self.header.password.wrap_ct,
            &aad,
        )
        .ok_or(AppError::WrongPassword)?;
        let dek = dek_from_plaintext(pt)?;
        let doc = self.decrypt_payload(&dek)?;
        Ok(Unlocked {
            header: self.header.clone(),
            doc,
            dek,
        })
    }

    /// 用恢复密钥解 recovery slot → DEK → 解 payload。
    ///
    /// 错误区分：无 recovery slot → `RecoveryKeyMissing`；格式/CRC 错 → `RecoveryKeyInvalid`
    /// （空 → `RecoveryKeyEmpty`）；CRC 过但 slot 解封失败 → `RecoveryKeyIncorrect`；
    /// slot 成功但 payload 验签失败 → `CorruptPayload`。
    pub fn unlock_recovery(&self, recovery_key_input: &str) -> Result<Unlocked, AppError> {
        let slot = self
            .header
            .recovery
            .as_ref()
            .ok_or(AppError::RecoveryKeyMissing)?;
        let entropy = recovery::decode_recovery_key(recovery_key_input)
            .map_err(|e: RecoveryKeyError| e.into_app_error())?;
        let kek = crypto::derive_recovery_kek(&entropy[..], &slot.salt)?;
        let aad = slot_aad("recovery", &self.header.vault_id, self.header.generation);
        let pt = crypto::aead_open(&kek, &slot.wrap_nonce, &slot.wrap_ct, &aad)
            .ok_or(AppError::RecoveryKeyIncorrect)?;
        let dek = dek_from_plaintext(pt)?;
        let doc = self.decrypt_payload(&dek)?;
        Ok(Unlocked {
            header: self.header.clone(),
            doc,
            dek,
        })
    }

    /// 用 DEK 解 payload 并解析 VaultDoc。AEAD 失败或 JSON 非法 → `CorruptPayload`。
    pub fn decrypt_payload(&self, dek: &[u8; DEK_LEN]) -> Result<VaultDoc, AppError> {
        let aad = payload_aad(&self.header.vault_id, self.header.generation);
        let pt = crypto::aead_open(dek, &self.header.payload_nonce, self.payload_ct(), &aad)
            .ok_or(AppError::CorruptPayload)?;
        serde_json::from_slice::<VaultDoc>(&pt).map_err(|_| AppError::CorruptPayload)
    }
}

// ---------------------------------------------------------------------------
// 构造新账册 / 轮换（生成新 DEK、新 slot、重加密 payload）
// ---------------------------------------------------------------------------

/// 底层构造结果。
pub struct BuiltVault {
    pub bytes: Vec<u8>,
    pub header: Header,
    pub doc: VaultDoc,
    pub dek: Zeroizing<[u8; DEK_LEN]>,
    /// 仅当 `with_recovery == true` 时为 `Some`（一次性返回给前端展示）。
    pub recovery_key: Option<String>,
}

fn seal_dek(
    kek: &[u8; DEK_LEN],
    dek: &[u8; DEK_LEN],
    aad: &[u8],
) -> Result<([u8; NONCE_LEN], [u8; WRAP_CT_LEN]), AppError> {
    let nonce = crypto::generate_nonce();
    let ct = crypto::aead_seal(kek, &nonce, dek, aad)?;
    let ct: [u8; WRAP_CT_LEN] = ct
        .try_into()
        .map_err(|_| AppError::Io("wrap 密文长度异常".to_string()))?;
    Ok((nonce, ct))
}

fn seal_payload(
    dek: &[u8; DEK_LEN],
    vault_id: &str,
    generation: u64,
    doc: &VaultDoc,
) -> Result<([u8; NONCE_LEN], Vec<u8>), AppError> {
    let plaintext = Zeroizing::new(
        serde_json::to_vec(doc).map_err(|e| AppError::Io(format!("文档序列化失败：{e}")))?,
    );
    let nonce = crypto::generate_nonce();
    let aad = payload_aad(vault_id, generation);
    let ct = crypto::aead_seal(dek, &nonce, &plaintext, &aad)?;
    Ok((nonce, ct))
}

/// 构造完整的账册字节（创建或轮换共用）。
///
/// - `vault_id` 每库随机生成后不变；`generation` 每次轮换 +1；`created_at` 轮换时保持不变。
/// - 文档 `updatedAt` 会被写成 `now`，header `updated_at` 同为 `now`。
/// - `with_recovery == true` 时生成新恢复密钥并加入 recovery slot，一次性返回格式化字符串。
#[allow(clippy::too_many_arguments)]
pub fn build_vault(
    vault_id: String,
    generation: u64,
    created_at: String,
    now: String,
    mut doc: VaultDoc,
    password: &[u8],
    kdf: KdfSpec,
    with_recovery: bool,
) -> Result<BuiltVault, AppError> {
    crypto::validate_kdf_spec(kdf)?;
    doc.updated_at = now.clone();
    let dek = crypto::generate_dek();

    // password slot
    let pw_salt = crypto::generate_salt();
    let pw_kek = crypto::derive_argon2id(password, &pw_salt, kdf)?;
    let pw_aad = slot_aad("password", &vault_id, generation);
    let (pw_wrap_nonce, pw_wrap_ct) = seal_dek(&pw_kek, &dek, &pw_aad)?;
    let password_slot = PasswordSlot {
        m_kib: kdf.m_kib,
        t: kdf.t,
        p: kdf.p,
        salt: pw_salt.to_vec(),
        wrap_nonce: pw_wrap_nonce,
        wrap_ct: pw_wrap_ct,
    };

    // recovery slot（可选）
    let (recovery_slot, recovery_key) = if with_recovery {
        let (formatted, entropy) = recovery::generate_recovery_key();
        let salt = crypto::generate_salt();
        let kek = crypto::derive_recovery_kek(&entropy[..], &salt)?;
        let aad = slot_aad("recovery", &vault_id, generation);
        let (wrap_nonce, wrap_ct) = seal_dek(&kek, &dek, &aad)?;
        (
            Some(RecoverySlot {
                salt: salt.to_vec(),
                wrap_nonce,
                wrap_ct,
            }),
            Some(formatted),
        )
    } else {
        (None, None)
    };

    // payload
    let (payload_nonce, payload_ct) = seal_payload(&dek, &vault_id, generation, &doc)?;

    let header = Header {
        format: FORMAT_VERSION,
        vault_id,
        generation,
        created_at,
        updated_at: now,
        payload_nonce,
        password: password_slot,
        recovery: recovery_slot,
    };
    let header_json = header_to_json(&header)?;
    let bytes = encode_container(header_json.as_bytes(), &payload_ct)?;

    Ok(BuiltVault {
        bytes,
        header,
        doc,
        dek,
        recovery_key,
    })
}

/// 保存时重加密 payload：沿用 DEK / generation / slots / vault_id，仅换新随机 nonce 与 `now`。
/// 返回新的完整容器字节与写入文档的 `updated_at`。
pub fn reseal_payload(
    base_header: &Header,
    dek: &[u8; DEK_LEN],
    doc: &mut VaultDoc,
    now: &str,
) -> Result<Vec<u8>, AppError> {
    doc.updated_at = now.to_string();
    let (payload_nonce, payload_ct) =
        seal_payload(dek, &base_header.vault_id, base_header.generation, doc)?;
    let mut header = base_header.clone();
    header.updated_at = now.to_string();
    header.payload_nonce = payload_nonce;
    let header_json = header_to_json(&header)?;
    encode_container(header_json.as_bytes(), &payload_ct)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::STANDARD as B64;

    const VID: &str = "00112233445566778899aabbccddeeff";
    const CREATED: &str = "2026-12-28T00:00:00Z";
    const NOW: &str = "2026-12-28T01:02:03Z";

    fn fast() -> KdfSpec {
        KdfSpec::test_fast()
    }

    fn make_doc() -> VaultDoc {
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
                        text: Some("账号：alice\n密码：s3cret".into()),
                        styles: vec![
                            StyleSpan {
                                s: 0,
                                e: 2,
                                k: "b".into(),
                                ..Default::default()
                            },
                            StyleSpan {
                                s: 5,
                                e: 8,
                                k: "s".into(),
                                ..Default::default()
                            },
                        ],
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
            updated_at: NOW.into(),
            custom_quick: Some(
                serde_json::json!([{"id":"q1","name":"邮箱","text":"user@example.com"}]),
            ),
            extra: serde_json::Map::new(),
        }
    }

    fn make_vault(password: &str, with_recovery: bool, doc: VaultDoc) -> BuiltVault {
        build_vault(
            VID.to_string(),
            1,
            CREATED.to_string(),
            NOW.to_string(),
            doc,
            password.as_bytes(),
            fast(),
            with_recovery,
        )
        .unwrap()
    }

    fn split_header(bytes: &[u8]) -> (Value, Vec<u8>) {
        assert_eq!(&bytes[..4], MAGIC);
        let len = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
        let header: Value = serde_json::from_slice(&bytes[8..8 + len]).unwrap();
        (header, bytes[8 + len..].to_vec())
    }

    fn join_header(header: &Value, payload: &[u8]) -> Vec<u8> {
        let hb = serde_json::to_vec(header).unwrap();
        encode_container(&hb, payload).unwrap()
    }

    fn error_for_password(bytes: &[u8], password: &str) -> AppError {
        parse_container(bytes)
            .unwrap()
            .unlock_password(password.as_bytes())
            .err()
            .unwrap()
    }

    fn error_for_recovery(bytes: &[u8], key: &str) -> AppError {
        parse_container(bytes)
            .unwrap()
            .unlock_recovery(key)
            .err()
            .unwrap()
    }

    #[test]
    fn aad_strings_are_exact() {
        assert_eq!(
            String::from_utf8(payload_aad("abc", 3)).unwrap(),
            "XIN-LOCK/vault/v2/payload/abc/3"
        );
        assert_eq!(
            String::from_utf8(slot_aad("password", "abc", 3)).unwrap(),
            "XIN-LOCK/vault/v2/keyslot/password/abc/3"
        );
        assert_eq!(
            String::from_utf8(slot_aad("recovery", "abc", 1)).unwrap(),
            "XIN-LOCK/vault/v2/keyslot/recovery/abc/1"
        );
    }

    #[test]
    fn create_unlock_with_and_without_recovery() {
        let doc = make_doc();
        // with recovery
        let built = make_vault("correct horse", true, doc.clone());
        let rec = built.recovery_key.clone().unwrap();
        assert_eq!(rec.split('-').count(), 6);
        let parsed = parse_container(&built.bytes).unwrap();
        let unlocked = parsed.unlock_password(b"correct horse").unwrap();
        assert_eq!(unlocked.doc, doc);
        assert!(unlocked.header.has_recovery());
        assert_eq!(unlocked.header.generation, 1);
        assert_eq!(unlocked.header.vault_id, VID);
        // 恢复密钥（带分隔 / 小写 / 混合）
        let unlocked_rec = parsed.unlock_recovery(&rec).unwrap();
        assert_eq!(unlocked_rec.doc, doc);
        let lower_spaced = rec.to_lowercase().replace('-', " ");
        assert_eq!(parsed.unlock_recovery(&lower_spaced).unwrap().doc, doc);

        // 错密码 → WrongPassword
        assert_eq!(
            parsed.unlock_password(b"wrong horse").unwrap_err(),
            AppError::WrongPassword
        );
        // 空 / 坏格式 / CRC 过但错 key
        assert_eq!(
            parsed.unlock_recovery("").unwrap_err(),
            AppError::RecoveryKeyEmpty
        );
        assert_eq!(
            parsed.unlock_recovery("   - ").unwrap_err(),
            AppError::RecoveryKeyEmpty
        );
        assert_eq!(
            parsed.unlock_recovery("nope").unwrap_err(),
            AppError::RecoveryKeyInvalid
        );
        assert_eq!(
            parsed
                .unlock_recovery("ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZWB")
                .unwrap_err(),
            AppError::RecoveryKeyIncorrect
        );

        // without recovery
        let built_no = make_vault("pw-only", false, doc.clone());
        assert!(built_no.recovery_key.is_none());
        let parsed_no = parse_container(&built_no.bytes).unwrap();
        assert!(parsed_no.header.recovery.is_none());
        assert_eq!(parsed_no.unlock_password(b"pw-only").unwrap().doc, doc);
        assert_eq!(
            parsed_no.unlock_recovery(&rec).unwrap_err(),
            AppError::RecoveryKeyMissing
        );
    }

    #[test]
    fn password_uses_raw_utf8_no_normalization() {
        let password = "Pässwörd 密码\t ";
        let built = make_vault(password, false, make_doc());
        let parsed = parse_container(&built.bytes).unwrap();
        assert!(parsed.unlock_password(password.as_bytes()).is_ok());
        assert_eq!(
            parsed
                .unlock_password("Pässwörd 密码 ".as_bytes())
                .unwrap_err(),
            AppError::WrongPassword
        );
        // 全角/大小写变体不算同一密码
        assert_eq!(
            parsed
                .unlock_password("PÄSSWÖRD 密码\t ".as_bytes())
                .unwrap_err(),
            AppError::WrongPassword
        );
    }

    #[test]
    fn header_json_matches_contract_snapshot() {
        // 足够独特的密码：header 中 salt/nonce/ct 是随机 base64（字母表含 p/w），
        // 短串（如 "pw"）有概率偶然出现在随机串里，导致「不泄露密码」断言误报；
        // 改用长而独特的密码，随机命中的概率可忽略。
        let password = "pw-secret-9f3a2b7c-XINLOCK";
        let built = make_vault(password, true, VaultDoc::empty(NOW));
        let (header, _payload) = split_header(&built.bytes);
        let obj = header.as_object().unwrap();
        // 顶层键与顺序
        let keys: Vec<&str> = obj.keys().map(String::as_str).collect();
        assert_eq!(
            keys,
            vec![
                "format",
                "vault_id",
                "generation",
                "created_at",
                "updated_at",
                "payload",
                "key_slots"
            ]
        );
        assert_eq!(obj["format"], 2);
        assert_eq!(obj["vault_id"], VID);
        assert_eq!(obj["vault_id"].as_str().unwrap().len(), 32);
        assert_eq!(obj["generation"], 1);
        assert_eq!(obj["created_at"], CREATED);
        assert_eq!(obj["updated_at"], NOW);
        assert!(is_valid_rfc3339_utc(obj["created_at"].as_str().unwrap()));
        assert!(is_valid_rfc3339_utc(obj["updated_at"].as_str().unwrap()));

        let payload = obj["payload"].as_object().unwrap();
        assert_eq!(payload.len(), 2);
        assert_eq!(payload["alg"], "xchacha20poly1305");
        let pn = B64.decode(payload["nonce"].as_str().unwrap()).unwrap();
        assert_eq!(pn.len(), 24);

        let slots = obj["key_slots"].as_array().unwrap();
        assert_eq!(slots.len(), 2);
        let pw = slots[0].as_object().unwrap();
        let pw_keys: Vec<&str> = pw.keys().map(String::as_str).collect();
        assert_eq!(pw_keys, vec!["type", "kdf", "kdf_params", "wrap"]);
        assert_eq!(pw["type"], "password");
        assert_eq!(pw["kdf"], "argon2id");
        let p = pw["kdf_params"].as_object().unwrap();
        let p_keys: Vec<&str> = p.keys().map(String::as_str).collect();
        assert_eq!(p_keys, vec!["m_kib", "t", "p", "salt"]);
        assert_eq!(p["m_kib"], 8192);
        assert_eq!(p["t"], 1);
        assert_eq!(p["p"], 1);
        assert_eq!(B64.decode(p["salt"].as_str().unwrap()).unwrap().len(), 16);
        let pw_wrap = pw["wrap"].as_object().unwrap();
        let wrap_keys: Vec<&str> = pw_wrap.keys().map(String::as_str).collect();
        assert_eq!(wrap_keys, vec!["alg", "nonce", "ct"]);
        assert_eq!(pw_wrap["alg"], "xchacha20poly1305");
        assert_eq!(
            B64.decode(pw_wrap["nonce"].as_str().unwrap())
                .unwrap()
                .len(),
            24
        );
        assert_eq!(
            B64.decode(pw_wrap["ct"].as_str().unwrap()).unwrap().len(),
            48
        );

        let rec = slots[1].as_object().unwrap();
        assert_eq!(rec["type"], "recovery");
        assert_eq!(rec["kdf"], "hkdf-sha256");
        let rp = rec["kdf_params"].as_object().unwrap();
        let rp_keys: Vec<&str> = rp.keys().map(String::as_str).collect();
        assert_eq!(rp_keys, vec!["salt"]);
        assert_eq!(B64.decode(rp["salt"].as_str().unwrap()).unwrap().len(), 16);
        assert_eq!(
            B64.decode(rec["wrap"]["ct"].as_str().unwrap())
                .unwrap()
                .len(),
            48
        );

        // header 中不含任何密码/恢复密钥/明文
        let raw_header = {
            let len = u32::from_le_bytes(built.bytes[4..8].try_into().unwrap()) as usize;
            String::from_utf8(built.bytes[8..8 + len].to_vec()).unwrap()
        };
        assert!(!raw_header.contains(password));
        assert!(!raw_header.contains(&built.recovery_key.unwrap()));
        assert!(!raw_header.contains("alice"));
    }

    #[test]
    fn payload_tamper_yields_corrupt_payload() {
        let built = make_vault("pw", true, make_doc());
        let rec = built.recovery_key.clone().unwrap();
        let (header, mut payload) = split_header(&built.bytes);
        // 改第一个载荷密文字节
        payload[0] ^= 0x01;
        let tampered = join_header(&header, &payload);
        assert_eq!(
            error_for_password(&tampered, "pw"),
            AppError::CorruptPayload
        );
        assert_eq!(
            error_for_recovery(&tampered, &rec),
            AppError::CorruptPayload
        );
        // strict av 改 tag 最后一字节
        let (_, mut payload2) = split_header(&built.bytes);
        let n = payload2.len();
        payload2[n - 1] ^= 0x80;
        let tampered2 = join_header(&header, &payload2);
        assert_eq!(
            error_for_password(&tampered2, "pw"),
            AppError::CorruptPayload
        );
        // 截断 payload（仍 ≥ 16B）→ AEAD 失败 → CorruptPayload
        let (_, payload3) = split_header(&built.bytes);
        let truncated = join_header(&header, &payload3[..payload3.len() - 1]);
        assert_eq!(
            error_for_password(&truncated, "pw"),
            AppError::CorruptPayload
        );
        // 截断到 < 16B → 容器层非法 → CorruptFile
        let hb = serde_json::to_vec(&header).unwrap();
        let mut tiny = Vec::new();
        tiny.extend_from_slice(MAGIC);
        tiny.extend_from_slice(&(hb.len() as u32).to_le_bytes());
        tiny.extend_from_slice(&hb);
        tiny.extend_from_slice(&payload3[..10]);
        assert_eq!(parse_container(&tiny).unwrap_err(), AppError::CorruptFile);
    }

    #[test]
    fn wrap_tamper_yields_credential_errors() {
        let built = make_vault("pw", true, make_doc());
        let rec = built.recovery_key.clone().unwrap();
        let (mut header, payload) = split_header(&built.bytes);

        // 改 password wrap.ct
        let mut h1 = header.clone();
        let ct = h1["key_slots"][0]["wrap"]["ct"]
            .as_str()
            .unwrap()
            .to_string();
        let mut ct_bytes = B64.decode(&ct).unwrap();
        ct_bytes[0] ^= 0x01;
        h1["key_slots"][0]["wrap"]["ct"] = Value::String(B64.encode(&ct_bytes));
        let b1 = join_header(&h1, &payload);
        assert_eq!(error_for_password(&b1, "pw"), AppError::WrongPassword);
        // 恢复仍可解（只有 password slot 被改）
        assert!(parse_container(&b1).unwrap().unlock_recovery(&rec).is_ok());

        // 改 recovery wrap.ct
        let mut h2 = header.clone();
        let ct2 = h2["key_slots"][1]["wrap"]["ct"]
            .as_str()
            .unwrap()
            .to_string();
        let mut ct2_bytes = B64.decode(&ct2).unwrap();
        ct2_bytes[0] ^= 0x01;
        h2["key_slots"][1]["wrap"]["ct"] = Value::String(B64.encode(&ct2_bytes));
        let b2 = join_header(&h2, &payload);
        assert_eq!(
            error_for_recovery(&b2, &rec),
            AppError::RecoveryKeyIncorrect
        );
        assert!(parse_container(&b2).unwrap().unlock_password(b"pw").is_ok());

        // 改 wrap.nonce
        let mut h3 = header.clone();
        let nonce = h3["key_slots"][0]["wrap"]["nonce"]
            .as_str()
            .unwrap()
            .to_string();
        let mut n = B64.decode(&nonce).unwrap();
        n[0] ^= 0x01;
        h3["key_slots"][0]["wrap"]["nonce"] = Value::String(B64.encode(&n));
        let b3 = join_header(&h3, &payload);
        assert_eq!(error_for_password(&b3, "pw"), AppError::WrongPassword);

        // 改 password salt（合法长度）→ KEK 变 → WrongPassword
        let mut h4 = header.clone();
        h4["key_slots"][0]["kdf_params"]["salt"] = Value::String(B64.encode([9u8; 16]));
        let b4 = join_header(&h4, &payload);
        assert_eq!(error_for_password(&b4, "pw"), AppError::WrongPassword);
        let _ = &mut header;
    }

    #[test]
    fn vault_id_generation_and_payload_nonce_are_bound_by_aad() {
        let built = make_vault("pw", true, make_doc());
        let rec = built.recovery_key.clone().unwrap();
        let (header, payload) = split_header(&built.bytes);

        // 改 vault_id（合法 32 hex）→ slot AAD 不匹配
        let mut h1 = header.clone();
        h1["vault_id"] = Value::String("ffeeddccbbaa99887766554433221100".into());
        let b1 = join_header(&h1, &payload);
        assert_eq!(error_for_password(&b1, "pw"), AppError::WrongPassword);
        assert_eq!(
            error_for_recovery(&b1, &rec),
            AppError::RecoveryKeyIncorrect
        );

        // 改 generation → slot AAD 不匹配
        let mut h2 = header.clone();
        h2["generation"] = Value::from(2);
        let b2 = join_header(&h2, &payload);
        assert_eq!(error_for_password(&b2, "pw"), AppError::WrongPassword);
        assert_eq!(
            error_for_recovery(&b2, &rec),
            AppError::RecoveryKeyIncorrect
        );

        // 改 payload nonce → payload AAD / nonce 不匹配 → slot 成功、payload 失败
        let mut h3 = header.clone();
        let mut pn = B64
            .decode(h3["payload"]["nonce"].as_str().unwrap())
            .unwrap();
        pn[0] ^= 0x01;
        h3["payload"]["nonce"] = Value::String(B64.encode(&pn));
        let b3 = join_header(&h3, &payload);
        assert_eq!(error_for_password(&b3, "pw"), AppError::CorruptPayload);

        // 用原 DEK 以「错误的 generation AAD」重新加密 payload → CorruptPayload
        let parsed = parse_container(&built.bytes).unwrap();
        let dek = parsed.unlock_password(b"pw").unwrap().dek;
        let doc = make_doc();
        let plaintext = serde_json::to_vec(&doc).unwrap();
        let nonce = crypto::generate_nonce();
        let wrong_aad = payload_aad(VID, 2); // header 仍是 generation 1
        let ct = crypto::aead_seal(&dek, &nonce, &plaintext, &wrong_aad).unwrap();
        let mut h4 = header.clone();
        h4["payload"]["nonce"] = Value::String(B64.encode(nonce));
        let b4 = join_header(&h4, &ct);
        assert_eq!(error_for_password(&b4, "pw"), AppError::CorruptPayload);

        // created_at / updated_at 不进 AAD：改为另一个合法 UTC 时间仍可解锁
        let mut h5 = header.clone();
        h5["created_at"] = Value::String("2020-01-02T03:04:05Z".into());
        h5["updated_at"] = Value::String("2030-12-31T23:59:59Z".into());
        let b5 = join_header(&h5, &payload);
        assert!(parse_container(&b5).unwrap().unlock_password(b"pw").is_ok());
    }

    #[test]
    fn slot_swap_and_relabel_are_rejected() {
        let built = make_vault("pw", true, make_doc());
        let rec = built.recovery_key.clone().unwrap();
        let (header, payload) = split_header(&built.bytes);

        // 互换两个 slot 的 wrap（type 不变）→ 各自 AAD 不匹配
        let mut h1 = header.clone();
        let a = h1["key_slots"][0]["wrap"].clone();
        let b = h1["key_slots"][1]["wrap"].clone();
        h1["key_slots"][0]["wrap"] = b;
        h1["key_slots"][1]["wrap"] = a;
        let bytes1 = join_header(&h1, &payload);
        assert_eq!(error_for_password(&bytes1, "pw"), AppError::WrongPassword);
        assert_eq!(
            error_for_recovery(&bytes1, &rec),
            AppError::RecoveryKeyIncorrect
        );

        // 互换整个 slot（含 type/kdf/kdf_params/wrap）：结构非法（password kdf 不对应 / 重复）
        let mut h2 = header.clone();
        let s0 = h2["key_slots"][0].clone();
        let s1 = h2["key_slots"][1].clone();
        h2["key_slots"][0] = s1;
        h2["key_slots"][1] = s0;
        let bytes2 = join_header(&h2, &payload);
        // 第一个 slot 是 recovery（kdf hkdf），第二个是 password：结构本身允许任意顺序，
        // 但两个 slot 的 wrap 内容仍各自对应原 type，因此可正常解锁（只是顺序交换）。
        let parsed2 = parse_container(&bytes2).unwrap();
        assert!(parsed2.unlock_password(b"pw").is_ok());
        assert!(parsed2.unlock_recovery(&rec).is_ok());

        // 把 password slot 的 type 改成 recovery（两 slot 类型重复）→ CorruptFile
        let mut h3 = header.clone();
        h3["key_slots"][0]["type"] = Value::String("recovery".into());
        let bytes3 = join_header(&h3, &payload);
        assert_eq!(parse_container(&bytes3).unwrap_err(), AppError::CorruptFile);

        // 把 recovery slot 删掉、password slot 改为 recovery 并换 hkdf：无 password slot → CorruptFile
        let rec_salt = header["key_slots"][1]["kdf_params"]["salt"].clone();
        let rec_wrap = header["key_slots"][1]["wrap"].clone();
        let mut h4 = header.clone();
        h4["key_slots"] = serde_json::json!([{
            "type": "recovery",
            "kdf": "hkdf-sha256",
            "kdf_params": { "salt": rec_salt },
            "wrap": rec_wrap
        }]);
        let bytes4 = join_header(&h4, &payload);
        assert_eq!(parse_container(&bytes4).unwrap_err(), AppError::CorruptFile);

        // 直接验证：用 recovery slot 的 KEK 但以 password AAD 包封 → 作为 password wrap 无法解封
        let parsed = parse_container(&built.bytes).unwrap();
        let entropy = recovery::decode_recovery_key(&rec).unwrap();
        let rec_kek = crypto::derive_recovery_kek(
            &entropy[..],
            &parsed.header.recovery.as_ref().unwrap().salt,
        )
        .unwrap();
        let plaintext_dek = Zeroizing::new([0x42u8; 32]);
        let wrong_nonce = crypto::generate_nonce();
        let wrong_aad = slot_aad("password", VID, 1);
        let ct = crypto::aead_seal(&rec_kek, &wrong_nonce, &plaintext_dek[..], &wrong_aad).unwrap();
        let mut h5 = header.clone();
        h5["key_slots"][0]["kdf_params"] = serde_json::json!({
            "m_kib": 8192, "t": 1, "p": 1, "salt": B64.encode([3u8; 16])
        });
        h5["key_slots"][0]["wrap"] = serde_json::json!({
            "alg": "xchacha20poly1305",
            "nonce": B64.encode(wrong_nonce),
            "ct": B64.encode(ct),
        });
        let bytes5 = join_header(&h5, &payload);
        assert_eq!(error_for_password(&bytes5, "pw"), AppError::WrongPassword);
    }

    #[test]
    fn cross_vault_header_and_payload_cannot_mix() {
        let a = make_vault("pw-a", true, make_doc());
        let b = make_vault("pw-b", false, VaultDoc::empty(NOW));
        let (header_a, _payload_a) = split_header(&a.bytes);
        let (_, payload_b) = split_header(&b.bytes);
        // A header + B payload：A 密码解槽成功，但 payload AEAD 失败
        let mixed = join_header(&header_a, &payload_b);
        assert_eq!(error_for_password(&mixed, "pw-a"), AppError::CorruptPayload);

        // B header + A payload（B 无 recovery）
        let (header_b, _payload_b) = split_header(&b.bytes);
        let (_, payload_a) = split_header(&a.bytes);
        let mixed2 = join_header(&header_b, &payload_a);
        assert_eq!(
            error_for_password(&mixed2, "pw-b"),
            AppError::CorruptPayload
        );

        // A header 的 vault_id 改成 B 的（B 的 vault_id 也是同一 VID 常量）——换用不同 vault_id 的 C
        let c = build_vault(
            "abcdefabcdefabcdefabcdefabcdefab".into(),
            1,
            CREATED.into(),
            NOW.into(),
            VaultDoc::empty(NOW),
            b"pw-a",
            fast(),
            false,
        )
        .unwrap();
        let (header_c, payload_c) = split_header(&c.bytes);
        // C header（不同 vault_id / 不同 DEK）配 A？改用 A 的 payload + C 的 slot 无法解
        let mut header_c2 = header_c.clone();
        header_c2["vault_id"] = Value::String(VID.into());
        let mixed3 = join_header(&header_c2, &payload_c);
        // C 的 slot 是用 C vault_id 的 AAD 包封的，改回 A 的 vault_id → slot 解封失败
        assert_eq!(error_for_password(&mixed3, "pw-a"), AppError::WrongPassword);
    }

    #[test]
    fn structural_corruption_always_yields_corrupt_file() {
        let built = make_vault("pw", true, make_doc());
        let rec = built.recovery_key.clone().unwrap();
        let (header, payload) = split_header(&built.bytes);
        let check = |bytes: &[u8]| {
            let err = parse_container(bytes).err().unwrap_or_else(|| {
                // 解析通过的话，至少解锁者应失败；但结构非法用例必须全部在解析阶段失败
                panic!("expected CorruptFile parse failure")
            });
            assert_eq!(err, AppError::CorruptFile);
        };

        // magic 不符 / 太短
        let mut b = built.bytes.clone();
        b[3] = b'1';
        check(&b);
        check(b"XLK");
        check(b"");
        // header_len > 64 KiB
        let mut b = built.bytes.clone();
        b[4..8].copy_from_slice(&(MAX_HEADER_LEN as u32 + 1).to_le_bytes());
        check(&b);
        // header_len 超出文件剩余长度
        let mut b = built.bytes.clone();
        let hlen = u32::from_le_bytes(b[4..8].try_into().unwrap());
        b[4..8].copy_from_slice(&(hlen + 1).to_le_bytes());
        check(&b);
        // header_len 巨大（溢出风险）
        let mut b = built.bytes.clone();
        b[4..8].copy_from_slice(&u32::MAX.to_le_bytes());
        check(&b);
        // 非法 JSON
        let bad_header = encode_container(b"{not json", &payload).unwrap();
        check(&bad_header);
        // header 不是 UTF-8
        let bad_utf8 = encode_container(&[0xff, 0xfe, 0xfd], &payload).unwrap();
        check(&bad_utf8);

        // 各种 header 字段非法
        type HeaderMutation = (&'static str, Box<dyn Fn(&mut Value)>);
        let mutations: Vec<HeaderMutation> = vec![
            ("format=1", Box::new(|h| h["format"] = Value::from(1))),
            ("format=3", Box::new(|h| h["format"] = Value::from(3))),
            (
                "format string",
                Box::new(|h| h["format"] = Value::String("2".into())),
            ),
            (
                "vault_id short",
                Box::new(|h| h["vault_id"] = Value::String("abc".into())),
            ),
            (
                "vault_id nonhex",
                Box::new(|h| h["vault_id"] = Value::String("z".repeat(32))),
            ),
            (
                "generation 0",
                Box::new(|h| h["generation"] = Value::from(0)),
            ),
            (
                "generation negative",
                Box::new(|h| h["generation"] = Value::from(-1)),
            ),
            (
                "created_at bad",
                Box::new(|h| h["created_at"] = Value::String("yesterday".into())),
            ),
            (
                "updated_at bad",
                Box::new(|h| h["updated_at"] = Value::String("2026-12-28".into())),
            ),
            (
                "updated_at non-UTC",
                Box::new(|h| h["updated_at"] = Value::String("2026-12-28T00:00:00+08:00".into())),
            ),
            (
                "payload alg bad",
                Box::new(|h| h["payload"]["alg"] = Value::String("aes-gcm".into())),
            ),
            (
                "payload nonce short",
                Box::new(|h| h["payload"]["nonce"] = Value::String(B64.encode([0u8; 23]))),
            ),
            (
                "payload nonce bad b64",
                Box::new(|h| h["payload"]["nonce"] = Value::String("!!!".into())),
            ),
            (
                "payload extra field",
                Box::new(|h| h["payload"]["x"] = Value::from(1)),
            ),
            (
                "slots empty",
                Box::new(|h| h["key_slots"] = serde_json::json!([])),
            ),
            (
                "missing password slot",
                Box::new(|h| {
                    h["key_slots"].as_array_mut().unwrap().remove(0);
                }),
            ),
            (
                "duplicate password slot",
                Box::new(|h| {
                    let s = h["key_slots"][0].clone();
                    h["key_slots"].as_array_mut().unwrap().push(s);
                }),
            ),
            (
                "duplicate recovery slot",
                Box::new(|h| {
                    let s = h["key_slots"][1].clone();
                    h["key_slots"].as_array_mut().unwrap().push(s);
                }),
            ),
            (
                "unknown slot type",
                Box::new(|h| h["key_slots"][0]["type"] = Value::String("pin".into())),
            ),
            (
                "password slot kdf wrong",
                Box::new(|h| h["key_slots"][0]["kdf"] = Value::String("hkdf-sha256".into())),
            ),
            (
                "recovery slot kdf wrong",
                Box::new(|h| h["key_slots"][1]["kdf"] = Value::String("argon2id".into())),
            ),
            (
                "wrap alg wrong",
                Box::new(|h| h["key_slots"][0]["wrap"]["alg"] = Value::String("aes-gcm".into())),
            ),
            (
                "wrap ct 47",
                Box::new(|h| {
                    h["key_slots"][0]["wrap"]["ct"] = Value::String(B64.encode([0u8; 47]))
                }),
            ),
            (
                "wrap ct 49",
                Box::new(|h| {
                    h["key_slots"][0]["wrap"]["ct"] = Value::String(B64.encode([0u8; 49]))
                }),
            ),
            (
                "wrap nonce 23",
                Box::new(|h| {
                    h["key_slots"][0]["wrap"]["nonce"] = Value::String(B64.encode([0u8; 23]))
                }),
            ),
            (
                "wrap bad b64",
                Box::new(|h| h["key_slots"][0]["wrap"]["ct"] = Value::String("@@@".into())),
            ),
            (
                "password m_kib too small",
                Box::new(|h| h["key_slots"][0]["kdf_params"]["m_kib"] = Value::from(8191)),
            ),
            (
                "password m_kib too large",
                Box::new(|h| h["key_slots"][0]["kdf_params"]["m_kib"] = Value::from(1_048_577)),
            ),
            (
                "password m_kib float",
                Box::new(|h| h["key_slots"][0]["kdf_params"]["m_kib"] = serde_json::json!(8192.5)),
            ),
            (
                "password m_kib string",
                Box::new(|h| {
                    h["key_slots"][0]["kdf_params"]["m_kib"] = Value::String("8192".into())
                }),
            ),
            (
                "password t=0",
                Box::new(|h| h["key_slots"][0]["kdf_params"]["t"] = Value::from(0)),
            ),
            (
                "password t=11",
                Box::new(|h| h["key_slots"][0]["kdf_params"]["t"] = Value::from(11)),
            ),
            (
                "password p=0",
                Box::new(|h| h["key_slots"][0]["kdf_params"]["p"] = Value::from(0)),
            ),
            (
                "password p=5",
                Box::new(|h| h["key_slots"][0]["kdf_params"]["p"] = Value::from(5)),
            ),
            (
                "password salt 15",
                Box::new(|h| {
                    h["key_slots"][0]["kdf_params"]["salt"] = Value::String(B64.encode([0u8; 15]))
                }),
            ),
            (
                "password salt 65",
                Box::new(|h| {
                    h["key_slots"][0]["kdf_params"]["salt"] = Value::String(B64.encode([0u8; 65]))
                }),
            ),
            (
                "password params missing t",
                Box::new(|h| {
                    h["key_slots"][0]["kdf_params"]
                        .as_object_mut()
                        .unwrap()
                        .remove("t");
                }),
            ),
            (
                "password params missing salt",
                Box::new(|h| {
                    h["key_slots"][0]["kdf_params"]
                        .as_object_mut()
                        .unwrap()
                        .remove("salt");
                }),
            ),
            (
                "password params extra",
                Box::new(|h| h["key_slots"][0]["kdf_params"]["extra"] = Value::from(1)),
            ),
            (
                "password params not object",
                Box::new(|h| h["key_slots"][0]["kdf_params"] = Value::from(1)),
            ),
            (
                "recovery params extra",
                Box::new(|h| h["key_slots"][1]["kdf_params"]["m_kib"] = Value::from(65536)),
            ),
            (
                "recovery params missing salt",
                Box::new(|h| h["key_slots"][1]["kdf_params"] = serde_json::json!({})),
            ),
            (
                "recovery salt 15",
                Box::new(|h| {
                    h["key_slots"][1]["kdf_params"]["salt"] = Value::String(B64.encode([0u8; 15]))
                }),
            ),
            (
                "recovery salt 65",
                Box::new(|h| {
                    h["key_slots"][1]["kdf_params"]["salt"] = Value::String(B64.encode([0u8; 65]))
                }),
            ),
            (
                "top-level unknown field",
                Box::new(|h| h["extra"] = Value::from(1)),
            ),
            (
                "slot unknown field",
                Box::new(|h| h["key_slots"][0]["extra"] = Value::from(1)),
            ),
            (
                "wrap unknown field",
                Box::new(|h| h["key_slots"][0]["wrap"]["extra"] = Value::from(1)),
            ),
        ];
        for (name, mutate) in mutations {
            let mut h = header.clone();
            mutate(&mut h);
            let bytes = join_header(&h, &payload);
            let err = parse_container(&bytes).expect_err(name);
            assert_eq!(err, AppError::CorruptFile, "mutation: {name}");
        }
        // 顺手确认原始 vault 仍能解锁
        let parsed = parse_container(&built.bytes).unwrap();
        assert!(parsed.unlock_password(b"pw").is_ok());
        assert!(parsed.unlock_recovery(&rec).is_ok());
    }

    #[test]
    fn doc_roundtrip_empty_large_and_default_fields() {
        // 空文档
        let empty = VaultDoc::empty(NOW);
        let built = make_vault("pw", false, empty.clone());
        let parsed = parse_container(&built.bytes).unwrap();
        assert_eq!(parsed.unlock_password(b"pw").unwrap().doc, empty);

        // 2000 行大文档
        let mut lines = Vec::with_capacity(2000);
        for i in 0..2000 {
            lines.push(Line {
                id: format!("l{i}"),
                kind: if i % 50 == 49 {
                    "divider".into()
                } else {
                    "text".into()
                },
                text: if i % 50 == 49 {
                    None
                } else {
                    Some(format!("账号：user{i} 密码：pass{i}-{}", i * 7))
                },
                old: i % 3 == 0,
                created_at: Some("2026-12-28T00:00:00Z".into()),
                ..Default::default()
            });
        }
        let big = VaultDoc {
            schema: 1,
            tabs: vec![Tab {
                id: "big".into(),
                name: "大账本".into(),
                order: 0,
                lines,
                ..Default::default()
            }],
            active_tab_id: Some("big".into()),
            updated_at: NOW.into(),
            custom_quick: Some(
                serde_json::json!({"shape": "unknown-to-backend", "items": [1, 2, 3], "nested": {"a": true}}),
            ),
            extra: serde_json::Map::new(),
        };
        let built = make_vault("pw", true, big.clone());
        let parsed = parse_container(&built.bytes).unwrap();
        assert_eq!(parsed.unlock_password(b"pw").unwrap().doc, big);
        assert_eq!(
            parsed
                .unlock_recovery(&built.recovery_key.clone().unwrap())
                .unwrap()
                .doc,
            big
        );

        // 宽松解析：缺省字段（Line 缺 kind/old/createdAt、Tab 缺 order、文档缺 customQuick）
        let loose: VaultDoc = serde_json::from_str(
            r#"{"tabs":[{"id":"t","name":"n","lines":[{"id":"l","text":"x"},{"id":"d","kind":"divider"}]}],"activeTabId":"t","updatedAt":"2026-12-28T00:00:00Z","futureField":123}"#,
        )
        .unwrap();
        assert_eq!(loose.schema, 1);
        assert_eq!(loose.tabs[0].order, 0);
        assert_eq!(loose.tabs[0].lines[0].kind, "text");
        assert!(!loose.tabs[0].lines[0].old);
        assert!(loose.tabs[0].lines[0].created_at.is_none());
        assert_eq!(loose.tabs[0].lines[1].kind, "divider");
        assert!(loose.custom_quick.is_none());
        assert!(loose.tabs[0].lines[0].styles.is_empty());
        // 兼容后未知字段不再丢弃：futureField 进入 extra
        assert_eq!(loose.extra["futureField"], 123);
    }

    #[test]
    fn line_styles_and_frontend_shape_roundtrip() {
        // 前端产出的 Line 形状（无 id / 无 old / 带 styles；k 取值后端不限制）
        let doc: VaultDoc = serde_json::from_value(serde_json::json!({
            "schema": 1,
            "tabs": [{
                "id": "t1", "name": "主账本", "order": 0,
                "lines": [
                    {
                        "kind": "text", "text": "hello world",
                        "styles": [
                            {"s": 0, "e": 2, "k": "b"},
                            {"s": 5, "e": 8, "k": "s"},
                            {"s": 2, "e": 4, "k": "x-custom"}
                        ]
                    },
                    {"kind": "divider", "old": true}
                ]
            }],
            "activeTabId": "t1",
            "updatedAt": "2026-12-28T00:00:00Z"
        }))
        .unwrap();
        assert!(doc.tabs[0].lines[0].id.is_empty());
        assert!(!doc.tabs[0].lines[0].old);
        let mut expected = doc.clone();
        expected.updated_at = NOW.into(); // build_vault 盖章 updatedAt

        let built = make_vault("pw", true, doc.clone());
        let parsed = parse_container(&built.bytes).unwrap();
        let unlocked = parsed.unlock_password(b"pw").unwrap();
        assert_eq!(unlocked.doc, expected);
        let unlocked_rec = parsed
            .unlock_recovery(&built.recovery_key.clone().unwrap())
            .unwrap();
        assert_eq!(unlocked_rec.doc, expected);

        let line = &unlocked.doc.tabs[0].lines[0];
        let styles: Vec<(u32, u32, &str)> = line
            .styles
            .iter()
            .map(|s| (s.s, s.e, s.k.as_str()))
            .collect();
        assert_eq!(styles, vec![(0, 2, "b"), (5, 8, "s"), (2, 4, "x-custom")]);
        assert!(line.styles.iter().all(|s| s.extra.is_empty()));

        // 写回形状：styles 为 [{s,e,k}]；空 styles / 空 id / old=false / createdAt 缺省均不输出。
        let v = serde_json::to_value(&unlocked.doc).unwrap();
        assert_eq!(
            v["tabs"][0]["lines"][0]["styles"],
            serde_json::json!([
                {"s": 0, "e": 2, "k": "b"},
                {"s": 5, "e": 8, "k": "s"},
                {"s": 2, "e": 4, "k": "x-custom"}
            ])
        );
        let l0 = v["tabs"][0]["lines"][0].as_object().unwrap();
        assert!(!l0.contains_key("id"));
        assert!(!l0.contains_key("old"));
        assert!(!l0.contains_key("createdAt"));
        assert_eq!(l0["kind"], "text");
        let keys: Vec<&str> = l0.keys().map(|k| k.as_str()).collect();
        assert_eq!(keys, vec!["kind", "text", "styles"]);
        let l1 = v["tabs"][0]["lines"][1].as_object().unwrap();
        assert!(!l1.contains_key("styles"));
        assert_eq!(l1["kind"], "divider");
        assert_eq!(l1["old"], true);
        assert_eq!(v["schema"], 1);

        // 全默认字段的最小序列化形状
        let plain = Line {
            kind: "text".into(),
            text: Some("hi".into()),
            ..Default::default()
        };
        assert_eq!(
            serde_json::to_value(&plain).unwrap(),
            serde_json::json!({"kind": "text", "text": "hi"})
        );
        let divider = Line {
            kind: "divider".into(),
            ..Default::default()
        };
        assert_eq!(
            serde_json::to_value(&divider).unwrap(),
            serde_json::json!({"kind": "divider"})
        );
        let with_old = Line {
            kind: "text".into(),
            old: true,
            ..Default::default()
        };
        assert_eq!(
            serde_json::to_value(&with_old).unwrap(),
            serde_json::json!({"kind": "text", "old": true})
        );
        let empty_doc = VaultDoc::empty(NOW);
        assert_eq!(
            serde_json::to_value(&empty_doc).unwrap(),
            serde_json::json!({
                "schema": 1,
                "tabs": [],
                "activeTabId": null,
                "updatedAt": NOW
            })
        );
    }

    #[test]
    fn unknown_fields_are_preserved_in_roundtrip() {
        let raw = r#"{
            "tabs": [{
                "id": "t1", "name": "n", "order": 0, "futureTabKey": {"keep": [1, 2, 3]},
                "lines": [
                    {
                        "kind": "text", "text": "hello",
                        "styles": [{"s": 0, "e": 5, "k": "b", "futureStyleKey": "keep-style"}],
                        "futureLineKey": [true, null, "x"],
                        "old": true, "createdAt": "2026-12-28T00:00:00Z"
                    },
                    {"kind": "divider", "futureLineKey": false}
                ]
            }],
            "activeTabId": "t1",
            "updatedAt": "2026-12-28T00:00:00Z",
            "futureDocKey": {"nested": {"n": 1.5, "arr": [1, "二", false]}},
            "futureDocKey2": null
        }"#;
        let doc: VaultDoc = serde_json::from_str(raw).unwrap();
        let doc_extra_keys: Vec<&str> = doc.extra.keys().map(|k| k.as_str()).collect();
        assert_eq!(doc_extra_keys, vec!["futureDocKey", "futureDocKey2"]);
        assert_eq!(doc.extra["futureDocKey"]["nested"]["n"], 1.5);
        assert_eq!(doc.extra["futureDocKey2"], Value::Null);
        let tab = &doc.tabs[0];
        assert_eq!(
            tab.extra["futureTabKey"],
            serde_json::json!({"keep": [1, 2, 3]})
        );
        assert_eq!(
            tab.lines[0].extra["futureLineKey"],
            serde_json::json!([true, null, "x"])
        );
        assert_eq!(
            tab.lines[0].styles[0].extra["futureStyleKey"],
            serde_json::json!("keep-style")
        );
        assert_eq!(
            tab.lines[1].extra["futureLineKey"],
            serde_json::json!(false)
        );

        let mut expected = doc.clone();
        expected.updated_at = NOW.into(); // build_vault 盖章 updatedAt

        // unlock → 再保存（unlock 后原样 build/seal）→ 再 unlock，未知字段仍逐值保留
        let built = make_vault("pw", true, doc);
        let parsed = parse_container(&built.bytes).unwrap();
        let unlocked = parsed.unlock_password(b"pw").unwrap();
        assert_eq!(unlocked.doc, expected);

        let v = serde_json::to_value(&unlocked.doc).unwrap();
        let keys: Vec<&str> = v.as_object().unwrap().keys().map(|k| k.as_str()).collect();
        assert_eq!(
            keys,
            vec![
                "schema",
                "tabs",
                "activeTabId",
                "updatedAt",
                "futureDocKey",
                "futureDocKey2"
            ]
        );
        assert_eq!(
            v["futureDocKey"],
            serde_json::json!({"nested": {"n": 1.5, "arr": [1, "二", false]}})
        );
        assert!(v.get("futureDocKey2").is_some());
        assert_eq!(
            v["tabs"][0]["futureTabKey"],
            serde_json::json!({"keep": [1, 2, 3]})
        );
        assert_eq!(
            v["tabs"][0]["lines"][0]["futureLineKey"],
            serde_json::json!([true, null, "x"])
        );
        assert_eq!(
            v["tabs"][0]["lines"][0]["styles"][0]["futureStyleKey"],
            serde_json::json!("keep-style")
        );
        assert_eq!(
            v["tabs"][0]["lines"][1]["futureLineKey"],
            serde_json::json!(false)
        );

        // 第二轮往返：再 build → unlock 仍一致
        let built2 = make_vault("pw", false, unlocked.doc.clone());
        let parsed2 = parse_container(&built2.bytes).unwrap();
        assert_eq!(parsed2.unlock_password(b"pw").unwrap().doc, expected);
    }

    #[test]
    fn custom_quick_arbitrary_shapes_roundtrip() {
        let shapes = vec![
            serde_json::json!({
                "apps": [{"id": "q1", "label": "邮箱", "payload": {"user": "a@b.c", "flags": [1, 2]}}],
                "version": 2
            }),
            serde_json::json!([1, "two", true, null, {"nested": {"deep": [{"k": "v"}]}}]),
            serde_json::json!("plain string"),
            serde_json::json!([]),
        ];
        for shape in shapes {
            let mut doc = VaultDoc::empty(NOW);
            doc.custom_quick = Some(shape.clone());
            let built = make_vault("pw", true, doc);
            let parsed = parse_container(&built.bytes).unwrap();
            let unlocked = parsed.unlock_password(b"pw").unwrap();
            assert_eq!(unlocked.doc.custom_quick, Some(shape.clone()));
            let v = serde_json::to_value(&unlocked.doc).unwrap();
            assert_eq!(v["customQuick"], shape);
        }

        // 对象键顺序保留（preserve_order）
        let ordered: Value = serde_json::from_str(r#"{"z":1,"a":2,"m":3}"#).unwrap();
        let mut doc = VaultDoc::empty(NOW);
        doc.custom_quick = Some(ordered);
        let built = make_vault("pw", false, doc);
        let parsed = parse_container(&built.bytes).unwrap();
        let unlocked = parsed.unlock_password(b"pw").unwrap();
        let s = serde_json::to_string(unlocked.doc.custom_quick.as_ref().unwrap()).unwrap();
        assert_eq!(s, r#"{"z":1,"a":2,"m":3}"#);
    }

    #[test]
    fn legacy_payload_without_styles_or_extra_still_loads() {
        let legacy = r#"{"schema":1,"tabs":[{"id":"t","name":"旧账本","order":0,"lines":[{"id":"l1","kind":"text","text":"旧数据","old":false,"createdAt":"2026-12-28T00:00:00Z"}]}],"activeTabId":"t","updatedAt":"2026-12-28T00:00:00Z"}"#;
        let doc: VaultDoc = serde_json::from_str(legacy).unwrap();
        assert!(doc.extra.is_empty());
        assert!(doc.tabs[0].extra.is_empty());
        assert!(doc.tabs[0].lines[0].styles.is_empty());
        assert!(doc.tabs[0].lines[0].extra.is_empty());
        let mut expected = doc.clone();
        expected.updated_at = NOW.into();
        let built = make_vault("pw", false, doc);
        let parsed = parse_container(&built.bytes).unwrap();
        let unlocked = parsed.unlock_password(b"pw").unwrap();
        assert_eq!(unlocked.doc, expected);
        let s = serde_json::to_string(&unlocked.doc).unwrap();
        assert!(!s.contains("styles"));
        let line_json = serde_json::to_value(&unlocked.doc.tabs[0].lines[0]).unwrap();
        assert_eq!(
            line_json,
            serde_json::json!({
                "id": "l1",
                "kind": "text",
                "text": "旧数据",
                "createdAt": "2026-12-28T00:00:00Z"
            })
        );
    }

    #[test]
    fn reseal_keeps_slots_and_generation_but_changes_nonce() {
        let mut doc = make_doc();
        let built = make_vault("pw", true, doc.clone());
        let parsed = parse_container(&built.bytes).unwrap();
        let unlocked = parsed.unlock_password(b"pw").unwrap();

        let now2 = "2026-12-28T02:00:00Z";
        let bytes2 = reseal_payload(&unlocked.header, &unlocked.dek, &mut doc, now2).unwrap();
        let parsed2 = parse_container(&bytes2).unwrap();
        assert_eq!(parsed2.header.vault_id, parsed.header.vault_id);
        assert_eq!(parsed2.header.generation, 1);
        assert_eq!(parsed2.header.created_at, parsed.header.created_at);
        assert_eq!(parsed2.header.updated_at, now2);
        assert_eq!(parsed2.header.password, parsed.header.password);
        assert_eq!(parsed2.header.recovery, parsed.header.recovery);
        assert_ne!(parsed2.header.payload_nonce, parsed.header.payload_nonce);
        assert_ne!(parsed2.payload_ct(), parsed.payload_ct());
        let unlocked2 = parsed2.unlock_password(b"pw").unwrap();
        assert_eq!(unlocked2.doc, doc);
        assert_eq!(unlocked2.doc.updated_at, now2);
        assert!(parsed2
            .unlock_recovery(&built.recovery_key.clone().unwrap())
            .is_ok());
    }

    // ---- 明文 VaultDoc 清零 ----

    fn secret_map(entries: &[(&str, Value)]) -> serde_json::Map<String, Value> {
        let mut m = serde_json::Map::new();
        for (k, v) in entries {
            m.insert((*k).to_string(), v.clone());
        }
        m
    }

    #[test]
    fn vault_doc_zeroize_clears_all_fields_rv8() {
        let mut doc = VaultDoc {
            schema: 1,
            tabs: vec![Tab {
                id: "tab-id-secret".into(),
                name: "主账本-secret".into(),
                order: 3,
                lines: vec![
                    Line {
                        id: "line-id-secret".into(),
                        kind: "text".into(),
                        text: Some("账号：alice 密码：s3cret".into()),
                        styles: vec![StyleSpan {
                            s: 0,
                            e: 2,
                            k: "secret-style".into(),
                            extra: secret_map(&[("note", Value::String("style-extra".into()))]),
                        }],
                        old: true,
                        created_at: Some("2026-12-28T00:00:00Z".into()),
                        extra: secret_map(&[("hint", Value::String("line-extra".into()))]),
                    },
                    Line::default(),
                ],
                extra: secret_map(&[("vendor", Value::String("tab-extra".into()))]),
            }],
            active_tab_id: Some("tab-id-secret".into()),
            updated_at: "2026-12-28T01:00:00Z".into(),
            custom_quick: Some(serde_json::json!({
                "name": "快捷-secret",
                "items": ["s1", "s2"],
                "nested": {"deep": "deep-secret"}
            })),
            extra: secret_map(&[
                ("vendor", Value::String("vendor-secret".into())),
                ("nested", serde_json::json!({"deep": "deep-secret"})),
            ]),
        };
        doc.zeroize();
        assert_eq!(doc.schema, 0);
        assert!(doc.tabs.is_empty());
        assert!(doc.active_tab_id.is_none());
        assert!(doc.updated_at.is_empty());
        assert!(doc.custom_quick.is_none());
        assert!(doc.extra.is_empty());

        // 嵌套类型单独清零（Tab / Line / StyleSpan）
        let mut span = StyleSpan {
            s: 1,
            e: 2,
            k: "b".into(),
            extra: secret_map(&[("x", Value::String("s".into()))]),
        };
        span.zeroize();
        assert_eq!((span.s, span.e), (0, 0));
        assert!(span.k.is_empty() && span.extra.is_empty());
        let mut line = Line {
            id: "l".into(),
            kind: "text".into(),
            text: Some("t".into()),
            styles: vec![span],
            old: true,
            created_at: Some("c".into()),
            extra: secret_map(&[("x", Value::Number(serde_json::Number::from(7i64)))]),
        };
        line.zeroize();
        assert!(line.id.is_empty() && line.kind.is_empty());
        assert!(line.text.is_none() && line.created_at.is_none());
        assert!(!line.old && line.styles.is_empty() && line.extra.is_empty());
        let mut tab = Tab {
            id: "tab".into(),
            name: "名".into(),
            order: 5,
            lines: vec![line],
            extra: secret_map(&[("arr", serde_json::json!(["a", 1, true]))]),
        };
        tab.zeroize();
        assert!(tab.id.is_empty() && tab.name.is_empty());
        assert_eq!(tab.order, 0);
        assert!(tab.lines.is_empty() && tab.extra.is_empty());
    }
}
