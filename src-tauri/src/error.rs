//! 统一错误类型与错误码映射。
//!
//! 序列化给前端的形状固定为 `{ "code": "...", "message": "..." }`，
//! 绝不包含主密码、恢复密钥、DEK 或明文内容。

use serde::ser::{Serialize, SerializeStruct, Serializer};

/// 后端统一错误。文案为中文默认值（前端可按 `code` 做 i18n）。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AppError {
    /// 主密码 slot 解封失败（密码错或文件头被改）。
    #[error("主密码不正确，请重试")]
    WrongPassword,

    /// 连续错误达到上限且账册已设恢复密钥 → 主密码解锁已停用（只能恢复密钥重置）。
    #[error("已连续输错 10 次，主密码解锁已停用。请用恢复密钥重置主密码。")]
    PasswordLocked,

    /// 第 5–9 次错误后处于冷却（或未设恢复密钥的 300 秒封顶冷却），不跑 KDF。
    #[error("主密码不正确，请 {retry_after_sec} 秒后重试")]
    TooManyAttempts { retry_after_sec: u64 },

    /// 恢复密钥输入为空（归一化后为空串）。
    #[error("请输入恢复密钥")]
    RecoveryKeyEmpty,

    /// 恢复密钥格式 / 长度 / 字符 / CRC 校验失败。
    #[error("恢复密钥无效，请检查抄写")]
    RecoveryKeyInvalid,

    /// 恢复密钥格式合法（CRC 通过）但 recovery slot 解封失败。
    #[error("恢复密钥不正确")]
    RecoveryKeyIncorrect,

    /// 当前账册未设置恢复密钥（无 recovery slot）。
    #[error("未设置恢复密钥")]
    RecoveryKeyMissing,

    /// slot 解封成功，但 payload AEAD 验签 / 解析失败（损坏或被篡改）。
    #[error("账册数据已损坏或被篡改，请从备份恢复")]
    CorruptPayload,

    /// 容器 / header 层任何非法（magic、长度、JSON、format、字段、上下界、slot 结构等）。
    #[error("账册文件已损坏或格式不受支持")]
    CorruptFile,

    /// config.json 损坏（读取 API 通常以 `ConfigLoadResult{recovered:true}` 回退）。
    #[error("配置文件已损坏，已恢复默认设置")]
    CorruptConfig,

    /// 文件不存在。
    #[error("未找到文件")]
    NotFound,

    /// 尚未解锁却调用了需要会话的操作（如保存）。
    #[error("账册尚未解锁")]
    Locked,

    /// 单实例 / 数据目录文件锁已被占用。
    #[error("已有实例正在使用该数据目录")]
    AlreadyLocked,

    /// 创建账册时目标文件已存在（避免覆盖既有数据）。
    #[error("账册已存在，不能重复创建")]
    VaultExists,

    /// 恢复密钥轮换待确认状态不存在（未 prepare / 已取消 / 已提交 / 被锁定或其他操作清除 / rotationId 不匹配）。
    #[error("恢复密钥轮换已失效，请重试")]
    RotationNotFound,

    /// 恢复密钥轮换待确认状态已过期，或 prepare 后主文件 / 会话文档已变化。
    #[error("恢复密钥轮换已过期或账册已变化，请重试")]
    RotationInvalid,

    /// 参数无效（如空主密码）。
    #[error("参数无效：{0}")]
    InvalidInput(String),

    /// 文件系统 / 序列化等 I/O 错误。
    #[error("文件读写失败：{0}")]
    Io(String),

    /// 窗口操作失败（最小化 / 最大化 / 拖拽 / 关闭等系统窗口 API 返回错误）。
    #[error("窗口操作失败：{0}")]
    WindowError(String),
}

impl AppError {
    /// 稳定错误码（给前端按码映射文案 / 状态机；契约见 bridge 模块）。
    pub fn code(&self) -> &'static str {
        match self {
            AppError::WrongPassword => "WRONG_PASSWORD",
            AppError::PasswordLocked => "PASSWORD_LOCKED",
            AppError::TooManyAttempts { .. } => "TOO_MANY_ATTEMPTS",
            AppError::RecoveryKeyEmpty => "RECOVERY_KEY_EMPTY",
            AppError::RecoveryKeyInvalid => "RECOVERY_KEY_INVALID",
            AppError::RecoveryKeyIncorrect => "RECOVERY_KEY_INCORRECT",
            AppError::RecoveryKeyMissing => "RECOVERY_KEY_MISSING",
            AppError::CorruptPayload => "CORRUPT_PAYLOAD",
            AppError::CorruptFile => "CORRUPT_FILE",
            AppError::CorruptConfig => "CORRUPT_CONFIG",
            AppError::NotFound => "NOT_FOUND",
            AppError::Locked => "LOCKED",
            AppError::AlreadyLocked => "ALREADY_LOCKED",
            AppError::VaultExists => "VAULT_EXISTS",
            AppError::RotationNotFound => "ROTATION_NOT_FOUND",
            AppError::RotationInvalid => "ROTATION_INVALID",
            AppError::InvalidInput(_) => "INVALID_INPUT",
            AppError::Io(_) => "IO",
            AppError::WindowError(_) => "WINDOW_ERROR",
        }
    }

    pub fn message(&self) -> String {
        self.to_string()
    }
}

impl Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            AppError::TooManyAttempts { retry_after_sec } => {
                // 冷却错误额外带 retryAfterSec（其余错误仍为 2 字段 {code,message}）。
                let mut st = serializer.serialize_struct("AppError", 3)?;
                st.serialize_field("code", self.code())?;
                st.serialize_field("message", &self.message())?;
                st.serialize_field("retryAfterSec", retry_after_sec)?;
                st.end()
            }
            _ => {
                let mut st = serializer.serialize_struct("AppError", 2)?;
                st.serialize_field("code", self.code())?;
                st.serialize_field("message", &self.message())?;
                st.end()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_codes_and_shape_are_stable() {
        let cases: &[(AppError, &str)] = &[
            (AppError::WrongPassword, "WRONG_PASSWORD"),
            (AppError::PasswordLocked, "PASSWORD_LOCKED"),
            (AppError::RecoveryKeyEmpty, "RECOVERY_KEY_EMPTY"),
            (AppError::RecoveryKeyInvalid, "RECOVERY_KEY_INVALID"),
            (AppError::RecoveryKeyIncorrect, "RECOVERY_KEY_INCORRECT"),
            (AppError::RecoveryKeyMissing, "RECOVERY_KEY_MISSING"),
            (AppError::CorruptPayload, "CORRUPT_PAYLOAD"),
            (AppError::CorruptFile, "CORRUPT_FILE"),
            (AppError::CorruptConfig, "CORRUPT_CONFIG"),
            (AppError::NotFound, "NOT_FOUND"),
            (AppError::Locked, "LOCKED"),
            (AppError::AlreadyLocked, "ALREADY_LOCKED"),
            (AppError::VaultExists, "VAULT_EXISTS"),
            (AppError::RotationNotFound, "ROTATION_NOT_FOUND"),
            (AppError::RotationInvalid, "ROTATION_INVALID"),
            (AppError::WindowError("测试".into()), "WINDOW_ERROR"),
        ];
        for (err, code) in cases {
            let v = serde_json::to_value(err).unwrap();
            assert_eq!(v["code"], *code);
            assert!(v["message"].as_str().is_some_and(|m| !m.is_empty()));
            assert_eq!(
                v.as_object().unwrap().len(),
                2,
                "只允许 code/message 两个键"
            );
        }
    }

    #[test]
    fn too_many_attempts_carries_retry_after_sec() {
        let err = AppError::TooManyAttempts {
            retry_after_sec: 15,
        };
        let v = serde_json::to_value(&err).unwrap();
        assert_eq!(v["code"], "TOO_MANY_ATTEMPTS");
        assert_eq!(v["retryAfterSec"], 15);
        assert_eq!(v["message"], "主密码不正确，请 15 秒后重试");
        assert_eq!(v.as_object().unwrap().len(), 3, "only +retryAfterSec");
        let locked = serde_json::to_value(AppError::PasswordLocked).unwrap();
        assert_eq!(locked["code"], "PASSWORD_LOCKED");
        assert_eq!(
            locked["message"],
            "已连续输错 10 次，主密码解锁已停用。请用恢复密钥重置主密码。"
        );
        assert_eq!(locked.as_object().unwrap().len(), 2);
    }

    #[test]
    fn error_messages_do_not_leak_secrets() {
        let secrets = ["hunter2-password", "ABCD-EFGH", "dek-material"];
        let err = AppError::Io("磁盘已满".into());
        let s = serde_json::to_string(&err).unwrap();
        for secret in secrets {
            assert!(!s.contains(secret));
        }
        let inv = AppError::InvalidInput("主密码不能为空".into());
        let v = serde_json::to_value(&inv).unwrap();
        assert_eq!(v["code"], "INVALID_INPUT");
        assert_eq!(v["message"], "参数无效：主密码不能为空");
    }
}
