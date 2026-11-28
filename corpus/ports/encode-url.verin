/// Port of `encodeurl` (MIT License — pillarjs/encodeurl, Express safe URL percent-encoder).
/// Encodes non-URL bytes and malformed `%` sequences while preserving valid `%XX` escapes
/// and RFC 3986 unreserved + reserved URI characters in a single O(N) zero-regex pass!

fn is_hex(c: int): bool {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)
}

fn is_safe_url_byte(c: int): bool {
  // Matches pillarjs/encodeurl@2.0.0: \x21, \x23-\x3B, \x3D, \x3F-\x5F, \x61-\x7A, \x7C, \x7E
  if c >= 65 && c <= 90 { return true }
  if c >= 97 && c <= 122 { return true }
  if c >= 48 && c <= 57 { return true }
  if c == 33 || c == 61 || c == 124 || c == 126 { return true }
  if c >= 35 && c <= 59 && c != 37 { return true }
  if c >= 63 && c <= 95 { return true }
  return false
}

fn pct_hex(b: int): str {
  digits = "0123456789ABCDEF"
  hi = math.bshr(b, 4)
  lo = math.band(b, 15)
  return "%" + digits.slice(hi, hi + 1) + digits.slice(lo, lo + 1)
}

fn encode_url(url: str): str {
  n = url.len
  out = ""
  seg_start = 0
  i = 0
  for _k in 0..n + 1 {
    if i >= n { break }
    c = url.charCode(i)
    if is_safe_url_byte(c) {
      i += 1
      continue
    }
    if c == 37 {
      if i + 2 < n && is_hex(url.charCode(i + 1)) && is_hex(url.charCode(i + 2)) {
        i += 3
        continue
      }
      if i > seg_start { out = out + url.slice(seg_start, i) }
      out = out + "%25"
      i += 1
      seg_start = i
      continue
    }
    if i > seg_start { out = out + url.slice(seg_start, i) }
    out = out + pct_hex(c)
    i += 1
    seg_start = i
  }
  if seg_start == 0 { return url }
  if seg_start < n { out = out + url.slice(seg_start, n) }
  return out
}

view encode(url: str): str = encode_url(url)

state ready {
  on encode(url: str) -> done(encode_url(url))
}

final state done(encoded)
