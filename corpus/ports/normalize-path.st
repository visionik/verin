/// Port of jonschlinkert/normalize-path (MIT License) — Zero-RegExp Cross-Platform Path Normalizer.
/// Upstream: https://github.com/jonschlinkert/normalize-path/blob/master/index.js
///
/// Single-pass Windows/POSIX slash normalizer using v0.5/v0.6 `str.builder()` + `.byte()`:
/// - Converts `\` -> `/`, collapses consecutive slashes (`///`, `\\`), preserves Win32
///   device namespaces (`\\?\C:\...` -> `//?/C:/...`), and optionally strips trailing `/`.

fn norm_path(raw: str, strip_trailing: bool): str {
  n = raw.len
  if n == 0 { return raw }
  if n == 1 {
    b0 = raw.byte(0)
    return (b0 == 92 || b0 == 47) ? "/" : raw
  }
  is_dev = false
  start = 0
  sb = str.builder(cap: n)
  if n > 4 && raw.byte(0) == 92 && raw.byte(1) == 92 && raw.byte(3) == 92 {
    ch2 = raw.byte(2)
    if ch2 == 63 || ch2 == 46 {
      is_dev = true
      sb.push("//")
      start = 2
    }
  }
  prev_slash = false
  for i in start..n {
    b = raw.byte(i)
    if b == 47 || b == 92 {
      if !prev_slash {
        sb.push.byte(47)
        prev_slash = true
      }
    } else {
      sb.push.byte(b)
      prev_slash = false
    }
  }
  out = sb.str()
  if strip_trailing && out.len > 1 && out.byte(out.len - 1) == 47 && !(is_dev && out.len == 2) {
    return out.slice(0, out.len - 1)
  }
  return out
}

view normalize(path: str, strip_trailing: bool = true): str = norm_path(path, strip_trailing)

state ready {
  on clean(path: str) -> done(norm_path(path, true))
}

final state done(normalized)
