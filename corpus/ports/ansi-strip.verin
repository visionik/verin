/// Port of chalk/strip-ansi + chalk/ansi-regex (MIT License) — Zero-RegExp VT100/ANSI Stripper.
/// Upstream: https://github.com/chalk/strip-ansi/blob/main/index.js
///
/// Strips ANSI CSI (`\x1b[...m`), OSC (`\x1b]...\x07` / `\x1b\\`), and 2-byte ESC sequences
/// in a single linear O(N) pass:
/// - Zero RegExp backtracking; instant O(1) bailout when input has no ESC byte (`\u001b`).
/// - Also exposes `has_ansi(s)` and `visible_len(s)`.

fn strip_ansi_str(s: str): str {
  if !s.has("\u001b") { return s }
  n = s.len
  out = ""
  i = 0
  for _step in 0..n {
    if i >= n { break }
    esc = s.indexOf("\u001b", i)
    if esc < 0 {
      out = out + s.slice(i)
      break
    }
    if esc > i { out = out + s.slice(i, esc) }
    if esc + 1 >= n { break }
    nxt = s.slice(esc + 1, esc + 2)
    if nxt == "[" {
      // CSI sequence: ESC [ <params 0x30-0x3F>* <interm 0x20-0x2F>* <final 0x40-0x7E>
      j = esc + 2
      for _k in 0..64 {
        if j >= n { break }
        cc = s.charCode(j)
        j += 1
        if cc >= 64 && cc <= 126 { break }
      }
      i = j
    } else if nxt == "]" {
      // OSC sequence terminated by BEL (0x07) or ST (ESC \)
      j = esc + 2
      for _k in 0..256 {
        if j >= n { break }
        cc = s.charCode(j)
        if cc == 7 {
          j += 1
          break
        }
        if cc == 27 && j + 1 < n && s.charCode(j + 1) == 92 {
          j += 2
          break
        }
        j += 1
      }
      i = j
    } else {
      // 2-byte ESC sequence
      i = esc + 2
    }
  }
  return out
}

view strip(s: str): str = strip_ansi_str(s)
view has_ansi(s: str): bool = s.has("\u001b")
view visible_len(s: str): int = strip_ansi_str(s).len

state ready {
  on clean(s: str) -> done(strip_ansi_str(s))
}

final state done(cleaned)
