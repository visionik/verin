/// RFC 4648 §5 Base64URL Codec (MIT License — URL & Filename Safe Base64 without padding).
/// Built on StateScript's native `crypto` capability (`base64Encode`/`base64Decode`)
/// with strict RFC 4648 §5 validation and automatic padding restoration.

use crypto

fn encode_b64url(s: str): str {
  b64 = crypto.base64Encode(s)
  out = b64.replace("+", "-").replace("/", "_")
  e = out.len
  for _p in 0..3 {
    if e > 0 && out.charCode(e - 1) == 61 { e -= 1 } else { break }
  }
  return out.slice(0, e)
}

fn is_valid_b64url(s: str): bool {
  n = s.len
  if n % 4 == 1 { return false }
  for i in 0..n {
    c = s.charCode(i)
    ok = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 45 || c == 95
    if !ok { return false }
  }
  return true
}

fn decode_b64url(s: str): any {
  if !is_valid_b64url(s) { return null }
  std = s.replace("-", "+").replace("_", "/")
  rem = std.len % 4
  if rem == 2 { std = std + "==" } else if rem == 3 { std = std + "=" }
  return crypto.base64Decode(std)
}

view encode(s: str): str = encode_b64url(s)
view decode(s: str): any = decode_b64url(s)
view valid(s: str): bool = is_valid_b64url(s)

state ready {
  on encode(s: str) -> done(encode_b64url(s))
  on decode(s: str) -> done(decode_b64url(s))
}

final state done(output)
