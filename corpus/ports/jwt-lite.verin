/// Port of auth0/jwt-decode (MIT License) + HS256 Sign/Verify Security Upgrade.
/// Upstream: https://github.com/auth0/jwt-decode/blob/main/lib/index.ts
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. OG only decodes JWTs without verifying signatures (common auth-bypass footgun);
///    StateScript adds `sign_hs256` and constant-time `verify_hs256` via built-in
///    `crypto.hmacSha256` + `crypto.eq`, explicitly rejecting `alg: "none"` attacks!
/// 2. Zero-regex Base64URL codec + structured `{ ok, header, payload }` decoding.

use crypto

fn b64url_to_b64(s: str): str {
  out = s.replace("-", "+").replace("_", "/")
  rem = out.len % 4
  if rem == 2 { return out + "==" }
  if rem == 3 { return out + "=" }
  return out
}

fn b64_to_b64url(s: str): str {
  return s.replace("+", "-").replace("/", "_").replace("=", "")
}

fn decode_jwt(token: str): record {
  parts = token.split(".")
  if parts.len != 3 {
    return { ok: false, error: "expected 3 dot-separated JWT segments" }
  }
  if parts[0] == "" || parts[1] == "" {
    return { ok: false, error: "empty JWT segment" }
  }
  if parts[0].len % 4 == 1 || parts[1].len % 4 == 1 {
    return { ok: false, error: "invalid base64url length" }
  }
  hdr_json = crypto.base64Decode(b64url_to_b64(parts[0]))
  pay_json = crypto.base64Decode(b64url_to_b64(parts[1]))
  header = json.decode(hdr_json)
  payload = json.decode(pay_json)
  if header == null || payload == null {
    return { ok: false, error: "invalid JWT JSON" }
  }
  return { ok: true, header: header, payload: payload, sig: parts[2] }
}

fn sign_hs256(payload: record, key: str): str {
  hdr_b64 = b64_to_b64url(crypto.base64Encode("{\"alg\":\"HS256\",\"typ\":\"JWT\"}"))
  pay_b64 = b64_to_b64url(crypto.base64Encode(json.encode(payload)))
  signing_input = hdr_b64 + "." + pay_b64
  sig = crypto.hmacSha256(key, signing_input)
  return signing_input + "." + sig
}

fn verify_hs256(token: str, key: str): record {
  dec = decode_jwt(token)
  if !dec.ok { return dec }
  if !dec.header.has("alg") || str(dec.header.alg).upper() != "HS256" {
    return { ok: false, error: "unsupported or unsafe alg (must be HS256)" }
  }
  parts = token.split(".")
  expected = crypto.hmacSha256(key, parts[0] + "." + parts[1])
  if !crypto.eq(expected, parts[2]) {
    return { ok: false, error: "invalid signature" }
  }
  return { ok: true, header: dec.header, payload: dec.payload }
}

view decode(token: str): record = decode_jwt(token)
view sign(payload: record, key: str): str = sign_hs256(payload, key)
view verify(token: str, key: str): record = verify_hs256(token, key)

state ready {
  on verify_token(token: str, key: str) -> done(verify_hs256(token, key))
}

final state done(result)
