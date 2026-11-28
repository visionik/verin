/// RFC 4648 §5 Base64URL Codec (MIT License — URL & Filename Safe Base64 without padding).
/// Upgraded to StateScript v0.6 native `bytes(s).base64.url.encode()` / `bytes.base64.url.decode(s)`
/// with strict RFC 4648 §5 `.byte()` validation (zero capability overhead, zero regex/replace churn).

fn encode_b64url(s: str): str {
  return bytes(s).base64.url.encode()
}

fn is_valid_b64url(s: str): bool {
  n = s.len
  if n.band(3) == 1 { return false }
  for i in 0..n {
    c = s.byte(i)
    if (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 45 || c == 95 {
      continue
    }
    return false
  }
  return true
}

fn decode_b64url(s: str): any {
  if !is_valid_b64url(s) { return null }
  b = bytes.base64.url.decode(s)
  if b == null { return null }
  return b.str()
}

view encode(s: str): str = encode_b64url(s)
view decode(s: str): any = decode_b64url(s)
view valid(s: str): bool = is_valid_b64url(s)

state ready {
  on encode(s: str) -> done(encode_b64url(s))
  on decode(s: str) -> done(decode_b64url(s))
}

final state done(output)
