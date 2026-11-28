/// Jaro-Winkler String Similarity Metric (MIT License — Winkler 1990 / record-linkage standard).
/// Idiomatic StateScript v0.5: flat contiguous `u8[n1]` / `u8[n2]` match flags (zero hash maps!).

fn jaro_winkler(s1: str, s2: str): f64 {
  n1 = s1.len
  n2 = s2.len
  if n1 == 0 && n2 == 0 { return 1.0 }
  if n1 == 0 || n2 == 0 { return 0.0 }
  if s1 == s2 { return 1.0 }
  max_len = n1 > n2 ? n1 : n2
  win = int(math.floor(max_len / 2)) - 1
  if win < 0 { win = 0 }
  m1 = u8[n1]
  m2 = u8[n2]
  matches = 0
  for i in 0..n1 {
    lo = i - win
    if lo < 0 { lo = 0 }
    hi = i + win + 1
    if hi > n2 { hi = n2 }
    c1 = s1.byte(i)
    for j in lo..hi {
      if m2[j] == 0 && c1 == s2.byte(j) {
        m1[i] = 1
        m2[j] = 1
        matches += 1
        break
      }
    }
  }
  if matches == 0 { return 0.0 }
  t = 0
  k = 0
  for i in 0..n1 {
    if m1[i] == 0 { continue }
    repeat until k >= n2 || m2[k] != 0 limit 100_000 {
      k += 1
    }
    if k < n2 && s1.byte(i) != s2.byte(k) { t += 1 }
    k += 1
  }
  m_f = f64(matches)
  jaro = (m_f / f64(n1) + m_f / f64(n2) + (m_f - f64(t) / 2.0) / m_f) / 3.0
  pref = 0
  lim = n1 < n2 ? n1 : n2
  if lim > 4 { lim = 4 }
  for i in 0..lim {
    if s1.byte(i) == s2.byte(i) { pref += 1 } else { break }
  }
  return jaro + f64(pref) * 0.1 * (1.0 - jaro)
}

view similarity(a: str, b: str): f64 = jaro_winkler(a, b)

state ready {
  on compare(a: str, b: str) -> done(jaro_winkler(a, b))
}

final state done(score)
