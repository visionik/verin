/// Port of `vary` (MIT License — jshttp/vary, Express HTTP Vary response header manager).
/// RFC 7231 §7.1.4 case-insensitive deduplicating `Vary` header merger with strict RFC 7230
/// field-name validation (zero regexes) and `*` wildcard absorption.

fn is_tchar(c: int): bool {
  if (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) { return true }
  return c == 33 || c == 35 || c == 36 || c == 37 || c == 38 || c == 39 || c == 42 || c == 43 || c == 45 || c == 46 || c == 94 || c == 95 || c == 96 || c == 124 || c == 126
}

fn is_valid_field(s: str): bool {
  if s.len == 0 { return false }
  for i in 0..s.len {
    if !is_tchar(s.charCode(i)) { return false }
  }
  return true
}

fn parse_vary_tokens(header: str): list {
  n = header.len
  out = []
  start = 0
  end = 0
  for i in 0..n {
    c = header.charCode(i)
    if c == 32 {
      if start == end {
        start = i + 1
        end = i + 1
      }
    } else if c == 44 {
      out = out + [header.slice(start, end)]
      start = i + 1
      end = i + 1
    } else {
      end = i + 1
    }
  }
  out = out + [header.slice(start, end)]
  return out
}

fn vary_append(header: str, field: str): any {
  fields = parse_vary_tokens(field)
  for f in fields {
    if !is_valid_field(f) { return null }
  }
  if header == "*" { return "*" }
  val = header
  vals = header == "" ? [] : parse_vary_tokens(header.lower())
  for f in fields {
    if f == "*" { return "*" }
  }
  for v in vals {
    if v == "*" { return "*" }
  }
  seen = {}
  for v in vals {
    if v != "" { seen = seen.set(v, true) }
  }
  for f in fields {
    lo = f.lower()
    if !seen.has(lo) {
      seen = seen.set(lo, true)
      val = val != "" ? (val + ", " + f) : f
    }
  }
  return val
}

view append(header: str, field: str): any = vary_append(header, field)

state ready {
  on merge(header: str, field: str) -> done(vary_append(header, field))
}

final state done(vary)
