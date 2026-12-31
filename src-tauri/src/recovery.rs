//! 恢复密钥：Crockford Base32（24 字符 × 6 组）、CRC-10/ATM、归一化、校验、解码。
//!
//! 恢复密钥：Crockford Base32 与 CRC 校验。
//! - 字母表 `0123456789ABCDEFGHJKMNPQRSTVWXYZ`（不含 I / L / O / U）
//! - 22 个随机字符（110 bit 熵）+ 2 个 CRC-10 校验字符 = 24 字符
//! - 显示为 6 组 × 4 位 `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`
//! - 输入归一化：全角→半角、去空白/分隔符、大写、O→0、I/L→1

use crate::crypto::derive_recovery_kek;
use crate::error::AppError;
use rand::rngs::OsRng;
use rand::RngCore;
use zeroize::Zeroizing;

/// Crockford Base32 字母表（32 字符）。
pub const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
pub const DATA_CHARS: usize = 22;
pub const CHECK_CHARS: usize = 2;
pub const TOTAL_CHARS: usize = DATA_CHARS + CHECK_CHARS; // 24
pub const ENTROPY_BITS: usize = 110;
/// 110 bit 存成 14 字节（末 2 bit 补 0）。
pub const ENTROPY_BYTES: usize = 14;

/// CRC-10/ATM 参数。
pub const CRC10_POLY: u16 = 0x233;
pub const CRC10_WIDTH: u16 = 10;
pub const CRC10_TOP: u16 = 0x200;
pub const CRC10_MASK: u16 = 0x3FF;

/// 输入校验失败的两类（空串单独区分，方便前端提示「请输入恢复密钥」）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecoveryKeyError {
    Empty,
    Invalid,
}

impl RecoveryKeyError {
    pub fn into_app_error(self) -> AppError {
        match self {
            RecoveryKeyError::Empty => AppError::RecoveryKeyEmpty,
            RecoveryKeyError::Invalid => AppError::RecoveryKeyInvalid,
        }
    }
}

fn alphabet_index(c: char) -> Option<u8> {
    // 非 ASCII 字符不得按 `as u8` 截断后误匹配（如 U+0141 'Ł' 截断成 'A'）。
    if !c.is_ascii() {
        return None;
    }
    ALPHABET.iter().position(|b| *b == c as u8).map(|i| i as u8)
}

fn symbol_char(symbol: u8) -> char {
    debug_assert!(symbol < 32);
    ALPHABET[symbol as usize] as char
}

fn crc10_step(mut crc: u16, bit: u8) -> u16 {
    crc ^= ((bit & 1) as u16) << 9;
    if crc & CRC10_TOP != 0 {
        ((crc << 1) ^ CRC10_POLY) & CRC10_MASK
    } else {
        (crc << 1) & CRC10_MASK
    }
}

/// CRC-10/ATM（width 10, poly 0x233, init 0, refin/refout=false, xorout 0）按字节 MSB-first 计算。
/// 标准校验值：ASCII `"123456789"` → `0x199`。
pub fn crc10_bytes(data: &[u8]) -> u16 {
    let mut crc = 0u16;
    for byte in data {
        for shift in (0..8).rev() {
            crc = crc10_step(crc, (byte >> shift) & 1);
        }
    }
    crc
}

/// 按 5 bit 符号（MSB-first）计算 CRC-10。
pub fn crc10_symbols(symbols: &[u8]) -> u16 {
    let mut crc = 0u16;
    for &sym in symbols {
        for shift in (0..5).rev() {
            crc = crc10_step(crc, (sym >> shift) & 1);
        }
    }
    crc
}

/// 22 个数据符号 → CRC-10 的 2 个校验符号（高 5 bit → 第 23 字符，低 5 bit → 第 24 字符）。
pub fn checksum_symbols(data_symbols: &[u8; DATA_CHARS]) -> (u8, u8) {
    let crc = crc10_symbols(data_symbols);
    (((crc >> 5) & 0x1F) as u8, (crc & 0x1F) as u8)
}

/// 22 个数据符号 → 带校验的 24 字符（无连字符）。
pub fn encode_symbols_24(data_symbols: &[u8; DATA_CHARS]) -> [char; TOTAL_CHARS] {
    let (hi, lo) = checksum_symbols(data_symbols);
    let mut out = ['0'; TOTAL_CHARS];
    for (i, &sym) in data_symbols.iter().enumerate() {
        out[i] = symbol_char(sym);
    }
    out[DATA_CHARS] = symbol_char(hi);
    out[DATA_CHARS + 1] = symbol_char(lo);
    out
}

/// 把 24 字符（无分隔）格式化为 `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`。
pub fn format_key_compact(compact: &str) -> String {
    let chars: Vec<char> = compact.chars().collect();
    let mut groups = Vec::new();
    for chunk in chars.chunks(4) {
        groups.push(chunk.iter().collect::<String>());
    }
    groups.join("-")
}

/// 把 14 字节熵（末 2 bit 补 0）按 110 bit MSB-first 拆成 22 个 5-bit 符号。
pub fn entropy_to_symbols(entropy: &[u8; ENTROPY_BYTES]) -> [u8; DATA_CHARS] {
    let mut symbols = [0u8; DATA_CHARS];
    let mut bit_index = 0usize;
    for symbol in symbols.iter_mut() {
        let mut value = 0u8;
        for _ in 0..5 {
            let bit = (entropy[bit_index / 8] >> (7 - (bit_index % 8))) & 1;
            value = (value << 1) | bit;
            bit_index += 1;
        }
        *symbol = value;
    }
    debug_assert_eq!(bit_index, ENTROPY_BITS);
    symbols
}

/// 22 个数据符号（已校验）→ 14 字节熵，末 2 bit 固定为 0。
pub fn symbols_to_entropy(data_symbols: &[u8; DATA_CHARS]) -> Zeroizing<[u8; ENTROPY_BYTES]> {
    let mut entropy = Zeroizing::new([0u8; ENTROPY_BYTES]);
    let mut bit_index = 0usize;
    for &sym in data_symbols.iter() {
        for shift in (0..5).rev() {
            let bit = (sym >> shift) & 1;
            if bit != 0 {
                entropy[bit_index / 8] |= 1 << (7 - (bit_index % 8));
            }
            bit_index += 1;
        }
    }
    debug_assert_eq!(bit_index, ENTROPY_BITS);
    // 剩余 2 bit 已在初始化时为 0（末 2 bit 补 0）
    entropy
}

/// 由 14 字节熵（末 2 bit 会被清零）生成格式化恢复密钥字符串 + 熵。
pub fn encode_entropy(entropy: &[u8; ENTROPY_BYTES]) -> (String, Zeroizing<[u8; ENTROPY_BYTES]>) {
    let mut masked = Zeroizing::new(*entropy);
    masked[ENTROPY_BYTES - 1] &= 0xFC; // 末 2 bit 补 0
    let symbols = entropy_to_symbols(&masked);
    let chars24 = encode_symbols_24(&symbols);
    let compact: String = chars24.iter().collect();
    (format_key_compact(&compact), masked)
}

/// 生成新的随机恢复密钥：110 bit 熵（OS CSPRNG），返回格式化字符串 + 熵。
pub fn generate_recovery_key() -> (String, Zeroizing<[u8; ENTROPY_BYTES]>) {
    let mut entropy = Zeroizing::new([0u8; ENTROPY_BYTES]);
    OsRng.fill_bytes(entropy.as_mut());
    encode_entropy(&entropy)
}

/// 归一化恢复密钥输入：
/// 1. 全角 U+FF01..U+FF5E → 半角（减 0xFEE0）
/// 2. 去空白、`_`、`-` 及各种 dash（U+2010–U+2014、U+2212、U+FE63、U+FF0D、U+3000…）
/// 3. 转大写
/// 4. 易混字符：`O → 0`，`I / L → 1`
///
/// 返回值用 `Zeroizing<String>` 包裹，离开作用域自动清零。
pub fn normalize_recovery_key(input: &str) -> Zeroizing<String> {
    let mut out = Zeroizing::new(String::with_capacity(input.len()));
    for ch in input.chars() {
        // ① 全角 → 半角
        let half = if ('\u{FF01}'..='\u{FF5E}').contains(&ch) {
            char::from_u32(ch as u32 - 0xFEE0).unwrap_or(ch)
        } else {
            ch
        };
        // ② 去分隔与空白（全角连字符已在①变成 '-'；全角空格 U+3000 由 is_whitespace 覆盖）
        if half.is_whitespace()
            || matches!(
                half,
                '_' | '-'
                    | '\u{2010}' // ‐
                    | '\u{2011}' // ‑
                    | '\u{2012}' // ‒
                    | '\u{2013}' // –
                    | '\u{2014}' // —
                    | '\u{2212}' // −
                    | '\u{FE63}' // ﹣
                    | '\u{FF0D}' // －（保险起见）
                    | '\u{3000}' // 全角空格
            )
        {
            continue;
        }
        // ③ 大写（只影响 ASCII；全角字母已在①转为 ASCII）
        let upper = half.to_ascii_uppercase();
        // ④ Crockford 易混字符
        let mapped = match upper {
            'O' => '0',
            'I' | 'L' => '1',
            other => other,
        };
        out.push(mapped);
    }
    out
}

/// 解析输入为 24 位规范化的紧凑字符串（无连字符），并做长度 / 字符 / CRC 校验。
pub fn canonicalize(input: &str) -> Result<Zeroizing<String>, RecoveryKeyError> {
    let norm = normalize_recovery_key(input);
    if norm.is_empty() {
        return Err(RecoveryKeyError::Empty);
    }
    if norm.chars().count() != TOTAL_CHARS {
        return Err(RecoveryKeyError::Invalid);
    }
    let mut data_symbols = Zeroizing::new([0u8; DATA_CHARS]);
    let mut check_symbols = Zeroizing::new([0u8; CHECK_CHARS]);
    for (i, ch) in norm.chars().enumerate() {
        let idx = alphabet_index(ch).ok_or(RecoveryKeyError::Invalid)?;
        if i < DATA_CHARS {
            data_symbols[i] = idx;
        } else {
            check_symbols[i - DATA_CHARS] = idx;
        }
    }
    let (hi, lo) = checksum_symbols(&data_symbols);
    // data_symbols / check_symbols 为 Zeroizing，离开作用域自动清零
    if hi != check_symbols[0] || lo != check_symbols[1] {
        return Err(RecoveryKeyError::Invalid);
    }
    // 返回规范紧凑串（与输入同内容，去掉分隔后的结果）。
    Ok(norm)
}

/// 校验并解码恢复密钥为 14 字节 110-bit 熵（末 2 bit 补 0）。
pub fn decode_recovery_key(
    input: &str,
) -> Result<Zeroizing<[u8; ENTROPY_BYTES]>, RecoveryKeyError> {
    let compact = canonicalize(input)?;
    let mut data_symbols = Zeroizing::new([0u8; DATA_CHARS]);
    for (i, ch) in compact.chars().take(DATA_CHARS).enumerate() {
        data_symbols[i] = alphabet_index(ch).ok_or(RecoveryKeyError::Invalid)?;
    }
    Ok(symbols_to_entropy(&data_symbols))
}

/// 校验输入并返回规范化显示（带连字符的 6 组形式）；格式错误返回 `RecoveryKeyError`。
pub fn validate_and_format(input: &str) -> Result<String, RecoveryKeyError> {
    let compact = canonicalize(input)?;
    Ok(format_key_compact(&compact))
}

/// 恢复密钥输入（字符串）→ recovery slot 的 KEK。
pub fn recovery_kek_from_input(input: &str, salt: &[u8]) -> Result<Zeroizing<[u8; 32]>, AppError> {
    let entropy = decode_recovery_key(input).map_err(RecoveryKeyError::into_app_error)?;
    derive_recovery_kek(&entropy[..], salt)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试向量：(22 位数据, 带连字符完整密钥, CRC)
    const VECTORS: [(&str, &str, u16); 3] = [
        (
            "0123456789ABCDEFGHJKMN",
            "0123-4567-89AB-CDEF-GHJK-MNMT",
            0x29A,
        ),
        (
            "ZZZZZZZZZZZZZZZZZZZZZZ",
            "ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZWB",
            0x38B,
        ),
        (
            "0000000000000000000000",
            "0000-0000-0000-0000-0000-0000",
            0x000,
        ),
    ];

    #[test]
    fn tc197_recovery_vectors_crc_and_format() {
        for (data, full_dashed, crc_expected) in VECTORS {
            assert_eq!(data.len(), 22);
            let mut symbols = [0u8; DATA_CHARS];
            for (i, ch) in data.chars().enumerate() {
                symbols[i] = alphabet_index(ch).unwrap();
            }
            let crc = crc10_symbols(&symbols);
            assert_eq!(crc, crc_expected, "CRC for {data}");
            let chars = encode_symbols_24(&symbols);
            let compact: String = chars.iter().collect();
            let formatted = format_key_compact(&compact);
            assert_eq!(formatted, full_dashed);
            // 完整 24 字符通过校验
            assert_eq!(canonicalize(full_dashed).unwrap().as_str(), compact);
            assert_eq!(validate_and_format(full_dashed).unwrap(), full_dashed);
            println!(
                "data={data} crc=0x{crc:03X} formatted={formatted} decoded_len={} entropy_tail=0x{:02X}",
                decode_recovery_key(full_dashed).unwrap().len(),
                decode_recovery_key(full_dashed).unwrap()[13]
            );
        }
        assert_eq!(crc10_bytes(b"123456789"), 0x199);
        println!(
            "crc10_bytes(\"123456789\")=0x{:03X}",
            crc10_bytes(b"123456789")
        );
    }

    #[test]
    fn vector_entropy_roundtrip() {
        // 第一个向量：22 个符号 0..21 按 5 bit MSB-first 打包
        let compact = canonicalize(VECTORS[0].1).unwrap();
        let entropy = decode_recovery_key(VECTORS[0].1).unwrap();
        assert_eq!(entropy.len(), 14);
        // 末 2 bit 为 0
        assert_eq!(entropy[13] & 0x03, 0);
        // 重新编码得到同一密钥（数据部分）与同一熵
        let (formatted, re_entropy) = encode_entropy(&entropy);
        assert_eq!(formatted, VECTORS[0].1);
        assert_eq!(*re_entropy, *entropy);
        let _ = compact;
        // 从 14 字节全 0xFF（掩码后末 2 bit 清 0）编码 → 数据字符全 Z
        let full = [0xFFu8; ENTROPY_BYTES];
        let (f, e) = encode_entropy(&full);
        assert!(f.starts_with("ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZ"), "got {f}");
        assert_eq!(e[13], 0xFC);
    }

    #[test]
    fn normalization_accepts_mixed_confusable_forms() {
        // 测试向量 1：0123-4567-89AB-CDEF-GHJK-MNMT → 紧凑 24 位
        let target = "0123-4567-89AB-CDEF-GHJK-MNMT";
        let expected_compact = "0123456789ABCDEFGHJKMNMT";
        assert_eq!(expected_compact.len(), 24);
        assert_eq!(canonicalize(target).unwrap().as_str(), expected_compact);

        // 小写
        assert_eq!(
            canonicalize("0123-4567-89ab-cdef-ghjk-mnmt")
                .unwrap()
                .as_str(),
            expected_compact
        );
        // 空格、下划线、各种 dash
        assert_eq!(
            canonicalize("0123 4567_89ab\u{2010}cdef\u{2013}ghjk\u{2014}mnmt")
                .unwrap()
                .as_str(),
            expected_compact
        );
        // 全角数字/字母 + 全角连字符 U+FF0D
        let fullwidth = "０１２３－４５６７－８９ＡＢ－ＣＤＥＦ－ＧＨＪＫ－ＭＮＭＴ";
        assert_eq!(canonicalize(fullwidth).unwrap().as_str(), expected_compact);
        // 全角空格分隔
        let fullwidth_space = "０１２３　４５６７　８９ＡＢ　ＣＤＥＦ　ＧＨＪＫ　ＭＮＭＴ";
        assert_eq!(
            canonicalize(fullwidth_space).unwrap().as_str(),
            expected_compact
        );
        // 连续 24 位无分隔
        assert_eq!(
            canonicalize(expected_compact).unwrap().as_str(),
            expected_compact
        );

        // O→0 / I,L→1 易混输入：把真实的 0 写成 O/o，把真实的 1 写成 I/L/l，
        // 其余字符随机小写，再每 4 位加空格与连字符，归一化后必须等价。
        let (gen, _entropy) = generate_recovery_key();
        let compact = canonicalize(&gen).unwrap().to_string();
        assert_eq!(compact.chars().count(), 24);
        let rebuilt: String = compact
            .chars()
            .enumerate()
            .map(|(i, c)| match c {
                '0' => {
                    if i % 2 == 0 {
                        'O'
                    } else {
                        'o'
                    }
                }
                '1' => match i % 3 {
                    0 => 'I',
                    1 => 'l',
                    _ => 'L',
                },
                other => other.to_ascii_lowercase(),
            })
            .collect::<Vec<_>>()
            .chunks(4)
            .map(|c| c.iter().collect::<String>())
            .collect::<Vec<_>>()
            .join(" - ");
        assert_eq!(canonicalize(&rebuilt).unwrap().as_str(), compact.as_str());

        // 直接验证映射本身
        assert_eq!(normalize_recovery_key("OoIiLl").as_str(), "001111");
        // 向量 2 含 0? 无 0/1，所以用显式串验证
        let rebuilt_vec0: String = "0123-4567-89AB-CDEF-GHJK-MNMT"
            .chars()
            .map(|c| match c {
                '0' => 'O',
                '1' => 'I',
                other => other,
            })
            .collect();
        assert_eq!(
            canonicalize(&rebuilt_vec0).unwrap().as_str(),
            expected_compact
        );
    }

    #[test]
    fn normalization_handles_all_fullwidth_ascii_and_dashes() {
        // 全角 ASCII 区间（U+FF01..U+FF5E）整体映射；全角空格是 U+3000（不在该区间，按空白去掉）
        let mut s = String::new();
        for c in ['0', 'A', 'Z', 'a', 'z', '-'] {
            let fw = char::from_u32(c as u32 + 0xFEE0).unwrap();
            s.push(fw);
        }
        s.push('\u{3000}');
        assert_eq!(normalize_recovery_key(&s).as_str(), "0AZAZ");
        // 所有 dash / 下划线 / 空白均被去掉
        let separators = [
            ' ', '\t', '\n', '\r', '\u{3000}', '_', '-', '\u{2010}', '\u{2011}', '\u{2012}',
            '\u{2013}', '\u{2014}', '\u{2212}', '\u{FE63}', '\u{FF0D}',
        ];
        let target = "0123456789ABCDEFGHJKMNMT";
        let mut with_sep = String::new();
        for (i, ch) in target.chars().enumerate() {
            with_sep.push(ch);
            with_sep.push(separators[i % separators.len()]);
        }
        assert_eq!(normalize_recovery_key(&with_sep).as_str(), target);
        assert_eq!(canonicalize(&with_sep).unwrap().as_str(), target);
    }

    #[test]
    fn invalid_inputs_are_rejected_with_correct_variant() {
        // 空 / 只有分隔符 → Empty
        assert_eq!(canonicalize(""), Err(RecoveryKeyError::Empty));
        assert_eq!(canonicalize("   -_ \u{3000}"), Err(RecoveryKeyError::Empty));
        // 长度不足 23 / 超过 25
        let compact = "0123456789ABCDEFGHJKMNMT";
        assert_eq!(canonicalize(&compact[..23]), Err(RecoveryKeyError::Invalid));
        assert_eq!(
            canonicalize(&format!("{compact}M")),
            Err(RecoveryKeyError::Invalid)
        );
        // 含 U（不在字母表）
        let with_u = format!("U{}", &compact[1..]);
        assert_eq!(canonicalize(&with_u), Err(RecoveryKeyError::Invalid));
        assert_eq!(
            canonicalize("0123-4567-89AB-CDEF-GHJK-MNMU"),
            Err(RecoveryKeyError::Invalid)
        );
        // CRC 错（改最后一位）
        let mut bad_crc: Vec<char> = compact.chars().collect();
        bad_crc[23] = if bad_crc[23] == 'T' { 'V' } else { 'T' };
        let bad_crc: String = bad_crc.iter().collect();
        assert_eq!(canonicalize(&bad_crc), Err(RecoveryKeyError::Invalid));
        assert_eq!(
            canonicalize("0123-4567-89AB-CDEF-GHJK-MNMX"),
            Err(RecoveryKeyError::Invalid)
        );
        // 非法字符（中文字符、符号）
        assert_eq!(
            canonicalize(&format!("中{}", &compact[1..])),
            Err(RecoveryKeyError::Invalid)
        );
        // 只含字母表外的 U / 特殊符号
        assert_eq!(
            canonicalize("!!!!-!!!!-!!!!-!!!!-!!!!-!!!!"),
            Err(RecoveryKeyError::Invalid)
        );
    }

    #[test]
    fn generate_produces_valid_formatted_keys() {
        for _ in 0..20 {
            let (formatted, entropy) = generate_recovery_key();
            let groups: Vec<&str> = formatted.split('-').collect();
            assert_eq!(groups.len(), 6);
            assert!(groups.iter().all(|g| g.len() == 4));
            let compact: String = groups.concat();
            assert_eq!(compact.chars().count(), 24);
            assert!(compact.chars().all(|c| ALPHABET.contains(&(c as u8))));
            assert_eq!(entropy[13] & 0x03, 0);
            let decoded = decode_recovery_key(&formatted).unwrap();
            assert_eq!(*decoded, *entropy);
            assert_eq!(validate_and_format(&formatted).unwrap(), formatted);
        }
        // 两次生成不同
        let (a, _) = generate_recovery_key();
        let (b, _) = generate_recovery_key();
        assert_ne!(a, b);
    }

    #[test]
    fn recovery_key_kek_maps_errors() {
        let salt = [1u8; 16];
        assert_eq!(
            recovery_kek_from_input("", &salt).unwrap_err(),
            AppError::RecoveryKeyEmpty
        );
        assert_eq!(
            recovery_kek_from_input("nope", &salt).unwrap_err(),
            AppError::RecoveryKeyInvalid
        );
        let (key, _) = generate_recovery_key();
        let k = recovery_kek_from_input(&key, &salt).unwrap();
        assert_eq!(k.len(), 32);
    }

    #[test]
    fn non_ascii_characters_are_rejected_without_u8_truncation_r12() {
        // 'Ł' (U+0141) 低 8 位是 0x41 = 'A'；旧实现 `c as u8` 会误当成合法符号。
        let (formatted, _) = generate_recovery_key();
        let compact: String = formatted.chars().filter(|c| *c != '-').collect();
        let mut chars: Vec<char> = compact.chars().collect();
        let idx = chars.iter().position(|c| *c == 'A').unwrap_or(0);
        let orig = chars[idx];
        // 保证替换字符的低 8 位落在字母表内（若非 A 则用对应高字节字符）
        let replacement = match orig {
            'A' => 'Ł',
            'B' => '\u{0142}', // ł low byte 0x42
            'C' => '\u{0143}', // Ń low byte 0x43
            'D' => '\u{0144}',
            'E' => '\u{0145}',
            'F' => '\u{0146}',
            'G' => '\u{0147}',
            'H' => '\u{0148}',
            '0' => '\u{0130}', // İ low byte 0x30
            '1' => '\u{0131}',
            '2' => '\u{0132}',
            '3' => '\u{0133}',
            '4' => '\u{0134}',
            '5' => '\u{0135}',
            '6' => '\u{0136}',
            '7' => '\u{0137}',
            '8' => '\u{0138}',
            _ => '\u{0139}',
        };
        chars[idx] = replacement;
        let bad: String = chars.into_iter().collect();
        assert_eq!(canonicalize(&bad).unwrap_err(), RecoveryKeyError::Invalid);
        assert_eq!(
            decode_recovery_key(&bad).unwrap_err(),
            RecoveryKeyError::Invalid
        );
        assert_eq!(
            validate_and_format(&bad).unwrap_err(),
            RecoveryKeyError::Invalid
        );
    }
}
