/// Knuth-Morris-Pratt (KMP) O(N+M) Exact Substring Search (MIT License).
/// Builds the longest proper prefix-suffix (LPS) failure table and finds all match offsets
/// in strict linear time with zero worst-case quadratic blowup!

fn kmp_find_all(text: str, pat: str): list {
  n = text.len
  m = pat.len
  if m == 0 || m > n { return [] }
  // Build LPS table in a record keyed by integer index string for O(1) mutation
  lps = { "0": 0 }
  plen = 0
  i = 1
  for _b in 0..m * 2 + 2 {
    if i >= m { break }
    if pat.charCode(i) == pat.charCode(plen) {
      plen += 1
      lps = lps.set(str(i), plen)
      i += 1
    } else if plen != 0 {
      plen = lps[str(plen - 1)] ?? 0
    } else {
      lps = lps.set(str(i), 0)
      i += 1
    }
  }
  hits = []
  ti = 0
  pi = 0
  for _s in 0..n * 2 + 2 {
    if ti >= n { break }
    if text.charCode(ti) == pat.charCode(pi) {
      ti += 1
      pi += 1
      if pi == m {
        hits = [...hits, ti - m]
        pi = lps[str(pi - 1)] ?? 0
      }
    } else if pi != 0 {
      pi = lps[str(pi - 1)] ?? 0
    } else {
      ti += 1
    }
  }
  return hits
}

view find_all(text: str, pat: str): list = kmp_find_all(text, pat)

state ready {
  on search(text: str, pat: str) -> done(kmp_find_all(text, pat))
}

final state done(offsets)
