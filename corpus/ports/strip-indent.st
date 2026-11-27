/// Port of `strip-indent` + `min-indent` (MIT License — sindresorhus/strip-indent@4.1.1).
/// Computes minimum leading space/tab indent across non-blank lines and strips it cleanly
/// (plus `dedent` trimming leading/trailing blank lines). Zero regexes, zero ReDoS, O(N)!

fn min_indent(lines: list): int {
  best = -1
  for line in lines {
    n = line.len
    i = 0
    for _k in 0..n {
      if i >= n { break }
      c = line.charCode(i)
      if c != 32 && c != 9 { break }
      i += 1
    }
    // Skip whitespace-only / empty lines (including trailing \r)
    if i < n && line.charCode(i) != 13 {
      if best < 0 || i < best { best = i }
    }
  }
  return best < 0 ? 0 : best
}

fn strip_indent(s: str): str {
  lines = s.split("\n")
  mi = min_indent(lines)
  if mi == 0 { return s }
  out = ""
  for idx in 0..lines.len {
    if idx > 0 { out = out + "\n" }
    line = lines[idx]
    if line.len >= mi {
      // Only strip if first `mi` chars are spaces/tabs
      ok = true
      for k in 0..mi {
        c = line.charCode(k)
        if c != 32 && c != 9 {
          ok = false
          break
        }
      }
      out = out + (ok ? line.slice(mi) : line)
    } else {
      out = out + line
    }
  }
  return out
}

fn is_ws_only(s: str): bool {
  for i in 0..s.len {
    c = s.charCode(i)
    if c != 32 && c != 9 && c != 13 { return false }
  }
  return true
}

fn dedent(s: str): str {
  lines = s.split("\n")
  start = 0
  end = lines.len
  for _a in 0..lines.len {
    if start < end && is_ws_only(lines[start]) { start += 1 } else { break }
  }
  for _b in 0..lines.len {
    if end > start && is_ws_only(lines[end - 1]) { end -= 1 } else { break }
  }
  trimmed = ""
  for i in start..end {
    if i > start { trimmed = trimmed + "\n" }
    trimmed = trimmed + lines[i]
  }
  return strip_indent(trimmed)
}

view strip(s: str): str = strip_indent(s)
view dedent_text(s: str): str = dedent(s)

state ready {
  on strip(s: str) -> done(strip_indent(s))
  on dedent(s: str) -> done(dedent(s))
}

final state done(text)
