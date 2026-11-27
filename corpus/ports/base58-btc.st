/// Port of cryptocoinjs/base-x (MIT License) — Bitcoin / IPFS Base58 Encoder & Decoder.
/// Upstream: https://github.com/cryptocoinjs/base-x/blob/master/src/index.js
///
/// Exact big-endian Base58 codec (`123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz`):
/// - Preserves leading zero bytes as leading `'1'` characters (Bitcoin address / IPFS CID standard)
/// - Rejects visually ambiguous/invalid characters (`0`, `O`, `I`, `l`) cleanly without throwing.

fn encode_base58(bs: list): str {
  alpha = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
  n = bs.len
  if n == 0 { return "" }
  zeros = 0
  for i in 0..n {
    if int(bs[i]) != 0 { break }
    zeros += 1
  }
  digits = [0]
  for i in zeros..n {
    carry = math.band(int(bs[i]), 255)
    nxt = []
    for j in 0..digits.len {
      val = int(digits[j]) * 256 + carry
      nxt = [...nxt, val % 58]
      carry = int(math.floor(val / 58))
    }
    for _c in 0..4 {
      if carry <= 0 { break }
      nxt = [...nxt, carry % 58]
      carry = int(math.floor(carry / 58))
    }
    digits = nxt
  }
  out = ""
  for _z in 0..zeros { out = out + "1" }
  idx = digits.len - 1
  // Skip leading zero digits in big-endian output
  for _s in 0..digits.len {
    if idx < 0 || int(digits[idx]) != 0 { break }
    idx -= 1
  }
  for _k in 0..digits.len {
    if idx < 0 { break }
    d = int(digits[idx])
    out = out + alpha.slice(d, d + 1)
    idx -= 1
  }
  return out
}

fn decode_base58(s: str): record {
  alpha = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
  n = s.len
  if n == 0 { return { ok: true, bytes: [] } }
  zeros = 0
  for i in 0..n {
    if s.slice(i, i + 1) != "1" { break }
    zeros += 1
  }
  bs = [0]
  for i in zeros..n {
    ch = s.slice(i, i + 1)
    carry = alpha.indexOf(ch)
    if carry < 0 { return { ok: false, bytes: [], error: "invalid base58 char" } }
    nxt = []
    for j in 0..bs.len {
      val = int(bs[j]) * 58 + carry
      nxt = [...nxt, val % 256]
      carry = int(math.floor(val / 256))
    }
    for _c in 0..4 {
      if carry <= 0 { break }
      nxt = [...nxt, carry % 256]
      carry = int(math.floor(carry / 256))
    }
    bs = nxt
  }
  out = []
  for _z in 0..zeros { out = [...out, 0] }
  idx = bs.len - 1
  for _s in 0..bs.len {
    if idx < 0 || int(bs[idx]) != 0 { break }
    idx -= 1
  }
  for _k in 0..bs.len {
    if idx < 0 { break }
    out = [...out, int(bs[idx])]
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
