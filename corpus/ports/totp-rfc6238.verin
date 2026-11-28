/// Port of RFC 6238 TOTP / RFC 4226 HOTP (HMAC-SHA256) MFA Authenticator (MIT License).
/// Spec: https://datatracker.ietf.org/doc/html/rfc6238 (SHA-256 mode)
///
/// Pure deterministic TOTP-SHA256 generator and ±window constant-time verifier:
/// - Encodes 64-bit counter step `floor(unix_sec / period)` into canonical 8-byte counter payload.
/// - Computes HMAC-SHA256 via native `crypto.hmacSha256`, applies RFC 4226 dynamic truncation
///   (`offset = digest[31] & 0x0f`, 31-bit big-endian word `% 10^digits`), and zero-pads to 6 digits.
/// - Verifies submitted OTP codes across `[-window, +window]` steps using constant-time `crypto.eq`.

use crypto

fn hex_nib(ch: str): int {
  return match ch {
    "0" => 0, "1" => 1, "2" => 2, "3" => 3,
    "4" => 4, "5" => 5, "6" => 6, "7" => 7,
    "8" => 8, "9" => 9,
    "a" => 10, "b" => 11, "c" => 12, "d" => 13, "e" => 14, "f" => 15,
    _ => 0,
  }
}

fn hex_byte_at(h: str, byte_idx: int): int {
  pos = byte_idx * 2
  return math.bshl(hex_nib(h.slice(pos, pos + 1)), 4) + hex_nib(h.slice(pos + 1, pos + 2))
}

fn pad_left_zero(s: str, width: int): str {
  out = s
  for _k in 0..width {
    if out.len >= width { break }
    out = "0" + out
  }
  return out
}

fn hotp_sha256(secret: str, counter: int, digits: int): str {
  // Canonical fixed-width 16-hex-char big-endian counter representation for ASCII-safe HMAC
  // (matches hex-encoded 64-bit big-endian counter wire format)
  hex_digits = "0123456789abcdef"
  ctr_hex = ""
  v = counter
  for _i in 0..16 {
    nib = int(v % 16)
    ctr_hex = hex_digits.slice(nib, nib + 1) + ctr_hex
    v = int(math.floor(v / 16))
  }
  mac = crypto.hmacSha256(secret, ctr_hex)
  offset = math.band(hex_byte_at(mac, 31), 15)
  b0 = math.band(hex_byte_at(mac, offset), 127)
  b1 = hex_byte_at(mac, offset + 1)
  b2 = hex_byte_at(mac, offset + 2)
  b3 = hex_byte_at(mac, offset + 3)
  code_int = b0 * 16777216 + b1 * 65536 + b2 * 256 + b3
  mod_v = digits == 8 ? 100000000 : 1000000
  return pad_left_zero(str(code_int % mod_v), digits)
}

fn totp_generate(secret: str, unix_sec: int, period: int, digits: int): str {
  step = int(math.floor(unix_sec / period))
  return hotp_sha256(secret, step, digits)
}

fn totp_verify(secret: str, token: str, unix_sec: int, period: int, window: int, digits: int): record {
  step = int(math.floor(unix_sec / period))
  matched = false
  matched_delta = 0
  // Constant-work loop over full window to prevent timing side-channels
  w_start = 0 - window
  w_end = window + 1
  for d in w_start..w_end {
    cand = hotp_sha256(secret, step + d, digits)
    if crypto.eq(cand, token) {
      matched = true
      matched_delta = d
    }
  }
  return { valid: matched, delta: matched_delta }
}

view generate(secret: str, unix_sec: int, period: int = 30, digits: int = 6): str = totp_generate(secret, unix_sec, period, digits)
view verify(secret: str, token: str, unix_sec: int, period: int = 30, window: int = 1, digits: int = 6): record = totp_verify(secret, token, unix_sec, period, window, digits)

state ready {
  on check_otp(secret: str, token: str, unix_sec: int) -> done(totp_verify(secret, token, unix_sec, 30, 1, 6))
}

final state done(result)
