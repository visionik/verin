use crypto
/// Stripe/GitHub-Style HMAC-SHA256 Webhook Signature Generator & Replay-Window Verifier (MIT License).
///
/// Cryptographic webhook signature codec & verifier:
/// - `sign(payload, secret_key, timestamp)`: produces `t=<ts>,v1=<hmac_sha256_hex>`
/// - `verify(header, payload, secret_key, now_sec, tolerance_sec)`:
///   * Rejects expired or future timestamps outside `|now_sec - t| <= tolerance_sec` (blocks replay attacks!)
///   * Uses constant-time `crypto.eq` over HMAC-SHA256 hex digest (immune to timing side-channels!).

fn sign_webhook(payload: str, secret_key: str, ts: int): str {
  sig = crypto.hmacSha256(secret_key, str(ts) + "." + payload)
  return "t=" + str(ts) + ",v1=" + sig
}

fn verify_webhook(header: str, payload: str, secret_key: str, now_sec: int, tolerance: int): record {
  if header == "" { return { ok: false, error: "missing signature header" } }
  parts = header.split(",")
  ts_str = ""
  v1_sigs = []
  for p in parts {
    eq = str(p).indexOf("=")
    if eq > 0 {
      k = str(p).slice(0, eq).trim()
      v = str(p).slice(eq + 1).trim()
      if k == "t" {
        ts_str = v
      } else if k == "v1" {
        v1_sigs = [...v1_sigs, v]
      }
    }
  }
  if ts_str == "" || !ts_str.matches("^[0-9]+$") || v1_sigs.len == 0 {
    return { ok: false, error: "malformed signature header" }
  }
  ts = int(ts_str)
  skew = now_sec >= ts ? now_sec - ts : ts - now_sec
  if skew > tolerance {
    return { ok: false, error: "timestamp outside replay tolerance" }
  }
  expected = crypto.hmacSha256(secret_key, ts_str + "." + payload)
  for cand in v1_sigs {
    if crypto.eq(expected, str(cand)) {
      return { ok: true, timestamp: ts, error: "" }
    }
  }
  return { ok: false, error: "signature mismatch" }
}

view sign(payload: str, secret_key: str, ts: int): str = sign_webhook(payload, secret_key, ts)
view verify(header: str, payload: str, secret_key: str, now_sec: int, tolerance: int = 300): record = verify_webhook(header, payload, secret_key, now_sec, tolerance)

state ready {
  on check(header: str, payload: str, secret_key: str, now_sec: int, tolerance: int) -> done(verify_webhook(header, payload, secret_key, now_sec, tolerance))
}

final state done(result)
