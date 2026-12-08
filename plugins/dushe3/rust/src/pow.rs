// 纯 Rust SHA-1 + cdndefend 工作量证明求解。
//
// 挑战规则（从站点挑战页 JS 逆出）：
//   取挑战串 c（40 位 hex），n = int(c[0], 16)，
//   找最小 i 使 SHA1(c + i) 的第 n、n+1 字节为 0xB0、0x0B，
//   解出后 cookie 为 `cdndefend_js_cookie=<c><i>`。

/// SHA-1 摘要（单块/多块通用）。
pub fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];

    let bit_len = (data.len() as u64) * 8;
    let mut buf = Vec::with_capacity(data.len() + 72);
    buf.extend_from_slice(data);
    buf.push(0x80);
    while buf.len() % 64 != 56 {
        buf.push(0);
    }
    buf.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 80];
    for chunk in buf.as_chunks::<64>().0 {
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (i, wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | (!b & d), 0x5A827999),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
                _ => (b ^ c ^ d, 0xCA62C1D6),
            };
            let tmp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(*wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = tmp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }

    let mut out = [0u8; 20];
    for (i, v) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&v.to_be_bytes());
    }
    out
}

/// 从挑战页 HTML 里抽挑战串 c（40 位大写 hex）。
pub fn extract_challenge(html: &str) -> String {
    // 形态：const a0_0x2a54=['8ECBD21F...','cdndefend_js_cookie=',...]
    let Some(anchor) = html.find("cdndefend_js_cookie") else {
        return String::new();
    };
    let head = &html[..anchor];
    // 在 cookie 名之前反查最近的 40 位 hex 串。
    let bytes = head.as_bytes();
    let is_hex =
        |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || (b'A'..=b'F').contains(&b);
    let mut end = bytes.len();
    while end > 0 && !is_hex(bytes[end - 1]) {
        end -= 1;
    }
    if end < 40 {
        return String::new();
    }
    let start = end - 40;
    if !bytes[start..end].iter().all(|b| is_hex(*b)) {
        return String::new();
    }
    head[start..end].to_string()
}

/// 求解 i；返回 None 表示搜索上限内无解。
pub fn solve(challenge: &str, max_iters: u32) -> Option<u32> {
    let n = usize::from_str_radix(&challenge[..1], 16).ok()?;
    let mut buf = Vec::with_capacity(challenge.len() + 10);
    for i in 0..max_iters {
        buf.clear();
        buf.extend_from_slice(challenge.as_bytes());
        // 十进制拼接，避免 format! 分配。
        let mut digits = [0u8; 10];
        let mut d = 0;
        let mut v = i;
        loop {
            digits[d] = b'0' + (v % 10) as u8;
            d += 1;
            v /= 10;
            if v == 0 {
                break;
            }
        }
        for k in (0..d).rev() {
            buf.push(digits[k]);
        }
        let digest = sha1(&buf);
        if digest[n] == 0xB0 && digest[n + 1] == 0x0B {
            return Some(i);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{:02x}", b)).collect()
    }

    #[test]
    fn sha1_vectors() {
        assert_eq!(hex(&sha1(b"")), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(
            hex(&sha1(b"abc")),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
        assert_eq!(
            hex(&sha1(b"The quick brown fox jumps over the lazy dog")),
            "2fd4e1c67a2d28fced849ee1bb76e7391b93eb12"
        );
    }

    #[test]
    fn solve_matches_reference() {
        // 2026-12 实测的挑战串与解（对照 Node crypto 结果）。
        let c = "2C9AC8797ACB1F4A7137374AEB5C161B7B002051";
        assert_eq!(solve(c, 500_000), Some(102393));
        let c2 = "8ECBD21FB4D4E55FFC5DEF00FE67FF8E2D8E1A85";
        assert_eq!(solve(c2, 500_000), Some(70109));
    }

    #[test]
    fn extract_challenge_from_page() {
        let html = r#"<script>const a0_0x2a54=['8ECBD21FB4D4E55FFC5DEF00FE67FF8E2D8E1A85','cdndefend_js_cookie=','array'];</script>"#;
        assert_eq!(
            extract_challenge(html),
            "8ECBD21FB4D4E55FFC5DEF00FE67FF8E2D8E1A85"
        );
        assert!(extract_challenge("<html>nothing</html>").is_empty());
    }
}
