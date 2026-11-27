/// Port of gustf/js-levenshtein (MIT License) — O(min(m, n)) Space Levenshtein Edit Distance.
/// Upstream: https://github.com/gustf/js-levenshtein/blob/master/index.js
///
/// Computes exact Levenshtein edit distance & normalized similarity score:
/// - Strips common prefix & suffix in O(k) before DP
/// - Swaps strings so working row uses O(min(m, n)) space
/// - `similarity(a, b)` returns `1.0 - dist / max(a.len, b.len)` in `[0.0, 1.0]`.

fn min3(a: int, b: int, c: int): int {
  m = a < b ? a : b
  return m < c ? m : c
}

fn edit_distance(sa: str, sb: str): int {
  if sa == sb { return 0 }
  a = sa
  b = sb
  if a.len > b.len {
    a = sb
    b = sa
  }
  la = a.len
  lb = b.len
  // Strip common suffix
  for _s in 0..la {
    if la <= 0 || a.charCode(la - 1) != b.charCode(lb - 1) { break }
    la -= 1
    lb -= 1
  }
  // Strip common prefix
  off = 0
  for _p in 0..la {
    if off >= la || a.charCode(off) != b.charCode(off) { break }
    off += 1
  }
  la -= off
  lb -= off
  if la == 0 { return lb }
  if lb == 0 { return la }

  prev = []
  for j in 0..=la {
    prev = [...prev, j]
  }
  for i in 0..lb {
    cb = b.charCode(off + i)
    cur = [i + 1]
    for j in 0..la {
      ca = a.charCode(off + j)
      cost = ca == cb ? 0 : 1
      d = min3(int(prev[j + 1]) + 1, int(cur[j]) + 1, int(prev[j]) + cost)
      cur = [...cur, d]
    }
    prev = cur
  }
  return int(prev[la])
}

fn sim_score(a: str, b: str): float {
  mx = a.len > b.len ? a.len : b.len
  if mx == 0 { return 1.0 }
  return 1.0 - float(edit_distance(a, b)) / float(mx)
}

view distance(a: str, b: str): int = edit_distance(a, b)
view similarity(a: str, b: str): float = sim_score(a, b)

state ready {
  on compare(a: str, b: str) -> done({ distance: edit_distance(a, b), similarity: sim_score(a, b) })
}

final state done(result)
