/// Port of jonschlinkert/normalize-path (MIT License) — Zero-RegExp Cross-Platform Path Normalizer.
/// Upstream: https://github.com/jonschlinkert/normalize-path/blob/master/index.js
///
/// Single-pass Windows/POSIX slash normalizer:
/// - Converts `\` -> `/`, collapses consecutive slashes (`///`, `\\`), preserves Win32
///   device namespaces (`\\?\C:\...` -> `//?/C:/...`), and optionally strips trailing `/`.

fn norm_path(raw: str, strip_trailing: bool): str {
  if raw == "\\" || raw == "/" { return "/" }
  n = raw.len
  if n <= 1 { return raw }
  prefix = ""
  start = 0
  if n > 4 && raw.slice(0, 2) == "\\\\" && raw.slice(3, 4) == "\\" {
    ch2 = raw.slice(2, 3)
    if ch2 == "?" || ch2 == "." {
      prefix = "//"
      start = 2
    }
  }
  out = prefix
  prev_slash = false
  for i in start..n {
    c = raw.slice(i, i + 1)
    if c == "/" || c == "\\" {
      if !prev_slash {
        out = out + "/"
        prev_slash = true
      }
    } else {
      out = out + c
      prev_slash = false
    }
  }
  if strip_trailing && out.len > 1 && out.ends("/") && !(prefix == "//" && out == "//") {
    return out.slice(0, out.len - 1)
  }
  return out
}

view normalize(path: str, strip_trailing: bool = true): str = norm_path(path, strip_trailing)

state ready {
  on clean(path: str) -> done(norm_path(path, true))
}

final state done(normalized)
