/// Port of `strip-ansi` + `ansi-regex` (MIT License — chalk/strip-ansi).
/// Strips ANSI / VT100 CSI (`\x1b[...m`), OSC (`\x1b]...BEL|ST`), and C1 (`\x9b...`) escape sequences.
/// Single-pass O(N) finite-state scanner — zero regexes, immune to ReDoS, handles bulk slice copying!

fn strip_ansi(s: str): str {
  n = s.len
  out = ""
  seg_start = 0
  i = 0
  for _loop in 0..n + 1 {
    if i >= n { break }
    c = s.charCode(i)
    if c != 27 && c != 155 {
      i += 1
      continue
    }
    // Flush plain text segment before escape
    if i > seg_start { out = out + s.slice(seg_start, i) }
    if c == 27 && i + 1 < n {
      nxt = s.charCode(i + 1)
      if nxt == 91 {
        // CSI: ESC [ params intermediate final (0x40..0x7E)
        j = i + 2
        for _csi in 0..n {
          if j >= n { break }
          b = s.charCode(j)
          j += 1
          if b >= 64 && b <= 126 { break }
        }
        i = j
        seg_start = i
        continue
      }
      if nxt == 93 {
        // OSC: ESC ] ... (BEL=7 or ESC \ = 27,92)
        j = i + 2
        for _osc in 0..n {
          if j >= n { break }
          b = s.charCode(j)
          if b == 7 {
            j += 1
            break
          }
          if b == 27 && j + 1 < n && s.charCode(j + 1) == 92 {
            j += 2
            break
          }
          j += 1
        }
        i = j
        seg_start = i
        continue
      }
      if nxt == 40 || nxt == 41 || nxt == 35 {
        // 2-byte ESC sequence (e.g., ESC ( B)
        i = i + 3 <= n ? i + 3 : n
        seg_start = i
        continue
      }
      // Single-char ESC sequence
      i += 2
      seg_start = i
      continue
    }
    if c == 155 {
      // C1 CSI (0x9B)
      j = i + 1
      for _c1 in 0..n {
        if j >= n { break }
        b = s.charCode(j)
        j += 1
        if b >= 64 && b <= 126 { break }
      }
      i = j
      seg_start = i
      continue
    }
    i += 1
    seg_start = i
  }
  if seg_start == 0 { return s }
  if seg_start < n { out = out + s.slice(seg_start, n) }
  return out
}

view strip(s: str): str = strip_ansi(s)

state ready {
  on clean(s: str) -> done(strip_ansi(s))
}

final state done(cleaned)
