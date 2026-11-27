/// Port of gustf/js-levenshtein (MIT License) — O(min(m, n)) Space Levenshtein Edit Distance (v0.6 S2).
/// Upstream: https://github.com/gustf/js-levenshtein/blob/master/index.js
///
/// Zero-allocation in-place single-row `i32[]` DP with `s.byte(i)` direct reads:
/// - Strips common prefix & suffix in O(k) before DP
/// - Swaps strings so working row uses O(min(m, n)) contiguous `i32` slots
/// - `similarity(a, b)` returns `1.0 - dist / max(a.len, b.len)` in `[0.0, 1.0]`.

fn edit_distance(sa: str, sb: str): i32 {
  if sa == sb { return 0 }
  a = sa.len <= sb.len ? sa : sb
  b = sa.len <= sb.len ? sb : sa
  la = a.len
  lb = b.len
  for _s in 0..la {
    if la <= 0 || a.byte(la - 1) != b.byte(lb - 1) { break }
    la -= 1
    lb -= 1
  }
  off = 0
  for _p in 0..la {
    if off >= la || a.byte(off) != b.byte(off) { break }
    off += 1
  }
  la -= off
  lb -= off
  if la == 0 { return lb }
  if lb == 0 { return la }

  row = i32[la + 1]
  for j in 0..=la { row[j] = j }
  for i in 0..lb {
    cb = b.byte(off + i)
    prev_diag = row[0]
    row[0] = i + 1
    for j in 0..la {
      above = row[j + 1]
      cost = a.byte(off + j) == cb ? 0 : 1
      m1 = above + 1
      m2 = row[j] + 1
      m3 = prev_diag + cost
      best = m1 < m2 ? m1 : m2
      if m3 < best { best = m3 }
      prev_diag = above
      row[j + 1] = best
    }
  }
  return row[la]
}

fn sim_score(a: str, b: str): f64 {
  mx = a.len > b.len ? a.len : b.len
  if mx == 0 { return 1.0 }
  return 1.0 - f64(edit_distance(a, b)) / f64(mx)
}

view distance(a: str, b: str): i32 = edit_distance(a, b)
view similarity(a: str, b: str): f64 = sim_score(a, b)

state ready {
  on compare(a: str, b: str) -> done({ distance: edit_distance(a, b), similarity: sim_score(a, b) })
}

final state done(result)
