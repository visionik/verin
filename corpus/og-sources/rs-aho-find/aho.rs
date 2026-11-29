// Reference implementation modeled on BurntSushi/aho-corasick multi-pattern scan (MIT)
// https://github.com/BurntSushi/aho-corasick

// Counts non-overlapping leftmost-first matches of security-sensitive keywords in a single scan.
pub fn count_keywords(haystack: &str) -> usize {
    const PATS: [&[u8]; 5] = [b"ERROR", b"FATAL", b"PANIC", b"TIMEOUT", b"DENIED"];
    let b = haystack.as_bytes();
    let n = b.len();
    let mut i = 0;
    let mut hits = 0;
    while i < n {
        let mut matched_len = 0;
        let c = b[i];
        if c == b'E' || c == b'F' || c == b'P' || c == b'T' || c == b'D' {
            for p in PATS {
                if i + p.len() <= n && &b[i..i + p.len()] == p {
                    matched_len = p.len();
                    break;
                }
            }
        }
        if matched_len > 0 {
            hits += 1;
            i += matched_len;
        } else {
            i += 1;
        }
    }
    hits
}
