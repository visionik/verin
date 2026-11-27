/// Knuth-Morris-Pratt (KMP) O(N+M) Exact Substring Search (MIT License).
/// Idiomatic StateScript v0.5: flat contiguous `i32[m]` LPS table with in-place `lps[i] = plen`
/// and `i32[](cap: 16)` hits buffer (replaces string-keyed hash map completely!).

fn kmp_find_all(text: str, pat: str): i32[] {
  n = text.len
  m = pat.len
  if m == 0 || m > n { return i32[](cap: 0) }
  lps = i32[m]
  plen = 0
  i = 1
  repeat until i >= m limit 1_000_000 {
    if pat.byte(i) == pat.byte(plen) {
      plen += 1
      lps[i] = plen
      i += 1
    } else if plen != 0 {
      plen = lps[plen - 1]
    } else {
      lps[i] = 0
      i += 1
    }
  }
  hits = i32[](cap: 16)
  ti = 0
  pi = 0
  repeat until ti >= n limit 2_000_000 {
    if text.byte(ti) == pat.byte(pi) {
      ti += 1
      pi += 1
      if pi == m {
        hits.push(ti - m)
        pi = lps[pi - 1]
      }
    } else if pi != 0 {
      pi = lps[pi - 1]
    } else {
      ti += 1
    }
  }
  return hits
}

view find_all(text: str, pat: str): i32[] = kmp_find_all(text, pat)

state ready {
  on search(text: str, pat: str) -> done(kmp_find_all(text, pat))
}

final state done(offsets)
