/// Port of tj/node-cookie-signature (MIT License) — HMAC-SHA256 Cookie Signer & Verifier.
/// Upstream: https://github.com/tj/node-cookie-signature/blob/master/index.js
///
/// Exact wire-compatible cookie signing (`val + "." + unpadded_base64(HMAC-SHA256(secret, val))`)
/// and constant-time verification via `crypto.hmacSha256` + `crypto.eq`:
/// - Rejects unsigned strings cleanly (OG `lastIndexOf('.') == -1` sliced off the last char!)
/// - Constant-time signature comparison prevents timing side-channel leaks.

use crypto

fn hex_nibble(ch: str): int {
  return match ch {
    "0" => 0, "1" => 1, "2" => 2, "3" => 3, "4" => 4,
    "5" => 5, "6" => 6, "7" => 7, "8" => 8, "9" => 9,
    "a" => 10, "b" => 11, "c" => 12, "d" => 13, "e" => 14, "f" => 15,
    "A" => 10, "B" => 11, "C" => 12, "D" => 13, "E" => 14, "F" => 15,
    _ => 0,
  }
}

fn hex_to_b64_unpadded(hex: str): str {
  alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  n = hex.len
  out = ""
  i = 0
  // Process 6 hex chars (3 bytes = 24 bits) -> 4 base64 chars
  for _k in 0..32 {
    if i + 6 > n { break }
    b0 = math.bshl(hex_nibble(hex.slice(i, i + 1)), 4) + hex_nibble(hex.slice(i + 1, i + 2))
    b1 = math.bshl(hex_nibble(hex.slice(i + 2, i + 3)), 4) + hex_nibble(hex.slice(i + 3, i + 4))
    b2 = math.bshl(hex_nibble(hex.slice(i + 4, i + 5)), 4) + hex_nibble(hex.slice(i + 5, i + 6))
    c0 = math.bshr(b0, 2)
    c1 = math.bor(math.bshl(math.band(b0, 3), 4), math.bshr(b1, 4))
    c2 = math.bor(math.bshl(math.band(b1, 15), 2), math.bshr(b2, 6))
    c3 = math.band(b2, 63)
    out = out + alphabet.slice(c0, c0 + 1) + alphabet.slice(c1, c1 + 1) + alphabet.slice(c2, c2 + 1) + alphabet.slice(c3, c3 + 1)
    i += 6
  }
  // 32-byte SHA-256 = 64 hex chars: 30 bytes (10 groups) + 2 leftover bytes (4 hex chars -> 3 base64 chars)
  if i + 4 == n {
    b0 = math.bshl(hex_nibble(hex.slice(i, i + 1)), 4) + hex_nibble(hex.slice(i + 1, i + 2))
    b1 = math.bshl(hex_nibble(hex.slice(i + 2, i + 3)), 4) + hex_nibble(hex.slice(i + 3, i + 4))
    c0 = math.bshr(b0, 2)
    c1 = math.bor(math.bshl(math.band(b0, 3), 4), math.bshr(b1, 4))
    c2 = math.bshl(math.band(b1, 15), 2)
    out = out + alphabet.slice(c0, c0 + 1) + alphabet.slice(c1, c1 + 1) + alphabet.slice(c2, c2 + 1)
  }
  return out
}

fn sign_cookie(val: str, secret: str): str {
  sig = hex_to_b64_unpadded(crypto.hmacSha256(secret, val))
  return val + "." + sig
}

fn last_dot_index(s: str): int {
  n = s.len
  for i in 0..n {
    idx = n - 1 - i
    if s.slice(idx, idx + 1) == "." { return idx }
  }
  return -1
}

fn unsign_cookie(signed: str, secret: str): record {
  dot = last_dot_index(signed)
  if dot < 0 { return { valid: false, value: "" } }
  tentative = signed.slice(0, dot)
  expected = sign_cookie(tentative, secret)
  if !crypto.eq(expected, signed) {
    return { valid: false, value: "" }
  }
  return { valid: true, value: tentative }
}

view sign(val: str, secret: str): str = sign_cookie(val, secret)
view unsign(signed: str, secret: str): record = unsign_cookie(signed, secret)

state ready {
  on verify(signed: str, secret: str) -> done(unsign_cookie(signed, secret))
}

final state done(result)
