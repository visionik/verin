/// Port of RFC 4648 Section 8 Base16 / Hex Codec + Constant-Time Comparator (MIT License).
/// Spec: https://datatracker.ietf.org/doc/html/rfc4648#section-8
///
/// Pure byte/ASCII hex encoder, strict decoder (rejecting odd lengths and non-hex chars),
/// and timing-safe hex comparison via `crypto.eq`.

use crypto

fn hex_char(n: int): str {
  return match n {
    0 => "0", 1 => "1", 2 => "2", 3 => "3",
    4 => "4", 5 => "5", 6 => "6", 7 => "7",
    8 => "8", 9 => "9", 10 => "a", 11 => "b",
    12 => "c", 13 => "d", 14 => "e", 15 => "f",
    _ => "0",
  }
}

fn hex_val(ch: str): int {
  return match ch {
    "0" => 0, "1" => 1, "2" => 2, "3" => 3,
    "4" => 4, "5" => 5, "6" => 6, "7" => 7,
    "8" => 8, "9" => 9,
    "a" => 10, "b" => 11, "c" => 12, "d" => 13, "e" => 14, "f" => 15,
    "A" => 10, "B" => 11, "C" => 12, "D" => 13, "E" => 14, "F" => 15,
    _ => -1,
  }
}

fn encode_bytes(xs: list): str {
  out = ""
  for x in xs {
    b = math.band(int(x), 255)
    out = out + hex_char(math.bshr(b, 4)) + hex_char(math.band(b, 15))
  }
  return out
}

fn decode_bytes(hex: str): record {
  n = hex.len
  if n % 2 != 0 { return { ok: false, bytes: [], error: "odd hex length" } }
  out = []
  pairs = int(n / 2)
  for i in 0..pairs {
    pos = i * 2
    hi = hex_val(hex.slice(pos, pos + 1))
    lo = hex_val(hex.slice(pos + 1, pos + 2))
    if hi < 0 || lo < 0 { return { ok: false, bytes: [], error: "invalid hex digit" } }
    out = [...out, math.bshl(hi, 4) + lo]
  }
  return { ok: true, bytes: out, error: "" }
}

fn equal_hex(a: str, b: str): bool {
  return crypto.eq(a.lower(), b.lower())
}

view encode(xs: list): str = encode_bytes(xs)
view decode(hex: str): record = decode_bytes(hex)
view equal(a: str, b: str): bool = equal_hex(a, b)

state ready {
  on decode_hex(hex: str) -> done(decode_bytes(hex))
}

final state done(result)
