/// Port of jshttp/vary (MIT License) — RFC 7231 HTTP Vary Header Parser & Deduplicating Appender.
/// Upstream: https://github.com/jshttp/vary/blob/master/index.js
///
/// Zero-RegExp RFC 7231 `Vary` header builder:
/// - Validates RFC 7230 token field names (rejecting CRLF/space header injection)
/// - Deduplicates case-insensitively while preserving original casing of first occurrence
/// - Absorbs all fields into `"*"` whenever wildcard is present.

fn is_token_char(c: int): bool {
  if (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) { return true }
  return c == 33 || c == 35 || c == 36 || c == 37 || c == 38 || c == 39 || c == 42 || c == 43 || c == 45 || c == 46 || c == 94 || c == 95 || c == 96 || c == 124 || c == 126
}

fn valid_field_name(s: str): bool {
  if s == "" { return false }
  for i in 0..s.len {
    if !is_token_char(s.charCode(i)) { return false }
  }
  return true
}

fn parse_vary_list(hdr: str): list {
  if hdr.trim() == "" { return [] }
  parts = hdr.split(",")
  out = []
  for p in parts {
    t = str(p).trim()
    if t != "" { out = [...out, t] }
  }
  return out
}

fn append_vary(header: str, field_str: str): record {
  fields = parse_vary_list(field_str)
  if fields.len == 0 { return { ok: false, value: header, error: "empty field" } }
  for f in fields {
    if !valid_field_name(str(f)) { return { ok: false, value: header, error: "invalid header name" } }
  }
  if header.trim() == "*" { return { ok: true, value: "*" } }
  existing = parse_vary_list(header)
  seen = {}
  for e in existing {
    el = str(e).lower()
    if el == "*" { return { ok: true, value: "*" } }
    seen = seen.set(el, true)
  }
  out = header.trim()
  for f in fields {
    fstr = str(f)
    if fstr == "*" { return { ok: true, value: "*" } }
    fl = fstr.lower()
    if !seen.has(fl) {
      seen = seen.set(fl, true)
      out = out == "" ? fstr : out + ", " + fstr
    }
  }
  return { ok: true, value: out }
}

view append(header: str, field: str): record = append_vary(header, field)
view parse(header: str): list = parse_vary_list(header)

state ready {
  on add(header: str, field: str) -> done(append_vary(header, field))
}

final state done(result)
