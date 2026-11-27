use crypto
/// Port of jshttp/etag (MIT License) — RFC 7232 HTTP ETag Generator & Validator.
/// Upstream: https://github.com/jshttp/etag/blob/master/index.js
///
/// Generates and compares RFC 7232 strong & weak entity tags:
/// - `entity_tag(body, weak)`: computes `"<hex-len>-<sha256-27>"` (upgraded from legacy SHA-1 to SHA-256!)
/// - `stat_tag(size, mtime_ms, weak)`: computes `W/"<hex-size>-<hex-mtime>"`
/// - `matches(a, b, weak_cmp)`: RFC 7232 §2.3.2 strong & weak ETag comparison.

fn to_hex(n: int): str {
  if n <= 0 { return "0" }
  digits = "0123456789abcdef"
  v = n
  out = ""
  for _k in 0..16 {
    if v <= 0 { break }
    rem = v % 16
    out = digits.slice(rem, rem + 1) + out
    v = int(math.floor(v / 16))
  }
  return out
}

fn entity_tag(body: str, weak: bool): str {
  if body.len == 0 {
    base = "\"0-e3b0c44298fc1c149afbf4c8996\""
    return weak ? "W/" + base : base
  }
  digest = crypto.sha256(body).slice(0, 27)
  tag = "\"" + to_hex(body.len) + "-" + digest + "\""
  return weak ? "W/" + tag : tag
}

fn stat_tag(size: int, mtime_ms: int, weak: bool): str {
  tag = "\"" + to_hex(size) + "-" + to_hex(mtime_ms) + "\""
  return weak ? "W/" + tag : tag
}

fn strip_weak(t: str): str {
  return t.starts("W/") ? t.slice(2) : t
}

fn etag_matches(a: str, b: str, allow_weak: bool): bool {
  if allow_weak {
    return strip_weak(a) == strip_weak(b)
  }
  if a.starts("W/") || b.starts("W/") { return false }
  return a == b
}

view generate(body: str, weak: bool = false): str = entity_tag(body, weak)
view from_stat(size: int, mtime_ms: int, weak: bool = true): str = stat_tag(size, mtime_ms, weak)
view matches(a: str, b: str, allow_weak: bool = true): bool = etag_matches(a, b, allow_weak)

state ready {
  on tag(body: str, weak: bool) -> done(entity_tag(body, weak))
}

final state done(etag)
