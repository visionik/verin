/// Jaro-Winkler String Similarity Metric (MIT License — Winkler 1990 / record-linkage standard).
/// Computes normalized similarity score in `[0.0, 1.0]` with prefix-boost weighting `p = 0.1`.

fn jaro_winkler(s1: str, s2: str): float {
  n1 = s1.len
  n2 = s2.len
  if n1 == 0 && n2 == 0 { return 1.0 }
  if n1 == 0 || n2 == 0 { return 0.0 }
  if s1 == s2 { return 1.0 }
  max_len = n1 > n2 ? n1 : n2
  win = int(math.floor(max_len / 2)) - 1
  if win < 0 { win = 0 }
  m1 = {}
  m2 = {}
  matches = 0
  for i in 0..n1 {
    lo = i - win
    if lo < 0 { lo = 0 }
    hi = i + win + 1
    if hi > n2 { hi = n2 }
    c1 = s1.charCode(i)
    for j in lo..hi {
      js = str(j)
      if !m2.has(js) && c1 == s2.charCode(j) {
        m1 = m1.set(str(i), true)
        m2 = m2.set(js, true)
        matches += 1
        break
      }
    }
  }
  if matches == 0 { return 0.0 }
  t = 0
  k = 0
  for i in 0..n1 {
    if !m1.has(str(i)) { continue }
    for _sk in 0..n2 {
      if k >= n2 || m2.has(str(k)) { break }
      k += 1
    }
    if k < n2 && s1.charCode(i) != s2.charCode(k) { t += 1 }
    k += 1
  }
  m_f = float(matches)
  jaro = (m_f / float(n1) + m_f / float(n2) + (m_f - float(t) / 2.0) / m_f) / 3.0
  // Common prefix length up to 4
  pref = 0
  lim = n1 < n2 ? n1 : n2
  if lim > 4 { lim = 4 }
  for i in 0..lim {
    if s1.charCode(i) == s2.charCode(i) { pref += 1 } else { break }
  }
  return jaro + float(pref) * 0.1 * (1.0 - jaro)
}

view similarity(a: str, b: str): float = jaro_winkler(a, b)

state ready {
  on compare(a: str, b: str) -> done(jaro_winkler(a, b))
}

final state done(score)
