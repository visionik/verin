/// Port of jshttp/type-is (MIT License) — RFC 6838 HTTP Content-Type Matcher.
/// Upstream: https://github.com/jshttp/type-is/blob/master/index.js
///
/// Zero-RegExp HTTP Content-Type matcher supporting shorthands, wildcards, and `+suffix`:
/// - `match_one(ct, pattern)`: matches `application/vnd.api+json; charset=utf-8` against `"json"`, `"+json"`, `"application/*"`, `"*/*"`
/// - `match_any(ct, patterns)`: returns first matching pattern or `""`.

fn normalize_ct(raw: str): str {
  s = raw.trim().lower()
  semi = s.indexOf(";")
  if semi >= 0 { s = s.slice(0, semi).trim() }
  return s
}

fn expand_shorthand(pat: str): str {
  p = pat.trim().lower()
  if p.has("/") { return p }
  return match p {
    "json"       => "application/json"
    "html"       => "text/html"
    "text" | "txt" => "text/plain"
    "xml"        => "application/xml"
    "urlencoded" => "application/x-www-form-urlencoded"
    "multipart"  => "multipart/*"
    "bin"        => "application/octet-stream"
    _            => p
  }
}

fn mime_match(ct: str, raw_pat: str): bool {
  if ct == "" { return false }
  sl = ct.indexOf("/")
  if sl <= 0 { return false }
  ct_type = ct.slice(0, sl)
  ct_sub = ct.slice(sl + 1)

  p = raw_pat.trim().lower()
  if p == "" { return false }
  if p == "*/*" || p == "*" { return true }
  if p.starts("+") {
    return ct_sub == p.slice(1) || ct_sub.ends(p)
  }
  exp = expand_shorthand(p)
  if exp == ct { return true }
  psl = exp.indexOf("/")
  if psl < 0 { return false }
  pt = exp.slice(0, psl)
  ps = exp.slice(psl + 1)
  if pt != "*" && pt != ct_type { return false }
  if ps == "*" { return true }
  if ps.starts("*+") {
    suf = ps.slice(1)
    return ct_sub.ends(suf)
  }
  return ps == ct_sub
}

fn match_any_type(raw_ct: str, patterns: list): str {
  ct = normalize_ct(raw_ct)
  if ct == "" { return "" }
  for pat in patterns {
    ps = str(pat)
    if mime_match(ct, ps) { return ps }
  }
  return ""
}

view match_one(ct: str, pattern: str): bool = mime_match(normalize_ct(ct), pattern)
view match_any(ct: str, patterns: list): str = match_any_type(ct, patterns)

state ready {
  on check(ct: str, patterns: list) -> done(match_any_type(ct, patterns))
}

final state done(matched)
