//! 内存会话：DEK（`Zeroizing`，drop / 锁定即清零）、vault_id、generation、has_recovery、最近文档。

use crate::vault::VaultDoc;
use std::fmt;
use zeroize::Zeroizing;

pub struct Session {
    dek: Zeroizing<[u8; 32]>,
    pub vault_id: String,
    pub generation: u64,
    pub has_recovery: bool,
    /// 最近一次创建 / 解锁 / 保存 / 轮换后的文档副本（便于状态查询；保存仍以调用方传入的 doc 为准）。
    pub doc: VaultDoc,
}

impl Session {
    pub fn new(
        dek: Zeroizing<[u8; 32]>,
        vault_id: String,
        generation: u64,
        has_recovery: bool,
        doc: VaultDoc,
    ) -> Self {
        Self {
            dek,
            vault_id,
            generation,
            has_recovery,
            doc,
        }
    }

    /// 只读访问 DEK（不复制）。锁定时整个 `Session` 被 drop，`Zeroizing` 自动清零。
    pub fn dek(&self) -> &[u8; 32] {
        &self.dek
    }

    pub fn set_doc(&mut self, doc: VaultDoc) {
        self.doc = doc;
    }
}

impl fmt::Debug for Session {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Session")
            .field("vault_id", &self.vault_id)
            .field("generation", &self.generation)
            .field("has_recovery", &self.has_recovery)
            .field("dek", &"<redacted>")
            .finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_redacts_dek() {
        let s = Session::new(
            Zeroizing::new([0xABu8; 32]),
            "v".into(),
            1,
            true,
            VaultDoc::default(),
        );
        let dbg = format!("{s:?}");
        assert!(dbg.contains("redacted"));
        assert!(!dbg.contains("171"));
    }
}
