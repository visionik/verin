/// Port of `word-wrap` (MIT License — jonschlinkert/word-wrap).
/// Greedy word wrapper with configurable width, indent, hard-cut, and trailing trim.
/// O(N) linear scanner — eliminates the regex backtracking ReDoS vector (CVE-2023-26115).

fn is_ws(c: int): bool {
  return c == 32 || c == 9 || c == 10 || c == 13
}

fn trim_end_spaces(s: str): str {
  e = s.len
  for _k in 0..s.len {
    if e <= 0 { break }
    ch = s.charCode(e - 1)
    if ch != 32 && ch != 9 { break }
    e -= 1
  }
  return s.slice(0, e)
}

fn wrap_text(s: str, width: int, indent: str, cut: bool, trim: bool): str {
  if s == "" { return indent }
  w = width > 0 ? width : 50
  n = s.len
  lines = []
  i = 0
  for _iter in 0..n {
    if i >= n { break }
    if cut {
      end = i + w
      if end > n { end = n }
      nl = s.indexOf("\n", i)
      if nl >= 0 && nl < end {
        lines = lines + [s.slice(i, nl)]
        i = nl + 1
      } else {
        chunk = s.slice(i, end)
        if chunk.ends("\n") { chunk = chunk.slice(0, chunk.len - 1) }
        lines = lines + [chunk]
        i = end
      }
      continue
    }
    // Non-cut mode: find longest chunk up to `w` followed by whitespace or EOF,
    // or a single unbroken word longer than `w`.
    nl = s.indexOf("\n", i)
    max_end = i + w
    if max_end > n { max_end = n }
    if nl >= 0 && nl <= max_end {
      lines = lines + [s.slice(i, nl)]
      i = nl + 1
      continue
    }
    if max_end == n {
      lines = lines + [s.slice(i, n)]
      i = n
      break
    }
    // Look backwards from max_end for whitespace boundary
    split_pos = -1
    j = max_end
    for _bk in 0..w + 1 {
      if j < i { break }
      if is_ws(s.charCode(j)) {
        split_pos = j
        break
      }
      j -= 1
    }
    if split_pos > i {
      // Include trailing spaces up to end of whitespace run (or newline)
      k = split_pos
      for _sp in 0..n {
        if k >= n { break }
        ch = s.charCode(k)
        if ch == 10 {
          k += 1
          break
        }
        if ch != 32 && ch != 9 && ch != 13 { break }
        k += 1
      }
      line = s.slice(i, k)
      if line.ends("\n") { line = line.slice(0, line.len - 1) }
      lines = lines + [line]
      i = k
    } else {
      // Single word longer than width: scan to next whitespace or EOF
      k = max_end
      for _wd in 0..n {
        if k >= n || is_ws(s.charCode(k)) { break }
        k += 1
      }
      for _sp2 in 0..n {
        if k >= n { break }
        ch = s.charCode(k)
        if ch == 10 {
          k += 1
          break
        }
        if ch != 32 && ch != 9 && ch != 13 { break }
        k += 1
      }
      line = s.slice(i, k)
      if line.ends("\n") { line = line.slice(0, line.len - 1) }
      lines = lines + [line]
      i = k
    }
  }
  out = ""
  for idx in 0..lines.len {
    seg = indent + lines[idx]
    if trim { seg = trim_end_spaces(seg) }
    if idx > 0 { out = out + "\n" }
    out = out + seg
  }
  return out
}

view wrap(s: str, width: int = 50, indent: str = "  ", cut: bool = false, trim: bool = false): str = wrap_text(s, width, indent, cut, trim)

state ready {
  on format(s: str, width: int, indent: str, cut: bool, trim: bool) -> done(wrap_text(s, width, indent, cut, trim))
}

final state done(text)
