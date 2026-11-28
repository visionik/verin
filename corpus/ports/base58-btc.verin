/// Port of cryptocoinjs/base-x (MIT License) — Bitcoin / IPFS Base58 Encoder & Decoder.
/// Upstream: https://github.com/cryptocoinjs/base-x/blob/master/src/index.js
///
/// Exact big-endian Base58 codec (`123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz`):
/// - In-place `u8[]` scratch buffers + `str.builder()` + `.byte()` for zero O(N^2) list/string copies
/// - Preserves leading zero bytes as leading `'1'` characters (Bitcoin address / IPFS CID standard)
/// - Rejects visually ambiguous/invalid characters (`0`, `O`, `I`, `l`) cleanly without throwing.

fn b58_digit(c: int): int {
  if c >= 49 && c <= 57 { return c - 49 }
  if c >= 65 && c <= 72 { return c - 56 }
  if c >= 74 && c <= 78 { return c - 57 }
  if c >= 80 && c <= 90 { return c - 58 }
  if c >= 97 && c <= 107 { return c - 64 }
  if c >= 109 && c <= 122 { return c - 65 }
  return -1
}

fn encode_base58(bs: list): str {
  alpha = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
  n = bs.len
  if n == 0 { return "" }
  zeros = 0
  for i in 0..n {
    if int(bs[i]) != 0 { break }
    zeros += 1
  }
  digits = u8[](cap: int(((n - zeros) * 138) / 100) + 4)
  digits.push(0)
  for i in zeros..n {
    carry = int(bs[i]).band(255)
    dlen = digits.len
    for j in 0..dlen {
      val = digits[j] * 256 + carry
      digits[j] = val % 58
      carry = int(val / 58)
    }
    for _c in 0..4 {
      if carry <= 0 { break }
      digits.push(carry % 58)
      carry = int(carry / 58)
    }
  }
  sb = str.builder(cap: zeros + digits.len)
  for _z in 0..zeros { sb.push.byte(49) }
  idx = digits.len - 1
  for _s in 0..digits.len {
    if idx < 0 || digits[idx] != 0 { break }
    idx -= 1
  }
  for _k in 0..digits.len {
    if idx < 0 { break }
    sb.push.byte(alpha.byte(digits[idx]))
    idx -= 1
  }
  return sb.str()
}

fn decode_base58(s: str): record {
  n = s.len
  if n == 0 { return { ok: true, bytes: [] } }
  zeros = 0
  for i in 0..n {
    if s.byte(i) != 49 { break }
    zeros += 1
  }
  bs = u8[](cap: n + 2)
  bs.push(0)
  for i in zeros..n {
    carry = b58_digit(s.byte(i))
    if carry < 0 { return { ok: false, bytes: [], error: "invalid base58 char" } }
    blen = bs.len
    for j in 0..blen {
      val = bs[j] * 58 + carry
      bs[j] = val.band(255)
      carry = val.shr(8)
    }
    for _c in 0..4 {
      if carry <= 0 { break }
      bs.push(carry.band(255))
      carry = carry.shr(8)
    }
  }
  out = i32[](cap: zeros + bs.len)
  for _z in 0..zeros { out.push(0) }
  idx = bs.len - 1
  for _s in 0..bs.len {
    if idx < 0 || bs[idx] != 0 { break }
    idx -= 1
  }
  for _k in 0..bs.len {
    if idx < 0 { break }
    out.push(bs[idx])
    idx -= 1
  }
  return { ok: true, bytes: out }
}

view encode(bs: list): str = encode_base58(bs)
view decode(s: str): record = decode_base58(s)

state ready {
  on encode_bytes(bs: list) -> done(encode_base58(bs))
}

final state done(encoded)
