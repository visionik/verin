/// Port of LinusU/base32-encode & base32-decode (MIT License) — RFC 4648 / Crockford Base32 Codec.
/// Upstream: https://github.com/LinusU/base32-encode/blob/master/index.js
///
/// Supports RFC 4648 Standard, RFC 4648-HEX, and Crockford Base32 encoding & decoding:
/// - Hardware bitwise `math.bshl`/`math.bor`/`math.bshr`/`math.band` bit-accumulator
/// - Optional `=` padding to 8-char blocks per RFC 4648 §6
/// - Strict alphabet validation rejects invalid characters cleanly.

fn alphabet_for(variant: str): str {
  if variant == "RFC4648-HEX" { return "0123456789ABCDEFGHIJKLMNOPQRSTUV" }
  if variant == "Crockford" { return "0123456789ABCDEFGHJKMNPQRSTVWXYZ" }
  return "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
}

fn encode_b32(text: str, variant: str, pad: bool): str {
  alpha = alphabet_for(variant)
  n = text.len
  bits = 0
  val = 0
  out = ""
  for i in 0..n {
    val = math.bor(math.bshl(val, 8), text.charCode(i))
    bits += 8
    for _k in 0..2 {
      if bits < 5 { break }
      idx = math.band(math.bshr(val, bits - 5), 31)
      out = out + alpha.slice(idx, idx + 1)
      bits -= 5
    }
  }
  if bits > 0 {
    idx = math.band(math.bshl(val, 5 - bits), 31)
    out = out + alpha.slice(idx, idx + 1)
  }
  if pad {
    rem = out.len % 8
    if rem != 0 {
      need = 8 - rem
      for _p in 0..need { out = out + "=" }
    }
  }
  return out
}

fn decode_b32_bytes(encoded: str, variant: str): record {
  alpha = alphabet_for(variant)
  s = encoded.upper()
  n = s.len
  bits = 0
  val = 0
  out = []
  for i in 0..n {
    ch = s.slice(i, i + 1)
    if ch == "=" || (variant == "Crockford" && ch == "-") {
      // skip padding / Crockford hyphens
    } else {
      lookup = ch
      if variant == "Crockford" {
        if ch == "O" { lookup = "0" }
        else if ch == "I" || ch == "L" { lookup = "1" }
      }
      idx = alpha.indexOf(lookup)
      if idx < 0 { return { ok: false, bytes: [], error: "invalid base32 char" } }
      val = math.bor(math.bshl(val, 5), idx)
      bits += 5
      if bits >= 8 {
        b = math.band(math.bshr(val, bits - 8), 255)
        out = [...out, b]
        bits -= 8
      }
    }
  }
  return { ok: true, bytes: out }
}

view encode(text: str, variant: str = "RFC4648", pad: bool = true): str = encode_b32(text, variant, pad)
view decode(encoded: str, variant: str = "RFC4648"): record = decode_b32_bytes(encoded, variant)

state ready {
  on encode_text(text: str, variant: str, pad: bool) -> done(encode_b32(text, variant, pad))
}

final state done(encoded)
